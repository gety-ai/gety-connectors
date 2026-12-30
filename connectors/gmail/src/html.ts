/// <reference lib="dom" />

// Mail body → markdown.
//
// HTML is parsed with domino (the DOM turndown's own Node build uses),
// cleaned for mail, then written by turndown. Mail HTML is laid out with
// nested tables, so a table becomes a markdown table only when it looks like
// data (rows of short cells); every other table's rows and cells are
// written as blocks.
// Hidden text (preheaders, message ids), tracking images and empty links are
// dropped; an image keeps its alt text.
//
// Plain text is shown as written: markdown syntax is escaped, leading
// indentation is kept without turning into a code block, line breaks are
// kept, and web addresses become links.

// The import map points `turndown` at its browser build: the Node build
// loads domino with a `require` the bundler cannot resolve. The browser build
// never parses a string here, since it is given domino's tree.
import domino from '@mixmark-io/domino';
// @ts-types="@types/turndown"
import TurndownService from 'turndown';

type TurndownNode = TurndownService.Node;

const REMOVED = new Set([
	'head',
	'script',
	'style',
	'template',
	'noscript',
	'svg',
	'title',
	'meta',
	'link',
	'object',
	'iframe',
	'video',
	'audio',
	'map',
].map((tag) => tag.toUpperCase()));
const HIDDEN_STYLE =
	/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all)/i;
/** Content that makes a table cell a layout block rather than data. */
const BLOCK_CONTENT = new Set([
	'TABLE',
	'BR',
	'P',
	'DIV',
	'UL',
	'OL',
	'H1',
	'H2',
	'H3',
	'H4',
	'H5',
	'H6',
	'BLOCKQUOTE',
	'PRE',
	'HR',
]);
/** Marks a data table with its width; every other table is laid out for
 * looks, its rows and cells written as blocks. (Attributes, since turndown
 * converts a clone of the tree.) */
const DATA_COLUMNS = 'data-gety-columns';
/** Marks a data table's first row, written as the header. */
const HEADER_ROW = 'data-gety-header';
const TABLE_PARTS = new Set(['TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR']);
/** Zero-width and soft-hyphen characters mail uses for padding and tracking. */
const INVISIBLE = /[\u00ad\u034f\u180e\u200b\u200c\u2060\ufeff]/g;
/** A zero-width joiner, except one joining an emoji sequence (👩‍💻). */
const LOOSE_JOINER =
	/(?<!\p{Extended_Pictographic}[\u{1f3fb}-\u{1f3ff}\ufe0f]?)\u200d/gu;
/** One data table cell may hold this much text before the table is layout. */
const MAX_DATA_CELL_CHARS = 200;

const turndown = createTurndown();

export function htmlToMarkdown(html: string): string {
	const document = domino.createDocument(html);
	const body = document.body;
	if (!body) {
		return '';
	}
	clean(body);
	return tidy(turndown.turndown(body as unknown as HTMLElement));
}

function clean(root: Element): void {
	// One pass over a snapshot of the elements: domino's selector engine is
	// slow on the deep table trees mail is made of.
	const tables: Element[] = [];
	for (const element of Array.from(root.getElementsByTagName('*'))) {
		if (!element.parentNode) {
			continue; // Inside an element removed earlier in this pass.
		}
		const tag = element.tagName;
		if (
			REMOVED.has(tag) || element.hasAttribute('hidden') ||
			HIDDEN_STYLE.test(element.getAttribute('style') ?? '')
		) {
			element.remove();
		} else if (tag === 'IMG') {
			const alt = (element.getAttribute('alt') ?? '').replace(/\s+/g, ' ')
				.trim();
			if (alt && !isPixel(element)) {
				element.replaceWith(root.ownerDocument.createTextNode(` ${alt} `));
			} else {
				element.remove();
			}
		} else if (tag === 'TABLE') {
			tables.push(element);
		}
	}
	for (const link of Array.from(root.getElementsByTagName('a'))) {
		const href = (link.getAttribute('href') ?? '').trim();
		if (!/^https?:\/\//i.test(href)) {
			unwrap(link);
		} else if (!stripInvisible(link.textContent ?? '').trim()) {
			link.remove();
		}
	}
	linkifyText(root);
	for (const table of tables) {
		markDataTable(table);
	}
}

function stripInvisible(text: string): string {
	return text.replace(INVISIBLE, '').replace(LOOSE_JOINER, '');
}

/** Wraps web addresses written as text in links. */
function linkifyText(node: Node): void {
	for (const child of Array.from(node.childNodes)) {
		if (child.nodeType === 1) {
			if (!['A', 'PRE', 'CODE'].includes(child.nodeName)) {
				linkifyText(child);
			}
			continue;
		}
		const text = child.nodeType === 3 ? child.nodeValue ?? '' : '';
		const matches = [...text.matchAll(URL)];
		if (matches.length === 0) {
			continue;
		}
		const document = child.ownerDocument!;
		const parts: (string | Element)[] = [];
		let last = 0;
		for (const match of matches) {
			const url = trimUrl(match[0]);
			parts.push(text.slice(last, match.index));
			const link = document.createElement('a');
			link.setAttribute('href', url);
			link.textContent = url;
			parts.push(link);
			last = match.index + url.length;
		}
		parts.push(text.slice(last));
		(child as ChildNode).replaceWith(...parts);
	}
}

function isPixel(image: Element): boolean {
	const width = Number(image.getAttribute('width'));
	const height = Number(image.getAttribute('height'));
	return (width > 0 && width <= 2) || (height > 0 && height <= 2);
}

/** Marks the table as data when it is rows of short cells. A table with
 * merged cells stays layout: a markdown table cannot place them. */
function markDataTable(table: Element): void {
	if (table.getAttribute('role') === 'presentation') {
		return;
	}
	const rows = ownRows(table);
	if (rows.length < 2) {
		return;
	}
	let columns = 0;
	for (const row of rows) {
		const cells = ownCells(row);
		columns = Math.max(columns, cells.length);
		for (const cell of cells) {
			if (
				Number(cell.getAttribute('colspan') ?? 1) > 1 ||
				// A zero rowspan extends to the end of the row group.
				Number(cell.getAttribute('rowspan') ?? 1) !== 1 ||
				hasBlockContent(cell) ||
				(cell.textContent ?? '').trim().length > MAX_DATA_CELL_CHARS
			) {
				return;
			}
		}
	}
	if (columns >= 2) {
		table.setAttribute(DATA_COLUMNS, String(columns));
		rows[0].setAttribute(HEADER_ROW, '');
	}
}

function hasBlockContent(element: Element): boolean {
	for (const child of childElements(element)) {
		if (BLOCK_CONTENT.has(child.tagName) || hasBlockContent(child)) {
			return true;
		}
	}
	return false;
}

function ownRows(table: Element): Element[] {
	const rows: Element[] = [];
	for (const child of childElements(table)) {
		if (child.tagName === 'TR') {
			rows.push(child);
		} else if (TABLE_PARTS.has(child.tagName)) {
			rows.push(...childElements(child).filter((c) => c.tagName === 'TR'));
		}
	}
	return rows;
}

function ownCells(row: Element): Element[] {
	return childElements(row).filter((c) =>
		c.tagName === 'TD' || c.tagName === 'TH'
	);
}

// domino's collections are not iterable.
function childElements(element: Element): Element[] {
	return Array.from(element.children);
}

function unwrap(element: Element): void {
	element.replaceWith(...Array.from(element.childNodes));
}

function createTurndown(): TurndownService {
	const service = new TurndownService({
		headingStyle: 'atx',
		hr: '---',
		bulletListMarker: '-',
		codeBlockStyle: 'fenced',
		emDelimiter: '*',
		strongDelimiter: '**',
		linkStyle: 'inlined',
	});
	service.escape = escapeHtmlText;
	service.addRule('link', {
		filter: (node) => node.nodeName === 'A' && node.hasAttribute('href'),
		replacement: (content, node) => {
			const href = (node as Element).getAttribute('href')!.trim()
				.replace(/\(/g, '%28').replace(/\)/g, '%29');
			const text = content.replace(/\s*\n\s*/g, ' ').trim();
			if (!text) {
				return '';
			}
			if (text.replace(/\\/g, '') === href) {
				return `<${href}>`;
			}
			return `[${text}](${href})`;
		},
	});
	// turndown pads list markers to four columns; one space is enough.
	service.addRule('listItem', {
		filter: 'li',
		replacement: (content, node) => {
			const parent = node.parentNode as Element;
			let prefix = '- ';
			if (parent.nodeName === 'OL') {
				const start = Number(parent.getAttribute('start')) || 1;
				prefix = `${start + childElements(parent).indexOf(node as Element)}. `;
			}
			const body = content.replace(/^\n+/, '').replace(/\n+$/, '\n')
				.replace(/\n(?=.)/g, '\n' + ' '.repeat(prefix.length));
			const last = !node.nextSibling || /\n$/.test(body);
			return prefix + body + (last ? '' : '\n');
		},
	});
	// `<pre>` without a `<code>` child (turndown's own rule needs one).
	service.addRule('preformatted', {
		filter: (node) =>
			node.nodeName === 'PRE' && node.firstElementChild?.nodeName !== 'CODE',
		replacement: (_content, node) => fence(node.textContent ?? ''),
	});
	service.addRule('strikethrough', {
		filter: ['del', 's', 'strike'] as TurndownService.Filter,
		replacement: (content) => content.trim() ? `~~${content}~~` : '',
	});
	// A layout table's parts are blocks; a data table's are written as a
	// markdown table.
	const block = (content: string) => `\n\n${content}\n\n`;
	service.addRule('tableCell', {
		filter: ['th', 'td'],
		replacement: (content, node) => {
			if (isLayout(node)) {
				return block(content);
			}
			const text = content.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
			return `${node.previousElementSibling ? ' ' : '| '}${text} |`;
		},
	});
	service.addRule('tableRow', {
		filter: 'tr',
		replacement: (content, node) => {
			if (isLayout(node)) {
				return block(content);
			}
			// Short rows are padded so every row has the header's width.
			const columns = Number(tableOf(node).getAttribute(DATA_COLUMNS));
			const missing = columns - ownCells(node as Element).length;
			const row = content + ' |'.repeat(Math.max(0, missing));
			if ((node as Element).hasAttribute(HEADER_ROW)) {
				return `\n${row}\n|${' --- |'.repeat(columns)}\n`;
			}
			return `${row}\n`;
		},
	});
	service.addRule('tableSection', {
		filter: ['thead', 'tbody', 'tfoot', 'caption'],
		replacement: (content, node) =>
			isLayout(node) || node.nodeName === 'CAPTION' ? block(content) : content,
	});
	service.addRule('table', {
		filter: 'table',
		replacement: (content) => block(content.trim()),
	});
	return service;
}

function isLayout(node: TurndownNode): boolean {
	return !tableOf(node).hasAttribute(DATA_COLUMNS);
}

function tableOf(part: TurndownNode): Element {
	let node = part.parentNode as Element;
	while (node.tagName !== 'TABLE') {
		node = node.parentNode as Element;
	}
	return node;
}

function fence(code: string): string {
	const text = code.replace(/\n$/, '');
	const longest = Math.max(
		2,
		...[...text.matchAll(/`+/g)].map((m) => m[0].length),
	);
	const marker = '`'.repeat(longest + 1);
	return `\n\n${marker}\n${text}\n${marker}\n\n`;
}

/** Drops invisible padding, turns no-break spaces into spaces and collapses
 * blank runs, leaving code blocks as they are. */
function tidy(markdown: string): string {
	const lines = stripInvisible(markdown).split('\n');
	const out: string[] = [];
	let fenceMarker: string | null = null;
	for (const line of lines) {
		const marker = /^(`{3,})/.exec(line)?.[1];
		if (fenceMarker !== null) {
			out.push(line);
			if (marker !== undefined && line.trim() === fenceMarker) {
				fenceMarker = null;
			}
			continue;
		}
		if (marker !== undefined) {
			fenceMarker = marker;
			out.push(line);
			continue;
		}
		// Indentation made of no-break spaces is presentation, not a code block.
		const text = line
			.replace(/^((?:> ?)*)[ \u00a0]*\u00a0[ \u00a0]*/, '$1')
			.replace(/\u00a0/g, ' ');
		const trimmed = text.trim();
		if (/^(?:>\s*)+$/.test(trimmed)) {
			if (out.at(-1)?.trim() !== trimmed.replace(/\s+/g, ' ')) {
				out.push(trimmed.replace(/\s+/g, ' '));
			}
			continue;
		}
		if (!trimmed) {
			if (out.length > 0 && out.at(-1) !== '') {
				out.push('');
			}
			continue;
		}
		// Keep a hard break's two trailing spaces; drop other trailing space.
		const hardBreak = /\S {2,}$/.test(text);
		out.push(text.trimEnd() + (hardBreak ? '  ' : ''));
	}
	return out.join('\n').trim();
}

/** A web address; it ends at space, quotes, brackets and full-width
 * punctuation (a Chinese sentence often runs on right after a link). */
const URL =
	/https?:\/\/[^\s<>"'`。，、；：！？（）【】《》「」『』〈〉“”‘’…]+/g;

/**
 * Plain text → markdown that renders as the text was written: syntax is
 * escaped, line breaks are kept, leading spaces become no-break spaces (four
 * spaces would otherwise start a code block) and web addresses become links.
 * Character references some senders leave in plain text (`&#x27;`) are
 * decoded.
 */
export function plainTextToMarkdown(text: string): string {
	const lines = decodeReferences(stripInvisible(text))
		.replace(/\r\n?/g, '\n')
		.split('\n');
	return trimBlankLines(
		lines.map((line) => {
			const indent = /^[ \t]*/.exec(line)![0];
			const rest = line.slice(indent.length).trimEnd();
			if (!rest) {
				return '';
			}
			const lead = indent.replace(/\t/g, '    ').replace(/ /g, '\u00a0');
			return lead + escapeLineStart(linkify(rest)) + '  ';
		}).join('\n').replace(/\n{3,}/g, '\n\n'),
	);
}

/** Trims blank lines and trailing space, keeping the first line's no-break
 * indentation (which `String.prototype.trim` removes). */
export function trimBlankLines(text: string): string {
	return text.replace(/^(?:[ \t\r]*\n)+/, '').replace(/\s+$/, '');
}

/** Escapes text for one markdown line. */
export function escapeMarkdown(text: string): string {
	return escapeLineStart(escapeInline(text));
}

function linkify(line: string): string {
	let out = '';
	let last = 0;
	for (const match of line.matchAll(URL)) {
		const url = trimUrl(match[0]);
		out += escapeInline(line.slice(last, match.index)) + `<${url}>`;
		last = match.index + url.length;
	}
	return out + escapeInline(line.slice(last));
}

/** Drops punctuation that ends a sentence rather than the address. */
function trimUrl(url: string): string {
	let end = url.length;
	while (end > 0) {
		const ch = url[end - 1];
		if ('.,;:!?\'"'.includes(ch)) {
			end -= 1;
		} else if (ch === ')' || ch === ']') {
			const open = ch === ')' ? '(' : '[';
			const body = url.slice(0, end);
			if (body.split(open).length >= body.split(ch).length) {
				break;
			}
			end -= 1;
		} else {
			break;
		}
	}
	return url.slice(0, end);
}

/** Escapes the text of an HTML text node (turndown's escape, with `<` and
 * `&` added and `_` inside words left alone). */
function escapeHtmlText(text: string): string {
	return text
		.replace(/[\\`*[\]<~]/g, '\\$&')
		.replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_')
		.replace(/&(?=#?[0-9A-Za-z]+;)/g, '\\&')
		.replace(/^(#{1,6}[ \t]|>|[-+][ \t]|=+)/gm, '\\$1')
		.replace(/^(\d+)\. /gm, '$1\\. ');
}

function escapeInline(text: string): string {
	return text
		.replace(/[\\`*[\]<~|]/g, '\\$&')
		// `_` inside a word (snake_case) is not emphasis.
		.replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_')
		// Only an `&` that reads as a character reference.
		.replace(/&(?=#?[0-9A-Za-z]+;)/g, '\\&');
}

/** Escapes what makes a line a heading, list, quote, rule or table. */
function escapeLineStart(line: string): string {
	return line
		.replace(/^([-+=#>])/, '\\$1')
		.replace(/^(\d{1,9})([.)])/, '$1\\$2');
}

const NAMED_REFERENCES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: '\u00a0',
};

function decodeReferences(text: string): string {
	return text.replace(
		/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/g,
		(whole, dec?: string, hex?: string, name?: string) => {
			if (name) {
				return NAMED_REFERENCES[name];
			}
			const code = dec ? Number(dec) : parseInt(hex!, 16);
			return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
				? String.fromCodePoint(code)
				: whole;
		},
	);
}
