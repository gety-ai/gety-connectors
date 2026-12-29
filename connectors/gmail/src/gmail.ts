// Gmail REST API client: the five read calls the connector makes, paced by
// the rate limiter, retried on transient failures, and shape-checked.
//
// Requests go through the OAuth access's `fetch` (it adds the bearer token).
// The retry loop is local rather than `utils/retry` so its waits use the
// injected clock and can stop at the poll deadline. `utils/http.ts` is not
// used either: it wraps every error `fetch` throws as a
// retryable transport error, which would turn the SDK's
// `OAuthUnauthorizedError` into network retries. Here only network errors,
// timeouts, 5xx and rate-limit responses are retried; everything else thrown
// by `fetch` (401 included) propagates unchanged.
//
// Error messages carry the status, Google's reason code and the call name,
// never response text: Gmail error bodies can quote message content.

import { isTimeoutError, withTimeout } from '@gety-connectors/utils/abort';
import { isRecord } from '@gety-connectors/utils/json';
import {
	backoffDelay,
	parseRetryAfter,
	type RetryPolicy,
} from '@gety-connectors/utils/retry';
import type { Clock } from './clock.ts';
import { DeadlineError, type RateLimiter } from './rate.ts';

export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** Quota units per call (Gmail API quota reference, 2026-05-01). */
export const UNITS = {
	getProfile: 1,
	labelsList: 1,
	messagesList: 5,
	messagesGetFull: 60,
	historyList: 2,
} as const;

export interface GmailHeader {
	name: string;
	value: string;
}

export interface GmailPart {
	partId?: string;
	mimeType: string;
	filename?: string;
	headers?: GmailHeader[];
	body?: { size?: number; data?: string; attachmentId?: string };
	parts?: GmailPart[];
}

export interface GmailMessage {
	id: string;
	threadId: string;
	labelIds: string[];
	/** Epoch milliseconds as a decimal string. */
	internalDate: string;
	payload: GmailPart;
}

export interface GmailLabel {
	id: string;
	name: string;
	type: 'system' | 'user';
}

export interface HistoryLabelChange {
	id: string;
	labelIds: string[];
}

export interface HistoryRecord {
	id: string;
	added: string[];
	deleted: string[];
	labelsAdded: HistoryLabelChange[];
	labelsRemoved: HistoryLabelChange[];
}

export interface HistoryPage {
	records: HistoryRecord[];
	nextPageToken: string | null;
	/** The mailbox's current history id (top-level `historyId`). */
	historyId: string;
}

export interface MessagePage {
	ids: string[];
	nextPageToken: string | null;
}

/** A non-2xx Gmail response. */
export class GmailApiError extends Error {
	constructor(
		readonly call: string,
		readonly status: number,
		readonly reason: string | undefined,
		readonly retryAfterMs: number | undefined,
	) {
		super(
			`gmail api error: ${status}${reason ? ` ${reason}` : ''} (${call})`,
		);
		this.name = 'GmailApiError';
	}
}

/** A 2xx response that does not have the documented shape. */
export class GmailShapeError extends Error {
	constructor(call: string, detail: string) {
		super(`gmail api returned an unexpected response (${call}): ${detail}`);
		this.name = 'GmailShapeError';
	}
}

/** A request that did not complete: network error or timeout. */
export class GmailTransportError extends Error {
	readonly timedOut: boolean;

	constructor(call: string, cause: unknown) {
		const timedOut = isTimeoutError(cause);
		super(
			timedOut
				? `gmail api request timed out (${call})`
				: `gmail api request failed (${call}): ${
					cause instanceof Error ? cause.name : 'network error'
				}`,
			{ cause },
		);
		this.name = 'GmailTransportError';
		this.timedOut = timedOut;
	}
}

const RATE_LIMIT_REASONS = new Set([
	'rateLimitExceeded',
	'userRateLimitExceeded',
]);
const RETRY_STATUSES = new Set([408, 500, 502, 503, 504]);

export function isRateLimited(error: GmailApiError): boolean {
	return error.status === 429 ||
		(error.status === 403 && RATE_LIMIT_REASONS.has(error.reason ?? ''));
}

export interface RetryNotice {
	call: string;
	attempt: number;
	delayMs: number;
	reason: string;
}

export interface GmailClientOptions {
	fetch: (input: string, init: RequestInit) => Promise<Response>;
	limiter: RateLimiter;
	clock: Clock;
	signal: AbortSignal;
	/** Hard deadline of the poll (clock time); no wait goes past it. */
	deadline: number;
	timeoutMs?: number;
	/** Failures other than rate limiting tolerated per request. */
	maxFailures?: number;
	backoff?: Pick<RetryPolicy, 'baseDelayMs' | 'maxDelayMs'>;
	random?: () => number;
	onRetry?: (notice: RetryNotice) => void;
}

export class GmailClient {
	private readonly timeoutMs: number;
	private readonly maxFailures: number;
	private readonly backoff: Pick<RetryPolicy, 'baseDelayMs' | 'maxDelayMs'>;

	constructor(private readonly options: GmailClientOptions) {
		this.timeoutMs = options.timeoutMs ?? 60_000;
		this.maxFailures = options.maxFailures ?? 5;
		this.backoff = options.backoff ??
			{ baseDelayMs: 1_000, maxDelayMs: 60_000 };
	}

	get deadline(): number {
		return this.options.deadline;
	}

	async getProfile(): Promise<{ emailAddress: string; historyId: string }> {
		const call = 'users.getProfile';
		const body = await this.request(
			call,
			'/profile',
			undefined,
			UNITS.getProfile,
		);
		return {
			emailAddress: requireString(body.emailAddress, call, 'emailAddress'),
			historyId: requireId(body.historyId, call, 'historyId'),
		};
	}

	async listLabels(): Promise<GmailLabel[]> {
		const call = 'users.labels.list';
		const body = await this.request(
			call,
			'/labels',
			undefined,
			UNITS.labelsList,
		);
		return optionalArray(body.labels, call, 'labels').map((label) => {
			if (!isRecord(label)) {
				throw new GmailShapeError(call, 'label is not an object');
			}
			return {
				id: requireString(label.id, call, 'label.id'),
				name: requireString(label.name, call, 'label.name'),
				type: label.type === 'user' ? 'user' : 'system',
			};
		});
	}

	async listMessages(
		q: string,
		pageToken: string | null,
		maxResults: number,
	): Promise<MessagePage> {
		const call = 'users.messages.list';
		const params = new URLSearchParams({ q, maxResults: String(maxResults) });
		if (pageToken !== null) {
			params.set('pageToken', pageToken);
		}
		const body = await this.request(
			call,
			'/messages',
			params,
			UNITS.messagesList,
		);
		const ids = optionalArray(body.messages, call, 'messages').map((m) =>
			requireString(isRecord(m) ? m.id : undefined, call, 'message.id')
		);
		return { ids, nextPageToken: nextToken(body, pageToken, call) };
	}

	/** The message in `format=full`, or null when Gmail no longer has it. */
	async getMessage(id: string): Promise<GmailMessage | null> {
		const call = 'users.messages.get';
		let body: Record<string, unknown>;
		try {
			body = await this.request(
				call,
				`/messages/${encodeURIComponent(id)}`,
				new URLSearchParams({ format: 'full' }),
				UNITS.messagesGetFull,
			);
		} catch (error) {
			if (error instanceof GmailApiError && error.status === 404) {
				return null;
			}
			throw error;
		}
		return parseMessage(body, call);
	}

	/**
	 * One page of history after `startHistoryId`, or null when the id is too
	 * old (HTTP 404) and a full resync is needed.
	 */
	async listHistory(
		startHistoryId: string,
		pageToken: string | null,
		maxResults: number,
	): Promise<HistoryPage | null> {
		const call = 'users.history.list';
		const params = new URLSearchParams({
			startHistoryId,
			maxResults: String(maxResults),
		});
		for (
			const type of [
				'messageAdded',
				'messageDeleted',
				'labelAdded',
				'labelRemoved',
			]
		) {
			params.append('historyTypes', type);
		}
		if (pageToken !== null) {
			params.set('pageToken', pageToken);
		}
		let body: Record<string, unknown>;
		try {
			body = await this.request(call, '/history', params, UNITS.historyList);
		} catch (error) {
			if (error instanceof GmailApiError && error.status === 404) {
				return null;
			}
			throw error;
		}
		const records = optionalArray(body.history, call, 'history').map((r) =>
			parseHistoryRecord(r, call)
		);
		return {
			records,
			nextPageToken: nextToken(body, pageToken, call),
			historyId: requireId(body.historyId, call, 'historyId'),
		};
	}

	private async request(
		call: string,
		path: string,
		params: URLSearchParams | undefined,
		units: number,
	): Promise<Record<string, unknown>> {
		const { signal, clock } = this.options;
		const url = `${GMAIL_API}${path}${params ? `?${params}` : ''}`;
		let failures = 0;
		for (let attempt = 0;; attempt += 1) {
			signal.throwIfAborted();
			try {
				return await this.attempt(call, url, units);
			} catch (error) {
				signal.throwIfAborted();
				let delayMs: number;
				if (error instanceof GmailApiError && isRateLimited(error)) {
					// Not a failure: wait as asked, bounded by the deadline below.
					delayMs = error.retryAfterMs ??
						backoffDelay(attempt, this.backoff, this.options.random);
				} else if (
					error instanceof GmailTransportError ||
					(error instanceof GmailApiError && RETRY_STATUSES.has(error.status))
				) {
					failures += 1;
					if (failures > this.maxFailures) {
						throw error;
					}
					delayMs = error instanceof GmailApiError &&
							error.retryAfterMs !== undefined
						? error.retryAfterMs
						: backoffDelay(attempt, this.backoff, this.options.random);
				} else {
					// 401 (OAuthUnauthorizedError), other 4xx, shape errors, deadline.
					throw error;
				}
				if (clock.now() + delayMs > this.options.deadline) {
					// Stop here and hand back the progress made so far.
					throw new DeadlineError();
				}
				this.options.onRetry?.({
					call,
					attempt: attempt + 1,
					delayMs,
					reason: error instanceof GmailApiError
						? `${error.status}${error.reason ? ` ${error.reason}` : ''}`
						: error.timedOut
						? 'timeout'
						: 'network',
				});
				await clock.sleep(delayMs, signal);
			}
		}
	}

	private async attempt(
		call: string,
		url: string,
		units: number,
	): Promise<Record<string, unknown>> {
		const { signal, limiter, clock } = this.options;
		await limiter.acquire(units, signal, this.options.deadline);
		const attemptSignal = withTimeout(signal, this.timeoutMs);
		let status: number;
		let text: string;
		let retryAfter: string | null;
		try {
			const response = await this.options.fetch(url, {
				headers: { accept: 'application/json' },
				signal: attemptSignal,
			});
			status = response.status;
			retryAfter = response.headers.get('retry-after');
			text = await response.text();
		} catch (error) {
			if (
				!signal.aborted &&
				(isTimeoutError(error) || error instanceof TypeError)
			) {
				throw new GmailTransportError(call, error);
			}
			throw error;
		}
		if (status < 200 || status > 299) {
			throw new GmailApiError(
				call,
				status,
				errorReason(text),
				parseRetryAfter(retryAfter, clock.now()),
			);
		}
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			throw new GmailShapeError(call, 'body is not JSON');
		}
		if (!isRecord(body)) {
			throw new GmailShapeError(call, 'body is not a JSON object');
		}
		return body;
	}
}

/**
 * Fetches `ids` with at most `concurrency` requests in flight. Stops issuing
 * new requests at the first error; a `DeadlineError` ends the batch early
 * (`complete: false`), any other error is rethrown once in-flight requests
 * settle. `results` holds every finished id (null: no longer in Gmail).
 */
export async function fetchMessages(
	client: GmailClient,
	ids: readonly string[],
	concurrency: number,
	cache?: Map<string, GmailMessage | null>,
): Promise<{ results: Map<string, GmailMessage | null>; complete: boolean }> {
	const results = new Map<string, GmailMessage | null>();
	let next = 0;
	let stop = false;
	let failure: unknown;
	let deadline = false;
	const worker = async () => {
		while (!stop && next < ids.length) {
			const id = ids[next++];
			const cached = cache?.get(id);
			if (cached !== undefined) {
				results.set(id, cached);
				continue;
			}
			try {
				const message = await client.getMessage(id);
				results.set(id, message);
				cache?.set(id, message);
			} catch (error) {
				stop = true;
				if (error instanceof DeadlineError) {
					deadline = true;
				} else if (failure === undefined) {
					failure = error;
				}
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(concurrency, ids.length) }, worker),
	);
	if (failure !== undefined) {
		throw failure;
	}
	return { results, complete: !deadline && results.size === ids.length };
}

function errorReason(text: string): string | undefined {
	try {
		const body: unknown = JSON.parse(text);
		const error = isRecord(body) ? body.error : undefined;
		if (!isRecord(error)) {
			return undefined;
		}
		const first = Array.isArray(error.errors) ? error.errors[0] : undefined;
		const reason = isRecord(first) ? first.reason : undefined;
		const value = typeof reason === 'string' ? reason : error.status;
		// A code, not prose: keep only identifier characters.
		return typeof value === 'string' && /^[A-Za-z_]{1,64}$/.test(value)
			? value
			: undefined;
	} catch {
		return undefined;
	}
}

function nextToken(
	body: Record<string, unknown>,
	current: string | null,
	call: string,
): string | null {
	const token = body.nextPageToken;
	if (token === undefined || token === null || token === '') {
		return null;
	}
	if (typeof token !== 'string') {
		throw new GmailShapeError(call, 'nextPageToken is not a string');
	}
	if (token === current) {
		throw new GmailShapeError(call, 'nextPageToken repeats the current page');
	}
	return token;
}

function requireString(value: unknown, call: string, field: string): string {
	if (typeof value !== 'string' || value === '') {
		throw new GmailShapeError(call, `${field} is missing`);
	}
	return value;
}

/** History ids are uint64 values Google sends as strings (or numbers). */
function requireId(value: unknown, call: string, field: string): string {
	const text = typeof value === 'number' ? String(value) : value;
	if (typeof text !== 'string' || !/^\d+$/.test(text)) {
		throw new GmailShapeError(call, `${field} is missing`);
	}
	return text;
}

function optionalArray(value: unknown, call: string, field: string): unknown[] {
	if (value === undefined || value === null) {
		return [];
	}
	if (!Array.isArray(value)) {
		throw new GmailShapeError(call, `${field} is not an array`);
	}
	return value;
}

function parseMessage(
	body: Record<string, unknown>,
	call: string,
): GmailMessage {
	const labelIds = optionalArray(body.labelIds, call, 'labelIds');
	if (!labelIds.every((label) => typeof label === 'string')) {
		throw new GmailShapeError(call, 'labelIds holds a non-string');
	}
	if (!isRecord(body.payload)) {
		throw new GmailShapeError(call, 'payload is missing');
	}
	return {
		id: requireString(body.id, call, 'id'),
		threadId: requireString(body.threadId, call, 'threadId'),
		labelIds: labelIds as string[],
		internalDate: requireId(body.internalDate, call, 'internalDate'),
		payload: parsePart(body.payload, call, 0),
	};
}

function parsePart(value: unknown, call: string, depth: number): GmailPart {
	if (!isRecord(value) || depth > 64) {
		throw new GmailShapeError(call, 'payload part is malformed');
	}
	const headers = optionalArray(value.headers, call, 'headers').flatMap(
		(header) =>
			isRecord(header) && typeof header.name === 'string' &&
				typeof header.value === 'string'
				? [{ name: header.name, value: header.value }]
				: [],
	);
	const body = isRecord(value.body) ? value.body : {};
	return {
		partId: typeof value.partId === 'string' ? value.partId : undefined,
		mimeType: typeof value.mimeType === 'string'
			? value.mimeType.toLowerCase()
			: 'application/octet-stream',
		filename: typeof value.filename === 'string' ? value.filename : undefined,
		headers,
		body: {
			size: typeof body.size === 'number' ? body.size : undefined,
			data: typeof body.data === 'string' ? body.data : undefined,
			attachmentId: typeof body.attachmentId === 'string'
				? body.attachmentId
				: undefined,
		},
		parts: optionalArray(value.parts, call, 'parts').map((part) =>
			parsePart(part, call, depth + 1)
		),
	};
}

function parseHistoryRecord(value: unknown, call: string): HistoryRecord {
	if (!isRecord(value)) {
		throw new GmailShapeError(call, 'history record is not an object');
	}
	const messageId = (entry: unknown, field: string): string =>
		requireString(
			isRecord(entry) && isRecord(entry.message) ? entry.message.id : undefined,
			call,
			`${field}.message.id`,
		);
	const labelChanges = (field: 'labelsAdded' | 'labelsRemoved') =>
		optionalArray(value[field], call, field).map((entry) => {
			const labelIds = optionalArray(
				isRecord(entry) ? entry.labelIds : undefined,
				call,
				`${field}.labelIds`,
			);
			return {
				id: messageId(entry, field),
				labelIds: labelIds.filter((label): label is string =>
					typeof label === 'string'
				),
			};
		});
	return {
		id: requireId(value.id, call, 'history.id'),
		added: optionalArray(value.messagesAdded, call, 'messagesAdded').map((e) =>
			messageId(e, 'messagesAdded')
		),
		deleted: optionalArray(value.messagesDeleted, call, 'messagesDeleted').map((
			e,
		) => messageId(e, 'messagesDeleted')),
		labelsAdded: labelChanges('labelsAdded'),
		labelsRemoved: labelChanges('labelsRemoved'),
	};
}
