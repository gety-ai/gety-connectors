import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DocUpdate } from '@gety-ai/connector-sdk';
import { type PollRun, runPoll } from '@gety-connectors/testing';
import { errorResponse, FakeGmail, textMessage } from './fake_gmail.ts';
import GmailConnector, { type GmailState, type SyncOptions } from './index.ts';
import { IndexLog, seenFileName } from './index_log.ts';

interface PollInit {
	lastState?: unknown;
	config?: Record<string, unknown>;
	options?: Partial<SyncOptions>;
	expiresInMs?: number;
	oauth?: unknown;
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
		(connector as unknown as { oauth: unknown }).oauth = 'oauth' in init
			? init.oauth
			: this.fake.access(init.expiresInMs);
		const run = await runPoll(connector, {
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
	assert.equal(h.typed.history_id, null);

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
	const token = h.typed.job?.page_token;
	assert.notEqual(token, null);

	// Throttled with a wait that would pass the deadline.
	h.fake.intercept = (r) =>
		r.call === 'messages.get' && r.path.endsWith('m0001')
			? errorResponse(429, 'rateLimitExceeded', { 'retry-after': '3600' })
			: undefined;
	const cut = await h.pollOk({ options });
	assert.deepEqual(updateIds(cut), []);
	assert.equal(h.typed.job?.page_token, token);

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
	h.fake.intercept = (r) =>
		fail && r.call === 'history.list'
			? errorResponse(400, 'failedPrecondition')
			: undefined;
	// The backfill is handed over, then the poll fails in the history step.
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
	// The first history call finds the cursor expired; the second, after the
	// resync completed in the same poll, fails.
	let historyCalls = 0;
	h.fake.intercept = (r) =>
		r.call === 'history.list' && ++historyCalls === 2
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

Deno.test('a lost enumeration file restarts the enumeration instead of deleting from half a list', async () => {
	const h = await Harness.create();
	addMany(h, 1, 6);
	await h.pollOk();
	h.fake.expireHistory();
	let lists = 0;
	h.fake.intercept = (r) =>
		r.call === 'messages.list' && ++lists === 2
			? errorResponse(429, 'rateLimitExceeded', { 'retry-after': '3600' })
			: undefined;
	await h.pollOk({ options: { enumeratePageSize: 2 } });
	const job = h.typed.job!;
	assert.equal(job.step, 'enumerate');
	assert.ok(job.seen_committed_bytes > 0);

	await Deno.remove(join(h.dataDir, seenFileName(job.id)));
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
	class OAuthUnauthorizedError extends Error {
		override name = 'OAuthUnauthorizedError';
	}
	const thrown = new OAuthUnauthorizedError('unauthorized');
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
	h.fake.intercept = (r) =>
		r.call === 'history.list'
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
