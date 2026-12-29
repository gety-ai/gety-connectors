// HTML mail body → readable plain text. Scripts, styles and images are
// dropped, block elements become line breaks, list items get a bullet, and a
// link keeps its text followed by the address. Parsing (including entity
// decoding) is htmlparser2's; only the text layout is done here.

import { Parser } from 'htmlparser2';

const SKIPPED = new Set([
	'head',
	'script',
	'style',
	'title',
	'noscript',
	'template',
	'svg',
]);
const BLOCKS = new Set([
	'address',
	'article',
	'aside',
	'blockquote',
	'center',
	'dd',
	'div',
	'dl',
	'dt',
	'figcaption',
	'figure',
	'footer',
	'form',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'header',
	'hr',
	'main',
	'nav',
	'ol',
	'p',
	'pre',
	'section',
	'table',
	'tbody',
	'thead',
	'tfoot',
	'tr',
	'ul',
]);

export function htmlToText(html: string): string {
	let out = '';
	let skipDepth = 0;
	let preDepth = 0;
	const links: { href: string | null; start: number }[] = [];
	const breakLine = () => {
		out += '\n';
	};
	const parser = new Parser({
		onopentag(name, attributes) {
			if (SKIPPED.has(name)) {
				skipDepth += 1;
				return;
			}
			if (skipDepth > 0) {
				return;
			}
			if (name === 'br') {
				breakLine();
			} else if (name === 'li') {
				out += '\n- ';
			} else if (name === 'td' || name === 'th') {
				out += ' ';
			} else if (BLOCKS.has(name)) {
				breakLine();
				if (name === 'pre') {
					preDepth += 1;
				}
			} else if (name === 'a') {
				const href = attributes.href?.trim() ?? '';
				links.push({
					href: /^https?:\/\//i.test(href) ? href : null,
					start: out.length,
				});
			}
		},
		ontext(text) {
			if (skipDepth > 0) {
				return;
			}
			out += preDepth > 0
				? text.replace(/\u00a0/g, ' ')
				: text.replace(/[\s\u00a0]+/g, ' ');
		},
		onclosetag(name) {
			if (SKIPPED.has(name)) {
				skipDepth = Math.max(0, skipDepth - 1);
				return;
			}
			if (skipDepth > 0) {
				return;
			}
			if (name === 'a') {
				const link = links.pop();
				const label = link ? out.slice(link.start).trim() : '';
				if (link?.href && label !== link.href) {
					out += label ? ` [${link.href}]` : link.href;
				}
			} else if (BLOCKS.has(name)) {
				breakLine();
				if (name === 'pre') {
					preDepth = Math.max(0, preDepth - 1);
				}
			}
		},
	}, { decodeEntities: true });
	parser.write(html);
	parser.end();
	return out
		.split('\n')
		.map((line) => line.replace(/[ \t]+$/g, '').replace(/^ (?=\S)/, ''))
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}
