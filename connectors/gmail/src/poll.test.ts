import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
	type DocUpdate,
	type OAuthAccess,
	OAuthUnauthorizedError,
} from '@gety-ai/connector-sdk';
import { jsonResponse, type PollRun, runPoll } from '@gety-connectors/testing';
import { errorResponse, FakeGmail, textMessage } from './fake_gmail.ts';
import GmailConnector, { type GmailState, type SyncOptions } from './index.ts';
import { IndexLog } from './index_log.ts';

interface PollInit {
	lastState?: unknown;
	config?: Record<string, unknown>;
	options?: Partial<SyncOptions>;
	expiresInMs?: number;
	oauth?: OAuthAccess | null;
}

/** One test's mailbox, Gety index and dataDir across polls. */
class Harness {
	readonly fake = new FakeGmail();
	/** The host's index: doc id → title, after applying every written batch. */
	readonly index = new Map<string, string>();
	state: unknown = null;
	private jobs = 0;

	constructor(readonly dataDir: string) {}

	static async create(): Promise<Harness> {
		return new Harness(await Deno.makeTempDir({ prefix: 'gmail-poll-' }));
	}

	async poll(init: PollInit = {}): Promise<PollRun> {
		const connector = new GmailConnector({
			clock: this.fake.clock,
			options: init.options,
			random: () => 0.5,
			newJobId: () => `job${++this.jobs}`,
		});
		const run = await runPoll(connector, {
			oauth: 'oauth' in init ? init.oauth : this.fake.access(init.expiresInMs),
			config: {
				backfill_range: '365',
				skip_promotions_social: true,
				...init.config,
			},
			lastState: 'lastState' in init ? init.lastState : this.state,
			dataDir: this.dataDir,
		});
		// Gety writes each batch as it arrives, even when the poll fails later.
		for (const update of run.updates as DocUpdate[]) {
			if (update.kind === 'upsert') {
				this.index.set(update.doc.id, update.doc.title);
			} else {
				this.index.delete(update.id);
			}
		}
		if (run.committedState !== undefined) {
			this.state = run.committedState;
		}
		return run;
	}

	async pollOk(init: PollInit = {}): Promise<PollRun> {
		const run = await this.poll(init);
		assert.equal(run.outcome, 'done', String(run.error));
		return run;
	}

	get typed(): GmailState {
		return this.state as GmailState;
	}

	ids(): string[] {
		return [...this.index.keys()].sort();
	}

	/** Gets issued since the last call, by message id. */
	gets(): string[] {
		const ids = this.fake.requests
			.slice(this.seen)
			.filter((r) => r.call === 'messages.get')
			.map((r) => decodeURIComponent(r.path.slice('/messages/'.length)));
		this.seen = this.fake.requests.length;
		return ids.sort();
	}
	private seen = 0;
}

function updateIds(run: PollRun): string[] {
	return (run.updates as DocUpdate[]).map((u) =>
		u.kind === 'upsert' ? `+${u.doc.id}` : `-${u.id}`
	);
}

function addMany(h: Harness, from: number, to: number, record = false) {
	for (let n = from; n <= to; n += 1) h.fake.add(textMessage(n), record);
}

Deno.test('first poll backfills in-scope mail newest first, then follows history', async () => {
	const h = await Harness.create();
	addMany(h, 1, 3);
	h.fake.add(textMessage(4, { labelIds: ['SPAM'] }), false);
	h.fake.add(textMessage(5, { labelIds: ['TRASH'] }), false);
	h.fake.add(textMessage(6, { labelIds: ['DRAFT'] }), false);
	h.fake.add(
		textMessage(7, { labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }),
		false,
	);

	const run = await h.pollOk();
	assert.deepEqual(updateIds(run), ['+m0003', '+m0002', '+m0001']);
	assert.equal(
		h.fake.calls()[0],
		'getProfile',
		'history id taken before listing',
	);
	assert.equal(h.typed.history_id, '1000');
	assert.equal(h.typed.job, null);
	assert.equal(h.typed.account, 'me@example.com');
	assert.ok(
		JSON.stringify(h.state).length < 8 * 1024,
		'state stays far below the StartFrame budget',
	);

	h.gets();
	const idle = await h.pollOk();
	assert.deepEqual(updateIds(idle), []);
	assert.deepEqual(h.gets(), []);
	assert.deepEqual(h.fake.calls().slice(-2), ['labels.list', 'history.list']);
});

Deno.test('backfill spans polls and mail arriving meanwhile comes from history', async () => {
	const h = await Harness.create();
	addMany(h, 1, 7);
	const options = { listPageSize: 2, maxMessages: 4 };

	await h.pollOk({ options });
	assert.deepEqual(h.ids(), ['m0004', 'm0005', 'm0006', 'm0007']);
	assert.equal(h.typed.job?.kind, 'initial');
	assert.equal(h.typed.history_id, '1000', 'the cursor is taken at once');

	h.fake.add(textMessage(8));
	await h.pollOk({ options });
	await h.pollOk({ options });
	assert.deepEqual(h.ids(), [
		'm0001',
		'm0002',
		'm0003',
		'm0004',
		'm0005',
		'm0006',
		'm0007',
		'm0008',
	]);
	assert.equal(h.typed.job, null);
	assert.equal(h.typed.history_id, String(h.fake.historyId));
});

Deno.test('a failed poll commits nothing and the next one resumes from the last state', async () => {
	const h = await Harness.create();
	addMany(h, 1, 6);
	const options = { listPageSize: 2 };
	let gets = 0;
	h.fake.intercept = (r) => {
		if (r.call === 'messages.get' && ++gets === 4) {
			return errorResponse(400, 'failedPrecondition');
		}
	};
	const failed = await h.poll({ options });
	assert.equal(failed.outcome, 'error');
	assert.match(
		String(failed.error),
		/400 failedPrecondition \(users\.messages\.get\)/,
	);
	assert.equal(failed.committedState, undefined);
	assert.equal(h.state, null);

	h.fake.intercept = undefined;
	await h.pollOk({ options });
	assert.deepEqual(h.ids(), [
		'm0001',
		'm0002',
		'm0003',
		'm0004',
		'm0005',
		'm0006',
	]);
});

Deno.test('a page cut by the deadline is not handed over and is replayed', async () => {
	const h = await Harness.create();
	addMany(h, 1, 4);
	const options = { listPageSize: 2 };
	await h.pollOk({ options: { ...options, maxMessages: 2 } });
	const frontier = h.typed.job?.frontier;
	assert.notEqual(frontier, null);

	// Throttled with a wait that would pass the deadline.
	h.fake.intercept = (r) =>
		r.call === 'messages.get' && r.path.endsWith('m0001')
			? errorResponse(429, 'rateLimitExceeded', { 'retry-after': '3600' })
			: undefined;
	const cut = await h.pollOk({ options });
	assert.deepEqual(updateIds(cut), []);
	assert.equal(h.typed.job?.frontier, frontier);

	h.fake.intercept = undefined;
	await h.pollOk({ options });
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003', 'm0004']);
});

Deno.test('history changes are judged by the current labels', async () => {
	const h = await Harness.create();
	addMany(h, 1, 8);
	await h.pollOk();
	h.gets();

	h.fake.add(textMessage(9)); // new mail
	h.fake.relabel('m0001', ['Label_1']); // user label
	h.fake.relabel('m0002', ['TRASH']); // to trash
	h.fake.relabel('m0003', ['TRASH']); // to trash and back
	h.fake.relabel('m0003', [], ['TRASH']);
	h.fake.relabel('m0004', ['SPAM', 'TRASH']); // trash removed, still spam
	h.fake.relabel('m0004', [], ['TRASH']);
	h.fake.remove('m0005'); // deleted forever
	h.fake.relabel('m0006', [], ['UNREAD']); // read state: ignored
	h.fake.relabel('m0006', ['STARRED']);
	h.fake.relabel('m0007', ['CATEGORY_PROMOTIONS']); // skipped category
	h.fake.add(textMessage(10, { labelIds: ['DRAFT'] })); // a draft

	const run = await h.pollOk();
	assert.deepEqual(h.ids(), ['m0001', 'm0003', 'm0006', 'm0008', 'm0009']);
	assert.deepEqual(h.gets(), [
		'm0001',
		'm0002',
		'm0003',
		'm0004',
		'm0007',
		'm0009',
		'm0010',
	]);
	const labelled = (run.updates as DocUpdate[]).find((u) =>
		u.kind === 'upsert' && u.doc.id === 'm0001'
	);
	assert.match(
		labelled?.kind === 'upsert' ? labelled.doc.content ?? '' : '',
		/Labels:\*\* Project A/,
	);
	assert.equal(h.typed.history_id, String(h.fake.historyId));
});

Deno.test('history pages advance the cursor per record; the top-level id only at the end', async () => {
	const h = await Harness.create();
	await h.pollOk();
	addMany(h, 1, 5, true);
	const records = h.fake.history.map((r) => r.id);
	h.fake.historyId += 3n; // history moves on with changes the connector ignores

	await h.pollOk({ options: { historyPageSize: 2, maxMessages: 3 } });
	assert.equal(h.typed.history_id, records[2]);
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003']);

	await h.pollOk({ options: { historyPageSize: 2 } });
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003', 'm0004', 'm0005']);
	assert.equal(h.typed.history_id, String(h.fake.historyId));
	const starts = h.fake.requests.filter((r) => r.call === 'history.list').map((
		r,
	) => r.params.get('startHistoryId'));
	assert.ok(starts.includes(records[2]));
});

Deno.test('one history record larger than the budget resumes without gaps', async () => {
	const h = await Harness.create();
	addMany(h, 1, 3);
	await h.pollOk();
	h.gets();
	h.fake.relabel(['m0003', 'm0001', 'm0002'], ['Label_2']);
	const record = h.fake.history.at(-1)!.id;

	await h.pollOk({ options: { maxMessages: 2 } });
	assert.deepEqual(h.gets(), ['m0001', 'm0002']);
	assert.deepEqual(h.typed.history_partial, {
		record_id: record,
		done_through: 'm0002',
	});
	assert.notEqual(h.typed.history_id, record);

	await h.pollOk({ options: { maxMessages: 2 } });
	assert.deepEqual(h.gets(), ['m0003']);
	assert.equal(h.typed.history_partial, null);
	assert.equal(h.typed.history_id, record);
});

Deno.test('an expired cursor resyncs: deletes what is gone, fetches only what is not confirmed', async () => {
	const h = await Harness.create();
	addMany(h, 1, 5);
	await h.pollOk();
	// m0002 goes to the trash and its document is deleted.
	h.fake.relabel('m0002', ['TRASH']);
	await h.pollOk();
	assert.deepEqual(h.ids(), ['m0001', 'm0003', 'm0004', 'm0005']);
	h.gets();

	// Offline: m0002 is restored, m0004 deleted, m0006 arrives; history is lost.
	h.fake.relabel('m0002', [], ['TRASH']);
	h.fake.remove('m0004');
	h.fake.add(textMessage(6));
	h.fake.expireHistory();

	const run = await h.pollOk();
	assert.ok(updateIds(run).includes('-m0004'));
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003', 'm0005', 'm0006']);
	assert.deepEqual(h.gets(), ['m0002', 'm0006'], 'confirmed ids are skipped');
	assert.equal(h.typed.job, null);
	assert.equal(h.typed.index_log.gen, 1, 'resync compacts the log');

	// The compacted generation is what the next poll reads.
	const log = (await IndexLog.open(h.dataDir, h.typed.index_log)).log;
	assert.deepEqual(log.deleteCandidates().sort(), h.ids());
	await h.pollOk();
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003', 'm0005', 'm0006']);
});

Deno.test('updates of a failed poll are refetched by a later resync', async () => {
	const h = await Harness.create();
	addMany(h, 1, 4);
	let fail = true;
	let calls = 0;
	h.fake.intercept = (r) =>
		fail && r.call === 'history.list' && ++calls === 2
			? errorResponse(400, 'failedPrecondition')
			: undefined;
	// The backfill is handed over, then the poll fails catching up on history
	// after it.
	const failed = await h.poll();
	assert.equal(failed.outcome, 'error');
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003', 'm0004']);
	fail = false;

	// Replayed; then a resync must not trust what the failed poll wrote.
	await h.pollOk();
	h.fake.expireHistory();
	h.gets();
	await h.pollOk();
	assert.deepEqual(h.gets(), [], 'the replayed poll committed them');

	// Same again, but the resync's own poll fails after handing over.
	h.fake.add(textMessage(5), false);
	h.fake.expireHistory();
	// The first history call finds the cursor expired, the second follows the
	// new cursor, and the third, after the resync completed in the same poll,
	// fails.
	let historyCalls = 0;
	h.fake.intercept = (r) =>
		r.call === 'history.list' && ++historyCalls === 3
			? errorResponse(400, 'failedPrecondition')
			: undefined;
	const failedResync = await h.poll();
	assert.equal(failedResync.outcome, 'error');
	assert.deepEqual(h.gets(), ['m0005']);
	h.fake.intercept = undefined;
	await h.pollOk();
	assert.deepEqual(h.gets(), ['m0005'], 'maybe-indexed ids are fetched again');
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003', 'm0004', 'm0005']);
});

Deno.test('an enumeration cut by the budget starts over instead of deleting from half a list', async () => {
	const h = await Harness.create();
	addMany(h, 1, 6);
	await h.pollOk();
	h.fake.expireHistory();
	let lists = 0;
	h.fake.intercept = (r) =>
		r.call === 'messages.list' && ++lists === 2
			? errorResponse(429, 'rateLimitExceeded', { 'retry-after': '3600' })
			: undefined;
	const cut = await h.pollOk({ options: { enumeratePageSize: 2 } });
	assert.deepEqual(updateIds(cut), []);
	assert.equal(h.typed.job?.step, 'enumerate');

	h.fake.intercept = undefined;
	const run = await h.pollOk({ options: { enumeratePageSize: 2 } });
	assert.deepEqual(updateIds(run).filter((id) => id.startsWith('-')), []);
	assert.deepEqual(h.ids(), [
		'm0001',
		'm0002',
		'm0003',
		'm0004',
		'm0005',
		'm0006',
	]);
	const firstPages = h.fake.requests.filter((r) =>
		r.call === 'messages.list' && !r.params.has('pageToken') &&
		!r.params.get('q')!.includes('after:')
	);
	assert.equal(firstPages.length, 2, 'enumeration started over');
});

Deno.test('widening the range backfills the older interval without skipping changes', async () => {
	const h = await Harness.create();
	// Ten messages a week apart, the oldest about ten weeks back.
	const week = 7 * 86_400_000;
	for (let n = 1; n <= 10; n += 1) {
		h.fake.add(
			textMessage(n, {
				internalDate: String(Math.floor(h.fake.clock.now()) - (11 - n) * week),
			}),
			false,
		);
	}
	await h.pollOk({ config: { backfill_range: '30' } });
	assert.deepEqual(h.ids(), ['m0007', 'm0008', 'm0009', 'm0010']);

	// Changes after the last poll, then the user widens the range.
	h.fake.add(
		textMessage(11, { internalDate: String(Math.floor(h.fake.clock.now())) }),
	);
	h.fake.remove('m0009');
	await h.pollOk({ config: { backfill_range: 'all' } });
	assert.deepEqual(h.ids(), [
		'm0001',
		'm0002',
		'm0003',
		'm0004',
		'm0005',
		'm0006',
		'm0007',
		'm0008',
		'm0010',
		'm0011',
	]);
	assert.equal(h.typed.covered_after, null);

	// Narrowing keeps what is indexed.
	const narrowed = await h.pollOk({ config: { backfill_range: '30' } });
	assert.deepEqual(updateIds(narrowed), []);
	assert.equal(h.ids().length, 10);
});

Deno.test('toggling Promotions and Social resyncs the scope both ways', async () => {
	const h = await Harness.create();
	addMany(h, 1, 2);
	h.fake.add(textMessage(3, { labelIds: ['INBOX', 'CATEGORY_SOCIAL'] }), false);
	await h.pollOk();
	assert.deepEqual(h.ids(), ['m0001', 'm0002']);

	await h.pollOk({ config: { skip_promotions_social: false } });
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003']);
	assert.equal(h.typed.applied.skip_promotions_social, false);

	await h.pollOk({ config: { skip_promotions_social: true } });
	assert.deepEqual(h.ids(), ['m0001', 'm0002']);
});

Deno.test('the poll stops at the time and token budgets and hands back progress', async () => {
	for (
		const init of [
			{ options: { listPageSize: 2, maxPollMs: 2_500 } },
			{ options: { listPageSize: 2 }, expiresInMs: 5 * 60_000 + 2_500 },
		]
	) {
		const h = await Harness.create();
		addMany(h, 1, 6);
		const run = await h.pollOk(init);
		assert.equal(h.ids().length, 2, JSON.stringify(init));
		assert.equal(run.batches.at(-1)?.state !== undefined, true);
		assert.equal(h.typed.job?.kind, 'initial');
	}
});

Deno.test('a lost index log schedules a resync', async () => {
	const h = await Harness.create();
	addMany(h, 1, 3);
	await h.pollOk();
	await Deno.remove(join(h.dataDir, `index-${h.typed.index_log.gen}.log`));
	h.gets();
	await h.pollOk();
	assert.deepEqual(h.gets(), ['m0001', 'm0002', 'm0003']);
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003']);
});

Deno.test('without OAuth access the poll fails clearly', async () => {
	const h = await Harness.create();
	const run = await h.poll({ oauth: null });
	assert.equal(run.outcome, 'error');
	assert.match(String(run.error), /did not provide an OAuth access token/);
});

Deno.test('401 from the SDK fails the poll with the same error', async () => {
	const h = await Harness.create();
	const thrown = new OAuthUnauthorizedError();
	const run = await h.poll({
		oauth: {
			accessToken: 'x',
			expiresAt: new Date(h.fake.clock.now() + 3_600_000),
			fetch: () => Promise.reject(thrown),
		},
	});
	assert.equal(run.outcome, 'error');
	assert.equal(run.error, thrown);
});

Deno.test('logs never contain message content or addresses', async () => {
	const h = await Harness.create();
	h.fake.add(
		textMessage(1, { subject: 'SECRET-SUBJECT', body: 'SECRET-BODY' }),
		false,
	);
	const lines: string[] = [];
	const info = console.info;
	const warn = console.warn;
	console.info = (...args: unknown[]) => lines.push(args.join(' '));
	console.warn = (...args: unknown[]) => lines.push(args.join(' '));
	try {
		await h.pollOk();
	} finally {
		console.info = info;
		console.warn = warn;
	}
	assert.ok(lines.length > 0);
	assert.doesNotMatch(lines.join('\n'), /SECRET|example\.com|ya29/);
});

Deno.test('a failed first poll is reconciled, so mail deleted before the retry goes', async () => {
	const h = await Harness.create();
	addMany(h, 1, 3);
	// Fails catching up on history after the backfill was handed over.
	let calls = 0;
	h.fake.intercept = (r) =>
		r.call === 'history.list' && ++calls === 2
			? errorResponse(400, 'failedPrecondition')
			: undefined;
	const failed = await h.poll();
	assert.equal(failed.outcome, 'error');
	assert.equal(h.state, null);
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003']);
	h.fake.intercept = undefined;
	h.fake.remove('m0002');
	await h.pollOk();
	await h.pollOk();
	assert.equal(h.typed.history_id, String(h.fake.historyId));
	assert.deepEqual(h.ids(), ['m0001', 'm0003']);
	// The reconciliation keeps the chosen range rather than all mail.
	assert.notEqual(h.typed.covered_after, null);
});

Deno.test('a record resumed after its user label is deleted skips nothing', async () => {
	const h = await Harness.create();
	addMany(h, 1, 2);
	await h.pollOk();
	h.fake.relabel('m0001', ['Label_1']);
	h.fake.messages.get('m0002')!.labelIds.push('TRASH');
	const record = h.fake.history.at(-1)!;
	(record.labelsAdded as unknown[]).push({
		message: { id: 'm0002' },
		labelIds: ['TRASH'],
	});
	await h.pollOk({ options: { maxMessages: 1 } });
	assert.deepEqual(h.typed.history_partial, {
		record_id: record.id,
		done_through: 'm0001',
	});
	h.fake.labels = h.fake.labels.filter((l) => l.id !== 'Label_1');
	await h.pollOk();
	assert.equal(h.typed.history_id, String(h.fake.historyId));
	assert.deepEqual(h.ids(), ['m0001']);
});

Deno.test('deletes across the backfill frontier do not skip an unchanged message', async () => {
	const h = await Harness.create();
	addMany(h, 1, 7);
	const options = { listPageSize: 2, maxMessages: 4 };
	await h.pollOk({ options });
	assert.deepEqual(h.ids(), ['m0004', 'm0005', 'm0006', 'm0007']);
	h.fake.remove('m0007');
	h.fake.remove('m0001');
	for (let i = 0; i < 4; ++i) await h.pollOk({ options });
	assert.equal(h.typed.job, null);
	assert.deepEqual(h.ids(), ['m0002', 'm0003', 'm0004', 'm0005', 'm0006']);
});

// The fake's page tokens are offsets into the live result list, the worst
// case for a stored position: a deletion shifts every later page. Jobs resume
// by date (`frontier`) and follow a token only within one poll.

Deno.test('mail arriving during the backfill is indexed by the next poll', async () => {
	const h = await Harness.create();
	addMany(h, 1, 9);
	const options = { listPageSize: 2, maxMessages: 4 };
	await h.pollOk({ options });
	h.fake.add(textMessage(10));
	await h.pollOk({ options });
	assert.equal(h.typed.job?.kind, 'initial', 'the backfill is still running');
	assert.ok(h.ids().includes('m0010'));
});

Deno.test('deletions during the backfill apply at once and skip nothing', async () => {
	const h = await Harness.create();
	addMany(h, 1, 9);
	const options = { listPageSize: 2, maxMessages: 4 };
	await h.pollOk({ options });
	assert.deepEqual(h.ids(), ['m0006', 'm0007', 'm0008', 'm0009']);
	// One indexed message and one the backfill has not listed yet.
	h.fake.remove('m0008');
	h.fake.remove('m0002');
	await h.pollOk({ options });
	assert.equal(h.typed.job?.kind, 'initial');
	assert.ok(!h.ids().includes('m0008'), 'deleted before the backfill ends');
	while (h.typed.job !== null) await h.pollOk({ options });
	assert.deepEqual(h.ids(), [
		'm0001',
		'm0003',
		'm0004',
		'm0005',
		'm0006',
		'm0007',
		'm0009',
	]);
});

Deno.test('a cursor expiring during the backfill resyncs without starting it over', async () => {
	const h = await Harness.create();
	addMany(h, 1, 9);
	const options = { listPageSize: 2, maxMessages: 4 };
	await h.pollOk({ options });
	assert.deepEqual(h.ids(), ['m0006', 'm0007', 'm0008', 'm0009']);
	h.gets();
	// Offline: an indexed message and an unlisted one go, one arrives, and
	// history is lost.
	h.fake.remove('m0007');
	h.fake.remove('m0003');
	h.fake.add(textMessage(10));
	h.fake.expireHistory();
	await h.pollOk({ options });
	assert.equal(h.typed.job?.kind, 'resync');
	while (h.typed.job !== null) await h.pollOk({ options });
	assert.deepEqual(h.ids(), [
		'm0001',
		'm0002',
		'm0004',
		'm0005',
		'm0006',
		'm0008',
		'm0009',
		'm0010',
	]);
	assert.deepEqual(
		h.gets(),
		['m0001', 'm0002', 'm0004', 'm0005', 'm0010'],
		'what the backfill indexed is not fetched again',
	);
});

Deno.test('a busy mailbox still lets the backfill move', async () => {
	const h = await Harness.create();
	// Twelve messages two days apart, the newest two days back.
	const day = 86_400_000;
	for (let n = 1; n <= 12; n += 1) {
		h.fake.add(
			textMessage(n, {
				internalDate: String(
					Math.floor(h.fake.clock.now()) - (13 - n) * 2 * day,
				),
			}),
			false,
		);
	}
	const options = { listPageSize: 2, maxMessages: 4 };
	await h.pollOk({ options });
	let next = 100;
	let frontier = h.typed.job!.frontier!;
	for (let poll = 0; poll < 3; poll += 1) {
		// More new mail each poll than the whole message budget.
		for (let i = 0; i < 6; i += 1) {
			h.fake.add(
				textMessage(next++, {
					internalDate: String(Math.floor(h.fake.clock.now())),
				}),
			);
		}
		await h.pollOk({ options });
		const job = h.typed.job;
		if (job === null) break;
		assert.ok(
			job.frontier! < frontier,
			`the backfill advanced in poll ${poll}`,
		);
		frontier = job.frontier!;
	}
	while (
		h.typed.job !== null || h.typed.history_id !== String(h.fake.historyId)
	) {
		await h.pollOk({ options });
	}
	assert.equal(h.ids().length, 12 + 18);
});

Deno.test('a resync never deletes mail history wrote after it started', async () => {
	const h = await Harness.create();
	addMany(h, 1, 3);
	await h.pollOk();
	h.fake.expireHistory();
	// The resync's first poll is cut during the enumeration.
	let lists = 0;
	h.fake.intercept = (r) =>
		r.call === 'messages.list' && ++lists === 2
			? errorResponse(429, 'rateLimitExceeded', { 'retry-after': '3600' })
			: undefined;
	await h.pollOk({ options: { enumeratePageSize: 2 } });
	assert.equal(h.typed.job?.step, 'enumerate');
	// New mail, written from history next poll; the enumeration that follows
	// in that poll does not see it (as if it arrived after its pages).
	h.fake.add(textMessage(4));
	h.fake.intercept = (r) => {
		if (r.call !== 'messages.list' || r.params.get('q')!.includes('after:')) {
			return undefined;
		}
		const response = h.fake.answer(r);
		return response.json().then((body) =>
			jsonResponse({
				...body,
				messages: body.messages?.filter((m: { id: string }) =>
					m.id !== 'm0004'
				),
			})
		);
	};
	const run = await h.pollOk({ options: { enumeratePageSize: 2 } });
	assert.ok(updateIds(run).includes('+m0004'));
	assert.equal(h.typed.job, null);
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003', 'm0004']);
});

Deno.test('mail arriving while a widened range backfills is indexed meanwhile', async () => {
	const h = await Harness.create();
	const week = 7 * 86_400_000;
	for (let n = 1; n <= 8; n += 1) {
		h.fake.add(
			textMessage(n, {
				internalDate: String(Math.floor(h.fake.clock.now()) - (9 - n) * week),
			}),
			false,
		);
	}
	const options = { listPageSize: 2, maxMessages: 2 };
	do {
		await h.pollOk({ options, config: { backfill_range: '30' } });
	} while (h.typed.job !== null);
	const job = () => h.typed.job;
	await h.pollOk({ options, config: { backfill_range: 'all' } });
	assert.equal(job()?.kind, 'extend');
	h.fake.add(
		textMessage(9, { internalDate: String(Math.floor(h.fake.clock.now())) }),
	);
	await h.pollOk({ options, config: { backfill_range: 'all' } });
	assert.equal(job()?.kind, 'extend');
	assert.ok(h.ids().includes('m0009'));
});

Deno.test('new mail inside the overlap cannot starve the original backfill', async () => {
	const h = await Harness.create();
	const origin = h.fake.clock.now() - 13 * 60_000;
	const addAt = (n: number, record: boolean) =>
		h.fake.add(
			textMessage(n, { internalDate: String(origin + n * 60_000) }),
			record,
		);
	for (let n = 1; n <= 12; ++n) addAt(n, false);
	const options = { listPageSize: 2, maxMessages: 4 };
	await h.pollOk({ options });
	assert.deepEqual(h.ids(), ['m0009', 'm0010', 'm0011', 'm0012']);
	// Both existing mail and the new arrivals fall inside the overlap.
	for (let i = 0; i < 6; i++) {
		h.fake.clock.time += 6 * 60_000;
		for (let n = 13 + i * 6; n <= 18 + i * 6; ++n) addAt(n, true);
		await h.pollOk({ options });
	}
	assert.ok(h.index.has('m0008'), 'no progress on the original messages');
});

Deno.test('retry a resync delete logged but not handed to Gety', async () => {
	const h = await Harness.create();
	addMany(h, 1, 4);
	await h.pollOk();
	h.fake.remove('m0001');
	h.fake.expireHistory();
	// Commit a resync mark while enumeration is still pending.
	h.fake.intercept = (r) =>
		r.call === 'messages.list'
			? errorResponse(429, 'rateLimitExceeded', { 'retry-after': '3600' })
			: undefined;
	await h.pollOk();
	assert.equal(h.typed.job?.step, 'enumerate');
	h.fake.intercept = undefined;
	// Crash between the fsync and the yield in emit(). No state commit.
	const { log } = await IndexLog.open(h.dataDir, h.typed.index_log);
	await log.append([['-', 'm0001']]);
	await h.pollOk();
	await h.pollOk();
	assert.equal(h.typed.job, null);
	assert.deepEqual(h.ids(), ['m0002', 'm0003', 'm0004']);
});

Deno.test('mail two days newer than the last page survives a poll boundary', async () => {
	const h = await Harness.create();
	const day = 86_400_000;
	const now = h.fake.clock.now();
	for (let n = 1; n <= 4; n++) {
		h.fake.add(
			textMessage(n, { internalDate: String(now - (5 - n) * day) }),
			false,
		);
	}
	// First page is [4, 1] instead of [4, 3]. Even the first list now
	// has a before: bound. Stop after this page, then resume normally.
	h.fake.intercept = async (r) => {
		if (r.call !== 'messages.list') return;
		const body = await h.fake.answer(r).json();
		body.messages[1].id = 'm0001';
		return jsonResponse(body);
	};
	const options = { listPageSize: 2, maxMessages: 2 };
	await h.pollOk({ options });
	assert.deepEqual(h.ids(), ['m0001', 'm0004']);
	h.fake.intercept = undefined;
	for (let i = 0; i < 3; i++) await h.pollOk({ options });
	assert.equal(h.typed.job, null);
	assert.deepEqual(h.ids(), ['m0001', 'm0002', 'm0003', 'm0004']);
});

Deno.test('same second on either side of getProfile is covered', async () => {
	const h = await Harness.create();
	h.fake.clock.time += 500;
	const instant = h.fake.clock.now();
	h.fake.add(textMessage(1, { internalDate: String(instant - 1) }), false);
	h.fake.intercept = (r) => {
		if (r.call !== 'getProfile') return;
		const response = h.fake.answer(r);
		h.fake.add(textMessage(2, { internalDate: String(instant + 1) }));
		return response;
	};
	await h.pollOk();
	assert.deepEqual(h.ids(), ['m0001', 'm0002']);
	assert.equal(h.typed.history_id, String(h.fake.historyId));
});

Deno.test('uncertain deletes survive a successful but incomplete retry', async () => {
	const h = await Harness.create();
	addMany(h, 1, 4);
	await h.pollOk();
	h.fake.remove('m0001');
	h.fake.expireHistory();
	h.fake.intercept = (r) =>
		r.call === 'messages.list'
			? errorResponse(429, 'rateLimitExceeded', { 'retry-after': '3600' })
			: undefined;
	await h.pollOk();
	assert.equal(h.typed.job?.step, 'enumerate');
	const { log } = await IndexLog.open(h.dataDir, h.typed.index_log);
	await log.append([['-', 'm0001']]);
	// A poll commits the '?' recovery line without completing enumeration.
	await h.pollOk();
	assert.equal(h.typed.job?.step, 'enumerate');
	h.fake.intercept = undefined;
	await h.pollOk();
	assert.equal(h.typed.job, null);
	assert.deepEqual(h.ids(), ['m0002', 'm0003', 'm0004']);
});
