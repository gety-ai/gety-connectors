// Gmail connector: indexes each message as a markdown document.
//
// The history cursor is taken before anything is listed and followed from
// then on: every poll first applies `history.list` (new mail, deletions,
// label changes), then spends the rest of its budget on the job in progress.
// The first sync lists the backfill range newest first (`initial`); widening
// the range lists the older interval (`extend`). When the cursor expires, the
// scope setting changes or the local index log is lost, a `resync`
// enumerates every in-scope id, deletes what the index log had before the
// resync that Gmail no longer has, and fetches what is not confirmed indexed.
//
// A job resumes by date, not by page token: `frontier` is the date its
// listing has reached, and the next poll lists from a week above it, skipping
// ids already confirmed. A page token is only followed within one poll, so
// mail deleted between polls cannot shift a stored position past unseen
// messages.
//
// Gety commits state only when the whole poll succeeds, but writes batches
// as they arrive. Intermediate batches therefore carry documents only and the
// final batch carries the state; the index log (index_log.ts) tells updates a
// failed poll may have written apart from committed ones.

import {
	Connector,
	type DocUpdate,
	type OAuthAccess,
	type PollResult,
} from '@gety-ai/connector-sdk';
import { Budget, type BudgetLimits, DEFAULT_BUDGET } from './budget.ts';
import { type Clock, systemClock } from './clock.ts';
import {
	inScope,
	labelChangeMatters,
	listQuery,
	type Scope,
} from './filter.ts';
import type { ManifestConfig } from './gen/manifest.d.ts';
import {
	fetchMessages,
	GmailClient,
	type GmailMessage,
	type HistoryRecord,
} from './gmail.ts';
import {
	IndexLog,
	logFileName,
	type LogOp,
	type LogPointer,
	removeStaleFiles,
} from './index_log.ts';
import { log } from './log.ts';
import { DeadlineError, RateLimiter } from './rate.ts';
import { renderMessage } from './render.ts';

export const STATE_VERSION = 2;
/**
 * How far above the frontier a resumed listing starts again, tolerating mail
 * listed out of date order (a real mailbox's backfill wrote mail up to 45
 * hours out of order).
 */
const FRONTIER_OVERLAP_SECONDS = 7 * 86_400;

export interface GmailJob {
	/** Random id, for logs. */
	id: string;
	kind: 'initial' | 'extend' | 'resync';
	/** A resync enumerates (within one poll) before fetching. */
	step: 'enumerate' | 'fetch';
	/**
	 * Date (epoch seconds) the listing has reached: every in-scope message
	 * from it up to `before` has been handled. null until the first page.
	 */
	frontier: number | null;
	/**
	 * The index log position when the job started. A resync deletes only ids
	 * last logged before it; anything logged later was written by this job or
	 * by history, which also reports its deletion.
	 */
	log_mark: LogPointer;
	/** Interval of the job in epoch seconds; null is unbounded. */
	after: number | null;
	before: number | null;
}

export interface GmailState {
	v: 2;
	/** users.getProfile emailAddress, for links. */
	account: string;
	/** History cursor, taken before the first job lists anything. */
	history_id: string | null;
	/**
	 * Earliest time (epoch seconds) the backfill covers or, while the initial
	 * job runs, will cover; null is all mail.
	 */
	covered_after: number | null;
	/** Settings in effect, to notice changes. */
	applied: { backfill_range: string; skip_promotions_social: boolean };
	index_log: LogPointer;
	/**
	 * A history record handled partway: its id and the last message id done.
	 * Actions run in message id order, so resuming skips ids up to it; an id,
	 * unlike a count, does not shift when the label list changes the actions.
	 */
	history_partial: null | { record_id: string; done_through: string };
	job: null | GmailJob;
}

export interface SyncOptions extends BudgetLimits {
	listPageSize: number;
	enumeratePageSize: number;
	historyPageSize: number;
	concurrency: number;
	/** Largest number of actions of one history record handled per batch. */
	actionChunk: number;
	deleteChunk: number;
	requestTimeoutMs: number;
}

export const DEFAULT_SYNC_OPTIONS: SyncOptions = {
	...DEFAULT_BUDGET,
	listPageSize: 100,
	enumeratePageSize: 500,
	historyPageSize: 100,
	concurrency: 8,
	actionChunk: 50,
	deleteChunk: 500,
	requestTimeoutMs: 60_000,
};

/** Seams for tests; Gety constructs the connector without arguments. */
export interface GmailDeps {
	clock?: Clock;
	options?: Partial<SyncOptions>;
	random?: () => number;
	newJobId?: () => string;
	unitsPerMinute?: number;
}

const DAY_SECONDS = 86_400;

export default class GmailConnector
	extends Connector<ManifestConfig, GmailState> {
	private access!: OAuthAccess;

	constructor(private readonly deps: GmailDeps = {}) {
		super();
	}

	override onLoad(): void {
		const access = this.oauth;
		if (access === null) {
			throw new Error(
				'Gety did not provide an OAuth access token; reconnect the Gmail account',
			);
		}
		this.access = access;
	}

	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		const clock = this.deps.clock ?? systemClock;
		const options = { ...DEFAULT_SYNC_OPTIONS, ...this.deps.options };
		const limiter = new RateLimiter(clock, this.deps.unitsPerMinute);
		const budget = new Budget(clock, limiter, options, this.access.expiresAt);
		const client = new GmailClient({
			fetch: (input, init) => this.access.fetch(input, init),
			limiter,
			clock,
			signal: this.signal,
			deadline: budget.deadline,
			timeoutMs: options.requestTimeoutMs,
			random: this.deps.random,
			onRetry: ({ call, attempt, delayMs, reason }) =>
				log.warn('request retrying', {
					call,
					attempt,
					delay_ms: Math.round(delayMs),
					reason,
				}),
		});
		const run = new SyncRun({
			client,
			budget,
			clock,
			options,
			dataDir: this.dataDir,
			config: this.config,
			lastState: this.lastState,
			newJobId: this.deps.newJobId ?? (() => crypto.randomUUID()),
		});
		yield* run.run();
	}
}

interface RunInit {
	client: GmailClient;
	budget: Budget;
	clock: Clock;
	options: SyncOptions;
	dataDir: string;
	config: Partial<ManifestConfig>;
	lastState: unknown;
	newJobId: () => string;
}

type Action = { id: string; kind: 'delete' | 'fetch' };

/** One poll's work. */
class SyncRun {
	private state!: GmailState;
	private log!: IndexLog;
	private scope!: Scope;
	private range = '365';
	private userLabels: Map<string, string> | null = null;
	private compactAtEnd = false;
	private cursorTaken = false;
	private stats = { upserts: 0, deletes: 0, pages: 0 };
	/** Ids handed over this poll, from a fresh fetch or a deletion. */
	private handled = new Set<string>();

	constructor(private readonly init: RunInit) {}

	async *run(): AsyncGenerator<PollResult, void, unknown> {
		const { config, dataDir, budget } = this.init;
		this.range = normalizeRange(config.backfill_range);
		this.scope = {
			skipPromotionsSocial: config.skip_promotions_social ?? true,
		};
		const previous = parseState(this.init.lastState);
		const opened = await IndexLog.open(dataDir, previous?.index_log ?? null);
		this.log = opened.log;
		this.state = previous ?? {
			v: STATE_VERSION,
			account: '',
			history_id: null,
			covered_after: null,
			applied: this.applied(),
			index_log: this.log.pointer(),
			history_partial: null,
			job: null,
		};
		const started = this.state.history_id !== null || this.state.job !== null;
		if (!opened.trusted && started) {
			this.startResync('index log missing');
		} else if (
			previous !== null &&
			previous.applied.skip_promotions_social !==
				this.scope.skipPromotionsSocial
		) {
			this.startResync('scope changed');
		}
		this.state.applied = this.applied();
		const job = this.state.job;
		await removeStaleFiles(dataDir, [logFileName(this.log.gen)]);
		log.info('poll started', {
			phase: job?.kind ?? (this.state.history_id === null ? 'new' : 'history'),
			skip_promotions_social: this.scope.skipPromotionsSocial,
			backfill_range: this.range,
		});

		try {
			yield* this.work();
		} catch (error) {
			if (!(error instanceof DeadlineError)) {
				throw error;
			}
			log.info('poll budget reached; continuing next poll');
		}

		// Compaction renumbers the log, so it waits while a resync still needs
		// its mark.
		this.state.index_log =
			this.compactAtEnd && this.state.job?.kind !== 'resync'
				? await this.log.compact()
				: this.log.pointer();
		log.info('poll finished', {
			phase: this.state.job?.kind ?? 'history',
			messages_fetched: budget.messagesFetched,
			upserts: this.stats.upserts,
			deletes: this.stats.deletes,
			list_pages: this.stats.pages,
		});
		yield { updates: [], state: this.state };
	}

	private async *work(): AsyncGenerator<PollResult, void, unknown> {
		const { budget, options } = this.init;
		let historyApplied = false;
		while (true) {
			if (this.state.history_id === null) {
				await this.takeCursor();
			}
			if (this.state.job === null) {
				this.state.job = this.extendJob();
			}
			if (!historyApplied) {
				// While a job runs, history may use half the message budget, so a
				// busy mailbox still lets the backfill move.
				const reserve = this.state.job === null
					? 0
					: Math.floor(options.maxMessages / 2);
				const outcome = yield* this.history(reserve);
				if (outcome === 'expired') {
					if (this.cursorTaken) {
						// A fresh cursor expired at once; let the next poll retry.
						log.warn('a history cursor taken this poll expired at once');
						return;
					}
					this.state.history_id = null;
					this.state.history_partial = null;
					this.startResync('history cursor expired');
					continue;
				}
				historyApplied = true;
			}
			const job = this.state.job;
			if (job === null || budget.messagesLeft === 0) {
				return;
			}
			if (!(yield* this.runJob(job))) {
				return;
			}
			this.finishJob(job);
			// Catch up on what changed while the job ran before the next one.
			historyApplied = false;
		}
	}

	/**
	 * Takes the mailbox's history id as the cursor before anything is listed,
	 * so every change from now on comes from history; starts the first job
	 * when there is none.
	 */
	private async takeCursor(): Promise<void> {
		const profile = await this.init.client.getProfile();
		this.cursorTaken = true;
		this.state.history_id = profile.historyId;
		this.state.history_partial = null;
		this.state.account = profile.emailAddress;
		const job = this.state.job;
		if (job !== null) {
			if (job.kind === 'resync') {
				job.before = this.cutoff();
			}
			return;
		}
		const after = rangeAfter(this.range, this.init.clock.now());
		this.state.covered_after = after;
		if (this.log.deleteCandidates().length > 0) {
			// No committed cursor, yet an earlier poll that failed may have
			// written documents; a cursor taken now would never show what changed
			// to them since. Reconcile everything instead, over the same range.
			this.startResync('uncommitted documents');
		} else {
			this.state.job = this.newJob('initial', after, this.cutoff());
		}
	}

	private applied(): GmailState['applied'] {
		return {
			backfill_range: this.range,
			skip_promotions_social: this.scope.skipPromotionsSocial,
		};
	}

	private newJob(
		kind: GmailJob['kind'],
		after: number | null,
		before: number | null,
	): GmailJob {
		return {
			id: this.init.newJobId(),
			kind,
			step: kind === 'resync' ? 'enumerate' : 'fetch',
			frontier: null,
			log_mark: this.log.pointer(),
			after,
			before,
		};
	}

	/**
	 * The upper bound of an initial or resync job: mail dated from it on
	 * arrived after the cursor, so history delivers it, and the backfill is not
	 * pushed back by new mail. The whole current second is included, so mail
	 * received around the moment the cursor was taken comes from at least one
	 * side.
	 */
	private cutoff(): number {
		return Math.floor(this.init.clock.now() / 1000) + 1;
	}

	/**
	 * Replaces the job with a resync. It covers the interval of the job it
	 * replaces too, so an interrupted backfill finishes inside it.
	 */
	private startResync(reason: string): void {
		log.info('resync scheduled', { reason });
		const after = earlier(this.state.covered_after, this.state.job?.after);
		this.state.job = this.newJob('resync', after, this.cutoff());
	}

	/** An extend job when the range now reaches before the covered interval. */
	private extendJob(): GmailJob | null {
		const coveredAfter = this.state.covered_after;
		if (coveredAfter === null) {
			return null;
		}
		const after = rangeAfter(this.range, this.init.clock.now());
		if (after !== null && after >= coveredAfter) {
			return null;
		}
		return this.newJob('extend', after, coveredAfter);
	}

	private finishJob(job: GmailJob): void {
		this.state.covered_after = earlier(this.state.covered_after, job.after);
		if (job.kind === 'resync') {
			this.compactAtEnd = true;
		}
		log.info('job finished', { kind: job.kind });
		this.state.job = null;
	}

	/** Runs `job` until it completes (true) or the budget is spent (false). */
	private async *runJob(
		job: GmailJob,
	): AsyncGenerator<PollResult, boolean, unknown> {
		if (job.kind === 'resync' && job.step === 'enumerate') {
			if (!(yield* this.enumerate(job))) {
				return false;
			}
		}
		return yield* this.listAndFetch(job);
	}

	/**
	 * Resync step 1, within one poll: lists every in-scope id, then deletes
	 * what the index log had before the resync started that is gone. An
	 * enumeration cut by the budget starts over next poll.
	 */
	private async *enumerate(
		job: GmailJob,
	): AsyncGenerator<PollResult, boolean, unknown> {
		const { client, budget, options } = this.init;
		const query = listQuery(this.scope);
		const present = new Set<string>();
		let pageToken: string | null = null;
		let pages = 0;
		do {
			if (!budget.canList()) {
				log.info('resync enumeration cut by the budget; restarting next poll');
				return false;
			}
			const page = await client.listMessages(
				query,
				pageToken,
				options.enumeratePageSize,
			);
			page.ids.forEach((id) => present.add(id));
			pageToken = page.nextPageToken;
			pages += 1;
			this.stats.pages += 1;
			log.progress('resync enumerating', { pages });
		} while (pageToken !== null);
		const mark = job.log_mark.gen === this.log.gen ? job.log_mark : null;
		// Without a mark in this log generation nothing is known to predate the
		// resync; deleting nothing is the safe side.
		const gone = mark === null ? [] : this.log
			.deleteCandidates(mark.committed_bytes)
			.filter((id) => !present.has(id));
		for (let i = 0; i < gone.length; i += options.deleteChunk) {
			yield* this.emit(
				gone.slice(i, i + options.deleteChunk).map((id) => deleteOf(id)),
			);
		}
		log.info('resync enumeration complete', {
			ids: present.size,
			deleted: gone.length,
		});
		job.step = 'fetch';
		job.frontier = null;
		return true;
	}

	/**
	 * Lists the job's interval newest first from just above its frontier and
	 * fetches each message not confirmed in the index. A page interrupted by
	 * the budget is not handed over and the frontier stays, so the next poll
	 * lists it again.
	 */
	private async *listAndFetch(
		job: GmailJob,
	): AsyncGenerator<PollResult, boolean, unknown> {
		const { client, budget, options } = this.init;
		const query = listQuery(this.scope, {
			after: job.after,
			before: job.frontier === null
				? job.before
				: earliest(job.before, job.frontier + FRONTIER_OVERLAP_SECONDS),
		});
		const userLabels = await this.labels();
		let pageToken: string | null = null;
		while (true) {
			if (!budget.canFetch(options.listPageSize)) {
				return false;
			}
			const page = await client.listMessages(
				query,
				pageToken,
				options.listPageSize,
			);
			this.stats.pages += 1;
			const ids = page.ids.filter((id) =>
				!this.handled.has(id) && this.log.status(id) !== 'confirmed'
			);
			const { results, complete } = await fetchMessages(
				client,
				ids,
				options.concurrency,
			);
			budget.consume(results.size);
			if (!complete) {
				return false;
			}
			yield* this.emit(
				ids.map((id) =>
					this.updateFor(id, results.get(id) ?? null, userLabels)
				),
			);
			// Later pages hold older mail, so the page's oldest date bounds what
			// is left. Same-second mail on the next page is listed again (the
			// overlap) and skipped once confirmed.
			for (const message of results.values()) {
				if (message !== null) {
					const seconds = Math.floor(Number(message.internalDate) / 1000);
					job.frontier = earliest(job.frontier, seconds);
				}
			}
			log.progress('backfill progress', {
				kind: job.kind,
				fetched: budget.messagesFetched,
			});
			if (page.nextPageToken === null) {
				return true;
			}
			pageToken = page.nextPageToken;
		}
	}

	/**
	 * Applies history after the cursor. History only says which messages
	 * changed; each is fetched and judged by its current labels. The cursor
	 * moves past a record only once all its actions are handed over; a record
	 * cut by the budget resumes from `history_partial`.
	 */
	private async *history(reserve: number): AsyncGenerator<
		PollResult,
		'caught_up' | 'budget' | 'expired',
		unknown
	> {
		const { client, budget, options } = this.init;
		/** Messages history may still fetch, leaving `reserve` to the job. */
		const allowance = () => Math.max(0, budget.messagesLeft - reserve);
		const userLabels = await this.labels();
		const userLabelIds = new Set(userLabels.keys());
		// The start id stays fixed while paging: a page token belongs to it.
		const start = this.state.history_id!;
		let pageToken: string | null = null;
		while (true) {
			const page = await client.listHistory(
				start,
				pageToken,
				options.historyPageSize,
			);
			if (page === null) {
				return 'expired';
			}
			// Messages fetched for this page; a record later in the page happened
			// before the page was listed, so an earlier fetch already reflects it.
			const fetched = new Map<string, GmailMessage | null>();
			for (const record of page.records) {
				if (BigInt(record.id) <= BigInt(this.state.history_id!)) {
					continue;
				}
				const partial = this.state.history_partial;
				const doneThrough = partial?.record_id === record.id
					? partial.done_through
					: null;
				const actions = actionsOf(record, this.scope, userLabelIds).filter((
					a,
				) => doneThrough === null || a.id > doneThrough);
				let done = 0;
				const savePartial = () => {
					const through = done > 0 ? actions[done - 1].id : doneThrough;
					this.state.history_partial = through === null
						? null
						: { record_id: record.id, done_through: through };
				};
				while (done < actions.length) {
					const chunk = nextChunk(
						actions,
						done,
						options.actionChunk,
						allowance(),
						fetched,
					);
					const toFetch = chunk.filter((a) =>
						a.kind === 'fetch' && !fetched.has(a.id)
					).map((a) => a.id);
					if (
						chunk.length === 0 || toFetch.length > allowance() ||
						!budget.canFetch(toFetch.length)
					) {
						savePartial();
						return 'budget';
					}
					const { results } = await fetchMessages(
						client,
						toFetch,
						options.concurrency,
						fetched,
					);
					budget.consume(results.size);
					// Only the unbroken run of finished actions from the start counts.
					let finished = 0;
					while (
						finished < chunk.length &&
						(chunk[finished].kind === 'delete' ||
							fetched.has(chunk[finished].id))
					) {
						finished += 1;
					}
					yield* this.emit(
						chunk.slice(0, finished).map((action) =>
							action.kind === 'delete' ? deleteOf(action.id) : this.updateFor(
								action.id,
								fetched.get(action.id) ?? null,
								userLabels,
							)
						),
					);
					done += finished;
					if (finished < chunk.length) {
						savePartial();
						return 'budget';
					}
				}
				this.state.history_id = record.id;
				this.state.history_partial = null;
			}
			if (page.nextPageToken === null) {
				if (BigInt(page.historyId) > BigInt(this.state.history_id!)) {
					this.state.history_id = page.historyId;
				}
				return 'caught_up';
			}
			pageToken = page.nextPageToken;
		}
	}

	private updateFor(
		id: string,
		message: GmailMessage | null,
		userLabels: ReadonlyMap<string, string>,
	): DocUpdate {
		if (message === null || !inScope(message.labelIds, this.scope)) {
			return deleteOf(id);
		}
		return renderMessage(message, { account: this.state.account, userLabels });
	}

	/** Logs, then hands over, a batch of updates. */
	private async *emit(
		updates: DocUpdate[],
	): AsyncGenerator<PollResult, void, unknown> {
		if (updates.length === 0) {
			return;
		}
		await this.log.append(
			updates.map((u): [LogOp, string] =>
				u.kind === 'upsert' ? ['+', u.doc.id] : ['-', u.id]
			),
		);
		for (const update of updates) {
			this.stats[update.kind === 'upsert' ? 'upserts' : 'deletes'] += 1;
			this.handled.add(update.kind === 'upsert' ? update.doc.id : update.id);
		}
		yield { updates };
	}

	/** User label id → name, listed once per poll. */
	private async labels(): Promise<Map<string, string>> {
		if (this.userLabels === null) {
			const labels = await this.init.client.listLabels();
			this.userLabels = new Map(
				labels.filter((l) => l.type === 'user').map((l) => [l.id, l.name]),
			);
		}
		return this.userLabels;
	}
}

function deleteOf(id: string): DocUpdate {
	return { kind: 'delete', id };
}

/**
 * The actions of one history record: one per message, deletes winning, in id
 * order so a replay walks them in the same order.
 */
export function actionsOf(
	record: HistoryRecord,
	scope: Scope,
	userLabelIds: ReadonlySet<string>,
): Action[] {
	const kinds = new Map<string, Action['kind']>();
	for (const id of record.deleted) {
		kinds.set(id, 'delete');
	}
	const fetch = (id: string) => {
		if (kinds.get(id) !== 'delete') {
			kinds.set(id, 'fetch');
		}
	};
	record.added.forEach(fetch);
	for (const change of [...record.labelsAdded, ...record.labelsRemoved]) {
		if (labelChangeMatters(change.labelIds, scope, userLabelIds)) {
			fetch(change.id);
		}
	}
	return [...kinds]
		.map(([id, kind]) => ({ id, kind }))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Actions from `start` up to `max`, holding at most `fetchBudget` messages
 * that still need fetching.
 */
function nextChunk(
	actions: readonly Action[],
	start: number,
	max: number,
	fetchBudget: number,
	fetched: ReadonlyMap<string, unknown>,
): Action[] {
	const chunk: Action[] = [];
	let fetches = 0;
	for (let i = start; i < actions.length && chunk.length < max; i += 1) {
		const action = actions[i];
		if (action.kind === 'fetch' && !fetched.has(action.id)) {
			if (fetches === fetchBudget) {
				break;
			}
			fetches += 1;
		}
		chunk.push(action);
	}
	return chunk;
}

/** The earlier of two interval starts; null (unbounded) is earliest. */
function earlier(
	a: number | null,
	b: number | null | undefined,
): number | null {
	if (a === null || b === null) {
		return null;
	}
	return b === undefined ? a : Math.min(a, b);
}

/** The smaller of two bounds; null is no bound. */
function earliest(a: number | null, b: number): number {
	return a === null ? b : Math.min(a, b);
}

function normalizeRange(value: string | undefined): string {
	return value === '30' || value === '90' || value === '365' || value === 'all'
		? value
		: '365';
}

/** Start of the backfill range in epoch seconds; null for all mail. */
export function rangeAfter(range: string, nowMs: number): number | null {
	if (range === 'all') {
		return null;
	}
	return Math.floor(nowMs / 1000) - Number(range) * DAY_SECONDS;
}

/** The stored state, or null to start over (absent or another version). */
export function parseState(value: unknown): GmailState | null {
	if (typeof value !== 'object' || value === null) {
		return null;
	}
	const state = value as Partial<GmailState>;
	const job = state.job ?? null;
	if (
		state.v !== STATE_VERSION ||
		typeof state.account !== 'string' ||
		!isPointer(state.index_log) ||
		typeof state.applied?.skip_promotions_social !== 'boolean' ||
		(job !== null && !isPointer(job.log_mark))
	) {
		return null;
	}
	return {
		v: STATE_VERSION,
		account: state.account,
		history_id: state.history_id ?? null,
		covered_after: state.covered_after ?? null,
		applied: state.applied,
		index_log: state.index_log,
		history_partial: state.history_partial ?? null,
		job,
	};
}

function isPointer(value: unknown): value is LogPointer {
	const pointer = value as Partial<LogPointer> | undefined;
	return typeof pointer?.gen === 'number' &&
		typeof pointer.committed_bytes === 'number';
}
