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
// `seen-<job id>.txt` holds the ids a resync enumerated, one per line, and is
// truncated to the committed length at open.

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
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function logFileName(gen: number): string {
	return `index-${gen}.log`;
}

export function seenFileName(jobId: string): string {
	return `seen-${jobId}.txt`;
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
		for (const [op, id] of parseLines(data.subarray(0, committedBytes))) {
			entries.set(id, { op, committed: true });
		}
		const tail = parseLines(data.subarray(committedBytes));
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

	/** Every id that is or may be in the index. */
	deleteCandidates(): string[] {
		const ids: string[] = [];
		for (const [id, entry] of this.entries) {
			if (entry.op !== '-') {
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
		for (const [op, id] of lines) {
			if (!ID_PATTERN.test(id)) {
				throw new Error('refusing to log a malformed message id');
			}
			text += `${op}${id}\n`;
		}
		await this.write(text);
		for (const [op, id] of lines) {
			this.entries.set(id, { op, committed: false });
		}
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

/** The id list of one resync enumeration. */
export class SeenFile {
	private constructor(private readonly path: string, private size: number) {}

	/**
	 * Opens the job's file truncated to `committedBytes`. `reset` is true when
	 * the file was missing or shorter: it is then empty and the enumeration
	 * must restart from the first page.
	 */
	static async open(
		dataDir: string,
		jobId: string,
		committedBytes: number,
	): Promise<{ seen: SeenFile; reset: boolean }> {
		const path = join(dataDir, seenFileName(jobId));
		let length: number | null;
		try {
			length = (await Deno.stat(path)).size;
		} catch (error) {
			if (!(error instanceof Deno.errors.NotFound)) {
				throw error;
			}
			length = null;
		}
		const reset = length === null
			? committedBytes > 0
			: length < committedBytes;
		const keep = reset ? 0 : committedBytes;
		const file = await Deno.open(path, { write: true, create: true });
		try {
			await file.truncate(keep);
			await file.sync();
		} finally {
			file.close();
		}
		return { seen: new SeenFile(path, keep), reset };
	}

	get bytes(): number {
		return this.size;
	}

	async append(ids: readonly string[]): Promise<void> {
		if (ids.length === 0) {
			return;
		}
		if (!ids.every((id) => ID_PATTERN.test(id))) {
			throw new Error('refusing to record a malformed message id');
		}
		const data = encoder.encode(ids.map((id) => `${id}\n`).join(''));
		await writeSynced(this.path, data, true);
		this.size += data.length;
	}

	async ids(): Promise<Set<string>> {
		const data = await Deno.readFile(this.path);
		return new Set(
			decoder.decode(data.subarray(0, this.size)).split('\n').filter(Boolean),
		);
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

function parseLines(data: Uint8Array): [LogOp, string][] {
	const lines: [LogOp, string][] = [];
	for (const line of decoder.decode(data).split('\n')) {
		const op = line[0];
		const id = line.slice(1);
		if ((op === '+' || op === '-' || op === '?') && ID_PATTERN.test(id)) {
			lines.push([op, id]);
		}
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
