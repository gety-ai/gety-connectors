import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
	IndexLog,
	logFileName,
	removeStaleFiles,
	SeenFile,
	seenFileName,
} from './index_log.ts';

async function tempDir(): Promise<string> {
	return await Deno.makeTempDir({ prefix: 'gmail-index-log-' });
}

async function read(dir: string, name: string): Promise<string> {
	return await Deno.readTextFile(join(dir, name));
}

Deno.test('committed + is confirmed; uncommitted lines become maybe', async () => {
	const dir = await tempDir();
	const first = (await IndexLog.open(dir, null)).log;
	await first.append([['+', 'a'], ['+', 'b'], ['-', 'c']]);
	const committed = first.pointer();
	// A later poll writes more and fails before its state is committed.
	await first.append([['+', 'd'], ['-', 'a']]);

	const { log, trusted } = await IndexLog.open(dir, committed);
	assert.equal(trusted, true);
	assert.equal(log.status('b'), 'confirmed');
	assert.equal(log.status('a'), 'maybe', 'a delete that may not have landed');
	assert.equal(log.status('d'), 'maybe');
	assert.equal(log.status('c'), 'deleted');
	assert.equal(log.status('zz'), undefined);
	assert.deepEqual(log.deleteCandidates().sort(), ['a', 'b', 'd']);
	assert.equal(
		await read(dir, logFileName(0)),
		'+a\n+b\n-c\n+d\n-a\n?d\n?a\n',
	);
});

Deno.test('a fresh state treats an existing generation-0 log as uncommitted', async () => {
	const dir = await tempDir();
	await (await IndexLog.open(dir, null)).log.append([['+', 'a']]);
	const { log } = await IndexLog.open(dir, null);
	assert.equal(log.status('a'), 'maybe');
});

Deno.test('a line cut short by a crash does not corrupt later lines', async () => {
	const dir = await tempDir();
	await Deno.writeTextFile(join(dir, logFileName(0)), '+a\n+b');
	const { log } = await IndexLog.open(dir, { gen: 0, committed_bytes: 3 });
	await log.append([['+', 'c']]);
	const reopened = (await IndexLog.open(dir, log.pointer())).log;
	assert.equal(reopened.status('a'), 'confirmed');
	assert.equal(reopened.status('c'), 'confirmed');
	assert.equal(reopened.status('b'), 'maybe');
});

Deno.test('a missing or shortened log is untrusted and restarts empty', async () => {
	const dir = await tempDir();
	const missing = await IndexLog.open(dir, { gen: 3, committed_bytes: 10 });
	assert.equal(missing.trusted, false);
	assert.equal(missing.log.gen, 4);
	assert.deepEqual(missing.log.deleteCandidates(), []);

	await Deno.writeTextFile(join(dir, logFileName(7)), '+a\n');
	const short = await IndexLog.open(dir, { gen: 7, committed_bytes: 30 });
	assert.equal(short.trusted, false);
	assert.equal(short.log.gen, 8);
});

Deno.test('compaction writes the next generation and keeps the old one intact', async () => {
	const dir = await tempDir();
	const log = (await IndexLog.open(dir, null)).log;
	await log.append([['+', 'a'], ['-', 'b'], ['+', 'c']]);
	const committed = log.pointer();
	await log.append([['+', 'd']]);
	const reopened = (await IndexLog.open(dir, committed)).log;
	await reopened.append([['+', 'e']]);
	const next = await reopened.compact();
	assert.equal(next.gen, 1);
	assert.equal(await read(dir, logFileName(1)), '+a\n+c\n?d\n+e\n');
	assert.equal(next.committed_bytes, '+a\n+c\n?d\n+e\n'.length);
	// The previous generation is untouched until a state points past it.
	assert.match(await read(dir, logFileName(0)), /^\+a\n-b\n\+c\n\+d\n/);
	const compacted = (await IndexLog.open(dir, next)).log;
	assert.equal(compacted.status('a'), 'confirmed');
	assert.equal(compacted.status('e'), 'confirmed');
	assert.equal(compacted.status('d'), 'maybe');
	assert.equal(compacted.status('b'), undefined);
});

Deno.test('stale files are removed, the pointed ones kept', async () => {
	const dir = await tempDir();
	for (
		const name of [
			'index-0.log',
			'index-1.log',
			'index-2.log',
			'seen-old.txt',
			'seen-job.txt',
			'other.txt',
		]
	) {
		await Deno.writeTextFile(join(dir, name), '');
	}
	await removeStaleFiles(dir, [logFileName(1), seenFileName('job')]);
	const names = [];
	for await (const entry of Deno.readDir(dir)) names.push(entry.name);
	assert.deepEqual(names.sort(), ['index-1.log', 'other.txt', 'seen-job.txt']);
});

Deno.test('seen file is truncated to the committed length, or reset when short', async () => {
	const dir = await tempDir();
	const { seen } = await SeenFile.open(dir, 'job', 0);
	await seen.append(['a', 'b']);
	const committed = seen.bytes;
	await seen.append(['c']);
	const reopened = await SeenFile.open(dir, 'job', committed);
	assert.equal(reopened.reset, false);
	assert.deepEqual([...await reopened.seen.ids()], ['a', 'b']);

	await Deno.remove(join(dir, seenFileName('job')));
	const lost = await SeenFile.open(dir, 'job', committed);
	assert.equal(lost.reset, true);
	assert.deepEqual([...await lost.seen.ids()], []);
});

Deno.test('malformed ids are refused', async () => {
	const dir = await tempDir();
	const log = (await IndexLog.open(dir, null)).log;
	await assert.rejects(log.append([['+', 'a\nb']]), /malformed/);
});
