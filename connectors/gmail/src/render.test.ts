import assert from 'node:assert/strict';
import { base64Url, textMessage } from './fake_gmail.ts';
import type { GmailMessage, GmailPart } from './gmail.ts';
import {
	decodeEncodedWords,
	decodeText,
	extractBody,
	MAX_BODY_BYTES,
	NO_SUBJECT,
	renderMessage,
} from './render.ts';

const context = {
	account: 'me@example.com',
	userLabels: new Map([['Label_1', 'Project A'], ['Label_2', '发票']]),
};

function part(
	mimeType: string,
	data?: string | Uint8Array,
	extra: Partial<GmailPart> & { charset?: string } = {},
): GmailPart {
	const { charset, ...rest } = extra;
	return {
		mimeType,
		headers: [{
			name: 'Content-Type',
			value: `${mimeType}${charset ? `; charset="${charset}"` : ''}`,
		}],
		body: data === undefined ? {} : { size: 1, data: base64Url(data) },
		...rest,
	};
}

function message(payload: GmailPart, overrides: Partial<GmailMessage> = {}) {
	return {
		...textMessage(1),
		payload: {
			...payload,
			headers: [...(payload.headers ?? []), { name: 'Subject', value: 'Hi' }],
		},
		...overrides,
	};
}

Deno.test('renders headers, labels and body as markdown', () => {
	const msg = textMessage(1, {
		labelIds: ['INBOX', 'Label_1', 'Label_2', 'UNREAD'],
		body: 'Hello there',
	});
	const update = renderMessage(msg, context);
	const doc = update.doc;
	assert.equal(doc.id, 'm0001');
	assert.equal(doc.title, 'Message 1');
	assert.equal(doc.content_format, 'markdown');
	assert.equal(doc.doc_type, 'gmail:message');
	assert.equal(doc.doc_updated_at, '2026-12-01T00:01:00.000Z');
	assert.match(
		doc.content!,
		/^\*\*From:\*\* Zhang San \\<zhang@example\.com> {2}\n/,
	);
	assert.match(doc.content!, /\*\*To:\*\* me@example\.com/);
	assert.match(doc.content!, /\*\*Labels:\*\* Project A, 发票/);
	assert.match(doc.content!, /\n\nHello there\n$/);
	assert.doesNotMatch(doc.content!, /UNREAD|INBOX/);
	assert.deepEqual(doc.metadata, {
		url: 'https://mail.google.com/mail/?authuser=me%40example.com#all/t0001',
		created_at: '2026-12-01T00:01:00.000Z',
		thread_id: 't0001',
		from: 'Zhang San <zhang@example.com>',
		labels: ['Project A', '发票'],
		has_attachments: false,
	});
});

Deno.test('an empty subject gets a placeholder title', () => {
	const doc = renderMessage(textMessage(2, { subject: '  ' }), context).doc;
	assert.equal(doc.title, NO_SUBJECT);
});

Deno.test('alternative prefers the HTML version, converted to markdown', () => {
	const html = part(
		'text/html',
		'<style>p{}</style><script>x()</script><p>Hello <b>world</b> <a href="https://example.com/x">link</a></p><img src="cid:1">',
	);
	const alt = part('multipart/alternative', undefined, {
		parts: [part('text/plain', 'plain text'), html],
	});
	assert.equal(
		extractBody(alt).text,
		'Hello **world** [link](https://example.com/x)',
	);
	// HTML inside multipart/related, followed by a calendar alternative.
	const related = part('multipart/alternative', undefined, {
		parts: [
			part('text/plain', 'plain text'),
			part('multipart/related', undefined, {
				parts: [part('text/html', '<p>rich</p>')],
			}),
			part('text/calendar', 'BEGIN:VCALENDAR'),
		],
	});
	assert.equal(extractBody(related).text, 'rich');
	const plainOnly = part('multipart/alternative', undefined, {
		parts: [part('text/plain', '    indented *text*')],
	});
	assert.equal(
		extractBody(plainOnly).text,
		'\u00a0\u00a0\u00a0\u00a0indented \\*text\\*',
	);
});

Deno.test('mixed lists attachments and concatenates text', () => {
	const mixed = part('multipart/mixed', undefined, {
		parts: [
			part('text/plain', 'first'),
			{
				...part('application/pdf'),
				filename: '报价单.pdf',
				body: { size: 319_488, attachmentId: 'a1' },
			},
			part('text/plain', 'second'),
		],
	});
	const body = extractBody(mixed);
	assert.equal(body.text, 'first\n\nsecond');
	assert.deepEqual(body.attachments, [{
		name: '报价单.pdf',
		mimeType: 'application/pdf',
		size: 319_488,
	}]);
	const doc = renderMessage(message(mixed), context).doc;
	assert.match(
		doc.content!,
		/\*\*Attachments:\*\* 报价单\.pdf \(application\/pdf, 312 KB\)/,
	);
	assert.equal((doc.metadata as Record<string, unknown>).has_attachments, true);
});

Deno.test('inline images in related parts are not attachments', () => {
	const related = part('multipart/related', undefined, {
		parts: [part('text/html', '<p>hi</p>'), {
			...part('image/png'),
			filename: 'logo.png',
			body: { size: 10, attachmentId: 'x' },
		}],
	});
	assert.deepEqual(extractBody(related).attachments, []);
});

Deno.test('forwarded messages are expanded', () => {
	const inner = part('text/plain', 'inner body', {
		headers: [
			{ name: 'From', value: 'Li Si <li@example.com>' },
			{ name: 'Subject', value: 'Original' },
			{ name: 'Content-Type', value: 'text/plain; charset=utf-8' },
		],
	});
	const mixed = part('multipart/mixed', undefined, {
		parts: [part('text/plain', 'see below'), {
			...part('message/rfc822'),
			parts: [inner],
		}],
	});
	const text = extractBody(mixed).text;
	assert.match(
		text,
		/see below\n\n\\---------- Forwarded message ---------- {2}\nFrom: Li Si \\<li@example\.com> {2}\nSubject: Original\n\ninner body/,
	);
});

Deno.test('decodes GBK, Big5 and ISO-2022-JP bodies', () => {
	const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]);
	assert.equal(
		extractBody(part('text/plain', gbk, { charset: 'GBK' })).text,
		'你好',
	);
	const big5 = new Uint8Array([0xa7, 0x41, 0xa6, 0x6e]);
	assert.equal(
		extractBody(part('text/plain', big5, { charset: 'big5' })).text,
		'你好',
	);
	const jis = new Uint8Array([
		0x1b,
		0x24,
		0x42,
		0x24,
		0x33,
		0x24,
		0x73,
		0x24,
		0x4b,
		0x24,
		0x41,
		0x24,
		0x4f,
		0x1b,
		0x28,
		0x42,
	]);
	assert.equal(
		extractBody(part('text/plain', jis, { charset: 'iso-2022-jp' })).text,
		'こんにちは',
	);
});

Deno.test('valid UTF-8 wins over a wrong label; unknown charsets fall back', () => {
	const utf8 = new TextEncoder().encode('你好');
	assert.equal(decodeText(utf8, 'gbk'), '你好');
	assert.equal(decodeText(utf8, 'x-unknown'), '你好');
});

Deno.test('decodes RFC 2047 encoded words', () => {
	assert.equal(
		decodeEncodedWords('=?UTF-8?B?5L2g5aW9?= =?UTF-8?Q?_world?='),
		'你好 world',
	);
	assert.equal(
		decodeEncodedWords('=?gb2312?B?xOO6ww==?= <a@b.c>'),
		'你好 <a@b.c>',
	);
	assert.equal(decodeEncodedWords('plain'), 'plain');
});

Deno.test('truncates oversized bodies and notes unfetched ones', () => {
	const big = 'x'.repeat(MAX_BODY_BYTES + 10);
	const doc = renderMessage(message(part('text/plain', big)), context).doc;
	assert.ok(
		new TextEncoder().encode(doc.content!).length < MAX_BODY_BYTES + 1_000,
	);
	assert.match(doc.content!, /\[Message body truncated\]\n$/);
	const large = {
		...part('text/plain'),
		body: { size: 30_000_000, attachmentId: 'big' },
	};
	assert.match(extractBody(large).text, /too large; not fetched/);
});

Deno.test('alternative keeps readable plain text when HTML has no visible text', () => {
	const alt = part('multipart/alternative', undefined, {
		parts: [
			part('text/plain', 'Invoice *42*'),
			part('multipart/related', undefined, {
				parts: [part('text/html', '<img src="cid:banner">')],
			}),
		],
	});
	assert.equal(extractBody(alt).text, 'Invoice \\*42\\*');
});

Deno.test('alternative keeps inline plain text when HTML must be fetched', () => {
	const alt = part('multipart/alternative', undefined, {
		parts: [
			part('text/plain', 'Invoice 42'),
			part('text/html', undefined, {
				body: { attachmentId: 'part2', size: 2000000 },
			}),
		],
	});
	assert.equal(extractBody(alt).text, 'Invoice 42');
});
