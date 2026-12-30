// The connector's record of which message ids it has handed to Gety, kept in
// dataDir (not in state, where tens of thousands of ids would be replayed in
// every StartFrame).
//
// `index-<gen>.log` is append-only, one line per id: `+id` (upsert handed
// over), `-id` (delete handed over) or `?id` (unknown outcome). A line is
// written and fsynced before the batch carrying that update is yielded. The
// state records how many bytes of the log existed when it was committed
// (`committed_bytes`); Gety commits state only when the whole poll succeeds
// but writes batches as they arrive, so a line past `committed_bytes` belongs
// to a poll that failed and its update may or may not be in the index. At
// open, every id in that uncommitted tail gets a `?` line.
//
// By an id's last line: a committed `+` is confirmed in the index; a `?` or
// any uncommitted line means maybe; a `-` means deleted.
//
// When an id's latest line is `+`, its byte offset lets a resync tell ids
// written since it started (protected: history may have written mail the
// enumeration missed) from ids it may delete. A `?` line never protects: an
// uncommitted outcome is only a maybe (including a delete that
// was logged but perhaps never reached Gety).

import { join } from 'node:path';

export type LogOp = '+' | '-' | '?';
export type IdStatus = 'confirmed' | 'maybe' | 'deleted';

export interface LogPointer {
	gen: number;
	committed_bytes: number;
}

interface Entry {
	op: LogOp;
	committed: boolean;
	/** Offset of the latest line if it is an upsert, otherwise -1. */
	upsertAt: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function logFileName(gen: number): string {
	return `index-${gen}.log`;
}

export class IndexLog {
	private constructor(
		private readonly dataDir: string,
		readonly gen: number,
		private size: number,
		private readonly entries: Map<string, Entry>,
	) {}

	/**
	 * Opens the log the state points at (`null`: generation 0, nothing
	 * committed). `trusted` is false when the file is missing or shorter than
	 * the committed length; the log then restarts empty in the next
	 * generation and the caller must resync.
	 */
	static async open(
		dataDir: string,
		pointer: LogPointer | null,
	): Promise<{ log: IndexLog; trusted: boolean }> {
		const gen = pointer?.gen ?? 0;
		const committedBytes = pointer?.committed_bytes ?? 0;
		const bytes = await readOptional(join(dataDir, logFileName(gen)));
		if (bytes === null ? committedBytes > 0 : bytes.length < committedBytes) {
			const fresh = gen + 1;
			await Deno.writeFile(join(dataDir, logFileName(fresh)), new Uint8Array());
			return {
				log: new IndexLog(dataDir, fresh, 0, new Map()),
				trusted: false,
			};
		}
		const entries = new Map<string, Entry>();
		const data = bytes ?? new Uint8Array();
		for (const [op, id, at] of parseLines(data.subarray(0, committedBytes))) {
			entries.set(id, {
				op,
				committed: true,
				upsertAt: op === '+' ? at : -1,
			});
		}
		const tail = parseLines(data.subarray(committedBytes), committedBytes);
		const log = new IndexLog(dataDir, gen, data.length, entries);
		if (data.length > 0 && data[data.length - 1] !== 0x0a) {
			// A line cut short by a crash: end it so new lines start cleanly.
			await log.write('\n');
		}
		const uncertain = [...new Set(tail.map(([, id]) => id))];
		if (uncertain.length > 0) {
			await log.append(uncertain.map((id) => ['?', id]));
		}
		return { log, trusted: true };
	}

	/** Current length in bytes; what the next committed state records. */
	get bytes(): number {
		return this.size;
	}

	pointer(): LogPointer {
		return { gen: this.gen, committed_bytes: this.size };
	}

	status(id: string): IdStatus | undefined {
		const entry = this.entries.get(id);
		if (entry === undefined) {
			return undefined;
		}
		if (entry.op === '-') {
			return 'deleted';
		}
		return entry.op === '+' && entry.committed ? 'confirmed' : 'maybe';
	}

	/**
	 * Every id that is or may be in the index; with `before`, exclude only
	 * ids whose latest line is an upsert at or after that byte offset.
	 */
	deleteCandidates(before = Infinity): string[] {
		const ids: string[] = [];
		for (const [id, entry] of this.entries) {
			if (entry.op !== '-' && entry.upsertAt < before) {
				ids.push(id);
			}
		}
		return ids;
	}

	/** Appends and fsyncs; call before yielding the batch these lines cover. */
	async append(lines: readonly (readonly [LogOp, string])[]): Promise<void> {
		if (lines.length === 0) {
			return;
		}
		let text = '';
		const at: number[] = [];
		for (const [op, id] of lines) {
			if (!ID_PATTERN.test(id)) {
				throw new Error('refusing to log a malformed message id');
			}
			at.push(this.size + encoder.encode(text).length);
			text += `${op}${id}\n`;
		}
		await this.write(text);
		lines.forEach(([op, id], i) => {
			const upsertAt = op === '+' ? at[i] : -1;
			this.entries.set(id, { op, committed: false, upsertAt });
		});
	}

	/**
	 * Writes the next generation holding every id not deleted and returns the
	 * pointer the final state must carry. Call only after the poll's last
	 * document batch. The new generation is read only if that state commits,
	 * which means this whole poll succeeded, so this poll's `+` lines are
	 * written as confirmed; ids still uncertain (`?`) stay `?`. If the state is
	 * not committed, the next poll reads the old generation and deletes this
	 * file.
	 */
	async compact(): Promise<LogPointer> {
		const gen = this.gen + 1;
		let text = '';
		for (const [id, entry] of this.entries) {
			if (entry.op !== '-') {
				text += `${entry.op}${id}\n`;
			}
		}
		const data = encoder.encode(text);
		await writeSynced(join(this.dataDir, logFileName(gen)), data, false);
		return { gen, committed_bytes: data.length };
	}

	private async write(text: string): Promise<void> {
		const data = encoder.encode(text);
		await writeSynced(join(this.dataDir, logFileName(this.gen)), data, true);
		this.size += data.length;
	}
}

/**
 * Deletes every log and enumeration file except the ones the state points
 * at: superseded generations, unfinished compactions and old jobs' lists.
 */
export async function removeStaleFiles(
	dataDir: string,
	keep: readonly string[],
): Promise<void> {
	for await (const entry of Deno.readDir(dataDir)) {
		if (
			entry.isFile && !keep.includes(entry.name) &&
			/^(index-\d+\.log|seen-[A-Za-z0-9-]+\.txt)$/.test(entry.name)
		) {
			await Deno.remove(join(dataDir, entry.name));
		}
	}
}

/** Lines as [op, id, byte offset]; ids are ASCII, so a line's bytes are its
 * characters. */
function parseLines(data: Uint8Array, offset = 0): [LogOp, string, number][] {
	const lines: [LogOp, string, number][] = [];
	let at = offset;
	for (const line of decoder.decode(data).split('\n')) {
		const op = line[0];
		const id = line.slice(1);
		if ((op === '+' || op === '-' || op === '?') && ID_PATTERN.test(id)) {
			lines.push([op, id, at]);
		}
		at += encoder.encode(line).length + 1;
	}
	return lines;
}

async function readOptional(path: string): Promise<Uint8Array | null> {
	try {
		return await Deno.readFile(path);
	} catch (error) {
		if (error instanceof Deno.errors.NotFound) {
			return null;
		}
		throw error;
	}
}

async function writeSynced(
	path: string,
	data: Uint8Array,
	append: boolean,
): Promise<void> {
	const file = await Deno.open(path, {
		write: true,
		create: true,
		append,
		truncate: !append,
	});
	try {
		let written = 0;
		while (written < data.length) {
			written += await file.write(data.subarray(written));
		}
		await file.sync();
	} finally {
		file.close();
	}
}
