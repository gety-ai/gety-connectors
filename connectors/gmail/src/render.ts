// A `format=full` Gmail message → one Gety markdown document.
//
// The body is markdown: in multipart/alternative the HTML version converted
// (the plain text version when the HTML has no text); multipart/mixed parts in
// order; forwarded messages (message/rfc822) expanded. Plain text is escaped
// so it shows as written. Attachments are listed by name, type and size and
// never downloaded.

import type { DocUpdate } from '@gety-ai/connector-sdk';
import { clampUtf8 } from '@gety-connectors/utils/text';
import type { GmailMessage, GmailPart } from './gmail.ts';
import {
	escapeMarkdown,
	htmlToMarkdown,
	plainTextToMarkdown,
	trimBlankLines,
} from './html.ts';

export const DOC_TYPE = 'gmail:message';
/** Body text kept per message, in UTF-8 bytes. */
export const MAX_BODY_BYTES = 1024 * 1024;
export const NO_SUBJECT = '(no subject)';
const TRUNCATED_NOTICE = '\n\n[Message body truncated]';
const BODY_NOT_FETCHED = '\\[Message body too large; not fetched\\]';

export interface RenderContext {
	/** The mailbox address, for the `authuser` of links. */
	account: string;
	/** Label id → name, for user labels only. */
	userLabels: ReadonlyMap<string, string>;
}

export interface Attachment {
	name: string;
	mimeType: string;
	size: number | undefined;
}

export function renderMessage(
	message: GmailMessage,
	context: RenderContext,
): Extract<DocUpdate, { kind: 'upsert' }> {
	const headers = message.payload.headers ?? [];
	const subject = headerValue(headers, 'subject')?.trim();
	const from = headerValue(headers, 'from');
	const body = extractBody(message.payload);
	const labels = message.labelIds.flatMap((id) => {
		const name = context.userLabels.get(id);
		return name === undefined ? [] : [name];
	});
	const timestamp = internalDateIso(message.internalDate);

	const lines: string[] = [];
	const field = (name: string, value: string | undefined) => {
		const text = value?.replace(/\s+/g, ' ').trim();
		if (text) {
			lines.push(`**${name}:** ${escapeMarkdown(text)}`);
		}
	};
	field('From', from);
	field('To', headerValue(headers, 'to'));
	field('Cc', headerValue(headers, 'cc'));
	field('Date', formatLocalDate(Number(message.internalDate)));
	field('Labels', labels.join(', '));
	field(
		'Attachments',
		body.attachments.map((a) =>
			`${a.name} (${a.mimeType}${
				a.size === undefined ? '' : `, ${formatSize(a.size)}`
			})`
		).join('; '),
	);
	const text =
		clampUtf8(trimBlankLines(body.text), MAX_BODY_BYTES, TRUNCATED_NOTICE)
			.content;
	const content = lines.join('  \n') + (text ? `\n\n${text}` : '') + '\n';

	return {
		kind: 'upsert',
		doc: {
			id: message.id,
			title: subject || NO_SUBJECT,
			content,
			content_format: 'markdown',
			doc_type: DOC_TYPE,
			doc_updated_at: timestamp,
			metadata: {
				url: threadUrl(context.account, message.threadId),
				created_at: timestamp,
				thread_id: message.threadId,
				from: from ?? null,
				labels,
				has_attachments: body.attachments.length > 0,
			},
		},
	};
}

export function threadUrl(account: string, threadId: string): string {
	return `https://mail.google.com/mail/?authuser=${
		encodeURIComponent(account)
	}#all/${encodeURIComponent(threadId)}`;
}

/** `internalDate` (epoch milliseconds as a string) as RFC 3339 UTC. */
export function internalDateIso(internalDate: string): string {
	return new Date(Number(internalDate)).toISOString();
}

/** `2026-12-29 14:03 +08:00` in the machine's time zone. */
export function formatLocalDate(ms: number): string {
	const date = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, '0');
	const offset = -date.getTimezoneOffset();
	const sign = offset < 0 ? '-' : '+';
	const abs = Math.abs(offset);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${
		pad(date.getDate())
	} ${pad(date.getHours())}:${pad(date.getMinutes())} ${sign}${
		pad(Math.floor(abs / 60))
	}:${pad(abs % 60)}`;
}

export function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${Math.round(bytes / 1024)} KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function headerValue(
	headers: readonly { name: string; value: string }[],
	name: string,
): string | undefined {
	const header = headers.find((h) => h.name.toLowerCase() === name);
	return header === undefined ? undefined : decodeEncodedWords(header.value);
}

interface Body {
	text: string;
	attachments: Attachment[];
}

export function extractBody(payload: GmailPart): Body {
	const texts: string[] = [];
	const attachments: Attachment[] = [];
	walk(payload, texts, attachments, false);
	return { text: texts.join('\n\n'), attachments };
}

function walk(
	part: GmailPart,
	texts: string[],
	attachments: Attachment[],
	inRelated: boolean,
): void {
	const type = part.mimeType;
	if (isAttachment(part, inRelated)) {
		attachments.push({
			name: decodeEncodedWords(part.filename ?? ''),
			mimeType: type,
			size: part.body?.size,
		});
		return;
	}
	if (type === 'multipart/alternative') {
		const candidates = (part.parts ?? []).filter((child) =>
			!isAttachment(child, false)
		);
		// The HTML version (alone or inside multipart/related) when it has text,
		// else the plain one; failing both, whichever says anything (such as
		// the not-fetched note), the last alternative being the richest.
		const rendered = candidates.map((child) => {
			const texts: string[] = [];
			const attachments: Attachment[] = [];
			walk(child, texts, attachments, inRelated);
			return { child, texts, attachments };
		});
		const readable = (r: (typeof rendered)[number]) =>
			r.texts.some((text) => text !== BODY_NOT_FETCHED);
		const chosen = rendered.findLast((r) =>
			containsHtml(r.child) && readable(r)
		) ??
			rendered.find((r) => r.child.mimeType === 'text/plain' && readable(r)) ??
			rendered.findLast(readable) ??
			rendered.findLast((r) =>
				r.texts.length > 0
			) ??
			rendered.at(-1);
		if (chosen) {
			texts.push(...chosen.texts);
			attachments.push(...chosen.attachments);
		}
		return;
	}
	if (type.startsWith('multipart/')) {
		for (const child of part.parts ?? []) {
			walk(child, texts, attachments, type === 'multipart/related');
		}
		return;
	}
	if (type === 'message/rfc822') {
		const inner = part.parts ?? [];
		const headers = inner[0]?.headers ?? part.headers ?? [];
		const lines = ['---------- Forwarded message ----------'];
		for (const name of ['from', 'date', 'subject', 'to']) {
			const value = headerValue(headers, name);
			if (value) {
				lines.push(`${name[0].toUpperCase()}${name.slice(1)}: ${value}`);
			}
		}
		texts.push(plainTextToMarkdown(lines.join('\n')));
		for (const child of inner) {
			walk(child, texts, attachments, false);
		}
		return;
	}
	if (type !== 'text/plain' && type !== 'text/html') {
		return;
	}
	if (part.body?.data === undefined) {
		if (part.body?.attachmentId !== undefined) {
			texts.push(BODY_NOT_FETCHED);
		}
		return;
	}
	const decoded = decodeText(
		base64UrlBytes(part.body.data),
		charsetOf(part),
	);
	const text = type === 'text/html'
		? htmlToMarkdown(decoded)
		: plainTextToMarkdown(decoded);
	if (text.trim()) {
		texts.push(trimBlankLines(text));
	}
}

function containsHtml(part: GmailPart): boolean {
	return part.mimeType === 'text/html' ||
		(part.mimeType.startsWith('multipart/') &&
			(part.parts ?? []).some(containsHtml));
}

function isAttachment(part: GmailPart, inRelated: boolean): boolean {
	const disposition = headerValue(part.headers ?? [], 'content-disposition')
		?.toLowerCase() ?? '';
	if (!part.filename) {
		return disposition.startsWith('attachment') &&
			!part.mimeType.startsWith('multipart/');
	}
	// Images referenced from the HTML (signatures, logos) are not attachments
	// a reader thinks of.
	if (inRelated && part.mimeType.startsWith('image/')) {
		return false;
	}
	return !part.mimeType.startsWith('multipart/');
}

function charsetOf(part: GmailPart): string | undefined {
	const type = headerValue(part.headers ?? [], 'content-type');
	const match = type ? /charset\s*=\s*"?([^";\s]+)"?/i.exec(type) : null;
	return match?.[1].toLowerCase();
}

export function base64UrlBytes(data: string): Uint8Array {
	const base64 = data.replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
	const padded = base64 + '='.repeat((4 - base64.length % 4) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

/**
 * Decodes body bytes. Bytes that contain non-ASCII and are valid UTF-8 are
 * read as UTF-8 whatever the declared charset (a mislabeled message, or a
 * body Gmail already transcoded); otherwise the declared charset is used
 * (which also covers 7-bit encodings such as ISO-2022-JP). An unknown
 * charset falls back to lenient UTF-8.
 */
export function decodeText(bytes: Uint8Array, charset?: string): string {
	if (bytes.some((byte) => byte >= 0x80)) {
		try {
			return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		} catch {
			// Not UTF-8: use the declared charset.
		}
	}
	try {
		return new TextDecoder(charset ?? 'utf-8').decode(bytes);
	} catch {
		return new TextDecoder('utf-8').decode(bytes);
	}
}

/**
 * RFC 2047 encoded words (`=?charset?B|Q?text?=`). Gmail usually decodes
 * headers already; this only acts on values that still carry encoded words.
 */
export function decodeEncodedWords(value: string): string {
	if (!value.includes('=?')) {
		return value;
	}
	return value
		// Whitespace between adjacent encoded words is not part of the text.
		.replace(/(\?=)\s+(=\?)/g, '$1$2')
		.replace(
			/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g,
			(whole, charset: string, encoding: string, text: string) => {
				try {
					const bytes = encoding.toUpperCase() === 'B'
						? base64UrlBytes(text)
						: qBytes(text);
					return decodeText(bytes, charset.split('*')[0].toLowerCase());
				} catch {
					return whole;
				}
			},
		);
}

function qBytes(text: string): Uint8Array {
	const out: number[] = [];
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === '_') {
			out.push(0x20);
		} else if (
			ch === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))
		) {
			out.push(parseInt(text.slice(i + 1, i + 3), 16));
			i += 2;
		} else {
			out.push(ch.charCodeAt(0) & 0xff);
		}
	}
	return new Uint8Array(out);
}
