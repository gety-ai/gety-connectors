// An in-memory Gmail API for tests: profile, labels, messages.list with the
// query terms the connector sends, messages.get, and history.list over the
// changes made through `add`, `remove` and `relabel`. Records every request.
// Tests only; nothing imports it from src/index.ts.

import type { OAuthAccess } from '@gety-ai/connector-sdk';
import { jsonResponse } from '@gety-connectors/testing';
import { FakeClock } from './clock.ts';
import type { GmailLabel, GmailPart } from './gmail.ts';

export interface FakeMessage {
	id: string;
	threadId: string;
	labelIds: string[];
	internalDate: string;
	payload: GmailPart;
}

export interface FakeRequest {
	call: string;
	path: string;
	params: URLSearchParams;
	authorization: string | null;
	at: number;
}

type RawRecord = Record<string, unknown> & { id: string };

export const SYSTEM_LABELS: GmailLabel[] = [
	'INBOX',
	'SENT',
	'UNREAD',
	'STARRED',
	'IMPORTANT',
	'SPAM',
	'TRASH',
	'DRAFT',
	'CHAT',
	'CATEGORY_PERSONAL',
	'CATEGORY_PROMOTIONS',
	'CATEGORY_SOCIAL',
	'CATEGORY_UPDATES',
].map((id) => ({ id, name: id, type: 'system' }));

export class FakeGmail {
	email = 'me@example.com';
	readonly messages = new Map<string, FakeMessage>();
	labels: GmailLabel[] = [
		...SYSTEM_LABELS,
		{ id: 'Label_1', name: 'Project A', type: 'user' },
		{ id: 'Label_2', name: '发票', type: 'user' },
	];
	readonly history: RawRecord[] = [];
	historyId = 1000n;
	/** history.list answers 404 for a start id below this. */
	oldestHistoryId = 0n;
	readonly requests: FakeRequest[] = [];
	/** Consulted first; a returned Response is sent instead. */
	intercept?: (
		request: FakeRequest,
	) => Response | undefined | Promise<Response | undefined>;
	readonly clock: FakeClock;

	constructor(clock = new FakeClock()) {
		this.clock = clock;
	}

	readonly fetch = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const url = new URL(String(input));
		const prefix = '/gmail/v1/users/me';
		if (
			url.host !== 'gmail.googleapis.com' || !url.pathname.startsWith(prefix)
		) {
			throw new TypeError(`FakeGmail: unexpected URL ${url.host}`);
		}
		init?.signal?.throwIfAborted();
		const path = url.pathname.slice(prefix.length);
		const request: FakeRequest = {
			call: callOf(path),
			path,
			params: url.searchParams,
			authorization: new Headers(init?.headers).get('authorization'),
			at: this.clock.now(),
		};
		this.requests.push(request);
		const intercepted = await this.intercept?.(request);
		return intercepted ?? this.answer(request);
	};

	/** An OAuth access whose `fetch` adds the token like the SDK's. */
	access(expiresInMs = 3_600_000): OAuthAccess {
		return {
			accessToken: 'ya29.test-token',
			expiresAt: new Date(this.clock.now() + expiresInMs),
			fetch: (input, init) => {
				const headers = new Headers(init?.headers);
				headers.set('authorization', 'Bearer ya29.test-token');
				return this.fetch(input, { ...init, headers });
			},
		};
	}

	calls(): string[] {
		return this.requests.map((r) => r.call);
	}

	count(call: string): number {
		return this.requests.filter((r) => r.call === call).length;
	}

	/** Adds a message, recording `messageAdded` unless `record` is false. */
	add(message: FakeMessage, record = true): void {
		this.messages.set(message.id, structuredClone(message));
		if (record) {
			this.record({
				messagesAdded: [{ message: this.ref(message.id) }],
			});
		}
	}

	/** Permanently deletes a message (`messageDeleted`). */
	remove(id: string): void {
		const ref = this.ref(id);
		this.messages.delete(id);
		this.record({ messagesDeleted: [{ message: ref }] });
	}

	/** Changes labels of one or more messages in a single history record. */
	relabel(ids: string | string[], add: string[], remove: string[] = []): void {
		const list = typeof ids === 'string' ? [ids] : ids;
		const added: unknown[] = [];
		const removed: unknown[] = [];
		for (const id of list) {
			const message = this.messages.get(id)!;
			message.labelIds = [
				...message.labelIds.filter((l) => !remove.includes(l)),
				...add.filter((l) => !message.labelIds.includes(l)),
			];
			if (add.length > 0) {
				added.push({ message: this.ref(id), labelIds: add });
			}
			if (remove.length > 0) {
				removed.push({ message: this.ref(id), labelIds: remove });
			}
		}
		this.record({
			...(added.length ? { labelsAdded: added } : {}),
			...(removed.length ? { labelsRemoved: removed } : {}),
		});
	}

	/** Forgets all history: any older start id now gets 404. */
	expireHistory(): void {
		this.historyId += 1n;
		this.oldestHistoryId = this.historyId;
	}

	private ref(id: string): Record<string, unknown> {
		const message = this.messages.get(id);
		// Like Gmail, history entries usually carry only id and threadId.
		return { id, threadId: message?.threadId ?? id };
	}

	private record(fields: Record<string, unknown>): void {
		this.historyId += 1n;
		this.history.push({ id: String(this.historyId), ...fields });
	}

	answer(request: FakeRequest): Response {
		const { path, params } = request;
		if (path === '/profile') {
			return jsonResponse({
				emailAddress: this.email,
				messagesTotal: this.messages.size,
				historyId: String(this.historyId),
			});
		}
		if (path === '/labels') {
			return jsonResponse({ labels: this.labels });
		}
		if (path === '/messages') {
			return this.list(params);
		}
		if (path.startsWith('/messages/')) {
			const id = decodeURIComponent(path.slice('/messages/'.length));
			const message = this.messages.get(id);
			if (!message) {
				return errorResponse(404, 'notFound');
			}
			return jsonResponse({
				...structuredClone(message),
				snippet: '',
				sizeEstimate: 1000,
				historyId: String(this.historyId),
			});
		}
		if (path === '/history') {
			return this.listHistory(params);
		}
		return errorResponse(404, 'notFound');
	}

	private list(params: URLSearchParams): Response {
		const terms = (params.get('q') ?? '').split(/\s+/).filter(Boolean);
		const excluded = new Set(['SPAM', 'TRASH']);
		let after = -Infinity;
		let before = Infinity;
		for (const term of terms) {
			const [key, value] = term.split(':');
			if (term === '-in:drafts') excluded.add('DRAFT');
			else if (term === '-in:chats') excluded.add('CHAT');
			else if (term === '-category:promotions') {
				excluded.add('CATEGORY_PROMOTIONS');
			} else if (term === '-category:social') excluded.add('CATEGORY_SOCIAL');
			else if (key === 'after') after = Number(value);
			else if (key === 'before') before = Number(value);
			else throw new Error(`FakeGmail: unsupported query term ${term}`);
		}
		const matches = [...this.messages.values()]
			.filter((m) => !m.labelIds.some((l) => excluded.has(l)))
			.filter((m) => {
				const seconds = Number(m.internalDate) / 1000;
				return seconds >= after && seconds < before;
			})
			.sort((a, b) =>
				Number(b.internalDate) - Number(a.internalDate) ||
				(a.id < b.id ? -1 : 1)
			);
		const offset = Number(params.get('pageToken') ?? '0');
		const size = Number(params.get('maxResults') ?? '100');
		const slice = matches.slice(offset, offset + size);
		const next = offset + size < matches.length ? String(offset + size) : null;
		return jsonResponse({
			...(slice.length
				? { messages: slice.map((m) => ({ id: m.id, threadId: m.threadId })) }
				: {}),
			...(next ? { nextPageToken: next } : {}),
			resultSizeEstimate: matches.length,
		});
	}

	private listHistory(params: URLSearchParams): Response {
		const start = BigInt(params.get('startHistoryId') ?? '0');
		if (start < this.oldestHistoryId) {
			return errorResponse(404, 'notFound');
		}
		const records = this.history.filter((r) => BigInt(r.id) > start);
		const offset = Number(params.get('pageToken') ?? '0');
		const size = Number(params.get('maxResults') ?? '100');
		const slice = records.slice(offset, offset + size);
		const next = offset + size < records.length ? String(offset + size) : null;
		return jsonResponse({
			...(slice.length ? { history: slice } : {}),
			...(next ? { nextPageToken: next } : {}),
			historyId: String(this.historyId),
		});
	}
}

export function errorResponse(
	status: number,
	reason: string,
	headers: HeadersInit = {},
): Response {
	return jsonResponse({
		error: {
			code: status,
			message: 'Error with SECRET-BODY-SENTINEL quoted',
			errors: [{ reason, domain: 'global', message: 'SECRET-BODY-SENTINEL' }],
		},
	}, { status, headers });
}

function callOf(path: string): string {
	if (path === '/profile') return 'getProfile';
	if (path === '/labels') return 'labels.list';
	if (path === '/messages') return 'messages.list';
	if (path.startsWith('/messages/')) return 'messages.get';
	if (path === '/history') return 'history.list';
	return 'unknown';
}

const encoder = new TextEncoder();

export function base64Url(data: string | Uint8Array): string {
	const bytes = typeof data === 'string' ? encoder.encode(data) : data;
	let binary = '';
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(
		/=+$/,
		'',
	);
}

export const BASE_TIME = Date.UTC(2026, 11, 1, 0, 0, 0);

/** A plain-text message `m<n>` sent `n` minutes after `BASE_TIME`. */
export function textMessage(
	n: number,
	overrides: Partial<FakeMessage> & { subject?: string; body?: string } = {},
): FakeMessage {
	const { subject, body, ...rest } = overrides;
	return {
		id: `m${String(n).padStart(4, '0')}`,
		threadId: `t${String(n).padStart(4, '0')}`,
		labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
		internalDate: String(BASE_TIME + n * 60_000),
		payload: {
			mimeType: 'text/plain',
			headers: [
				{ name: 'From', value: 'Zhang San <zhang@example.com>' },
				{ name: 'To', value: 'me@example.com' },
				{ name: 'Subject', value: subject ?? `Message ${n}` },
				{ name: 'Content-Type', value: 'text/plain; charset=UTF-8' },
			],
			body: { size: 10, data: base64Url(body ?? `Body of message ${n}`) },
		},
		...rest,
	};
}
