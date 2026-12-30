import assert from 'node:assert/strict';
import { escapeMarkdown, htmlToMarkdown, plainTextToMarkdown } from './html.ts';

// Each sample in testdata/mail is a made-up message shaped like a real kind
// of mail; `<name>.md` next to it is the expected markdown.
const SAMPLES = new URL('./testdata/mail/', import.meta.url);

for (const entry of Deno.readDirSync(SAMPLES)) {
	if (entry.name.endsWith('.md')) {
		continue;
	}
	Deno.test(`sample ${entry.name}`, () => {
		const input = Deno.readTextFileSync(new URL(entry.name, SAMPLES));
		const expected = Deno.readTextFileSync(
			new URL(`${entry.name}.md`, SAMPLES),
		);
		const actual = entry.name.endsWith('.txt')
			? plainTextToMarkdown(input)
			: htmlToMarkdown(input);
		assert.equal(actual + '\n', expected);
	});
}

Deno.test('drops head, scripts, hidden text and tracking images', () => {
	assert.equal(
		htmlToMarkdown(
			'<html><head><title>T</title><style>p{color:red}</style></head><body>' +
				'<div style="display:none">preheader&zwnj;&nbsp;&zwnj;</div>' +
				'<script>alert(1)</script><p>Hello <b>world</b> &amp; you&nbsp;all</p>' +
				'<span style="color:red; DISPLAY: none">id</span>' +
				'<img src="https://t.example/o.gif" width="1" height="1" alt="x">' +
				'<img src="cid:logo">' +
				'</body></html>',
		),
		'Hello **world** & you all',
	);
});

Deno.test('links keep their address; others are unwrapped or dropped', () => {
	assert.equal(
		htmlToMarkdown(
			'<p><a href="https://example.com/x" title="t">the link</a>, ' +
				'<a href="https://example.com/y">https://example.com/y</a>, ' +
				'<a href="mailto:a@b.c">a@b.c</a>, <a href="#top">top</a>, ' +
				'<a href="https://example.com/z"><img src="x.png"></a>' +
				'<a href="https://example.com/(a)"><img alt="Logo" src="l.png"></a> ' +
				'and https://example.com/bare.</p>',
		),
		'[the link](https://example.com/x), <https://example.com/y>, a@b.c, ' +
			'top, [Logo](https://example.com/%28a%29) and ' +
			'<https://example.com/bare>.',
	);
});

Deno.test('layout tables become blocks; data tables become tables', () => {
	assert.equal(
		htmlToMarkdown(
			'<table role="presentation"><tr><td>Logo</td><td>Menu</td></tr>' +
				'<tr><td>Body</td></tr></table>' +
				'<table><tr><td>one row only</td><td>b</td></tr></table>' +
				'<table><tr><td><p>block</p></td><td>x</td></tr><tr><td>1</td></tr></table>' +
				'<table><tr><th>Item</th><th>Price</th></tr>' +
				'<tr><td>A|B</td><td>1</td></tr><tr><td>C</td></tr></table>',
		),
		'Logo\n\nMenu\n\nBody\n\none row only\n\nb\n\nblock\n\nx\n\n1\n\n' +
			'| Item | Price |\n| --- | --- |\n| A\\|B | 1 |\n| C | |',
	);
	// A data table nested in a layout table.
	assert.equal(
		htmlToMarkdown(
			'<table><tr><td>Statement<table><tr><td>Date</td><td>Amount</td></tr>' +
				'<tr><td>12/02</td><td>46.50</td></tr></table></td></tr></table>',
		),
		'Statement\n\n| Date | Amount |\n| --- | --- |\n| 12/02 | 46.50 |',
	);
});

Deno.test('preformatted text and code become fenced blocks', () => {
	assert.equal(
		htmlToMarkdown(
			'<pre>a ``` b\n  indented</pre><pre><code>x = 1</code></pre>' +
				'<p>inline <code>y</code></p>',
		),
		'````\na ``` b\n  indented\n````\n\n```\nx = 1\n```\n\ninline `y`',
	);
});

Deno.test('text that looks like markdown is escaped', () => {
	assert.equal(
		htmlToMarkdown(
			'<p># not a heading</p><p>1. not a list</p><p>a *b* [c] &lt;d&gt; snake_case _e_ &amp;amp;</p>',
		),
		'\\# not a heading\n\n1\\. not a list\n\n' +
			'a \\*b\\* \\[c\\] \\<d> snake_case \\_e\\_ \\&amp;',
	);
});

Deno.test('no-break space indentation does not make a code block', () => {
	assert.equal(
		htmlToMarkdown(
			'<blockquote><div>&nbsp; &nbsp; &nbsp;Alex</div><div><br></div><div><br></div>' +
				'<div>end</div></blockquote>',
		),
		'> Alex\n>\n> end',
	);
});

Deno.test('lists use one space after the marker', () => {
	assert.equal(
		htmlToMarkdown(
			'<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>' +
				'<ol start="9"><li>nine</li><li>ten<ol><li>x</li></ol></li></ol>',
		),
		'- a\n  - b\n- c\n\n9. nine\n10. ten\n    1. x',
	);
});

Deno.test('plain text shows as written', () => {
	assert.equal(
		plainTextToMarkdown(
			'\r\n# Title\n  > quoted\n\tcode-like\n- item\n2) two\n' +
				'see https://example.com/a_(b)). and (https://x.example/y)\n' +
				'snake_case *bold* &#x27;q&#x27; &amp; &#0; `t`\n\n\n\nend\n',
		),
		'\\# Title  \n' +
			'\u00a0\u00a0\\> quoted  \n' +
			'\u00a0\u00a0\u00a0\u00a0code-like  \n' +
			'\\- item  \n' +
			'2\\) two  \n' +
			'see <https://example.com/a_(b)>). and (<https://x.example/y>)  \n' +
			"snake_case \\*bold\\* 'q' & \\&#0; \\`t\\`  \n" +
			'\n' +
			'end',
	);
});

Deno.test('escapeMarkdown escapes a header value', () => {
	assert.equal(
		escapeMarkdown('"Li, Si" <li@example.com>'),
		'"Li, Si" \\<li@example.com>',
	);
	assert.equal(escapeMarkdown('# [x]'), '\\# \\[x\\]');
});

Deno.test('a colspan total must not move credit into the debit column', () => {
	const md = htmlToMarkdown(
		'<table><tr><th>Name</th><th>Debit</th><th>Credit</th></tr>' +
			'<tr><td colspan="2">Total</td><td>50</td></tr></table>',
	);
	assert.match(md, /Total/);
	assert.match(md, /50/);
	// Either keep the third column or fall back to blocks.
	assert.doesNotMatch(md, /\|\s*Total\s*\|\s*50\s*\|/);
});

Deno.test('a rowspan must not move the next amount into the date column', () => {
	for (const span of [2, 0]) {
		const md = htmlToMarkdown(
			'<table><tr><th>Date</th><th>Amount</th></tr>' +
				`<tr><td rowspan="${span}">12/02</td><td>20</td></tr>` +
				'<tr><td>46.50</td></tr></table>',
		);
		assert.match(md, /46\.50/);
		assert.doesNotMatch(md, /^\| *46\.50 *\|/m);
	}
});

Deno.test('Chinese sentence punctuation ends a bare URL in either body', () => {
	const sentence = '请查看 https://example.com/订单。谢谢！';
	const expected = '请查看 <https://example.com/订单>。谢谢！';
	assert.deepEqual(
		[plainTextToMarkdown(sentence), htmlToMarkdown('<p>' + sentence + '</p>')],
		[expected, expected],
	);
});

Deno.test('a bare URL keeps Chinese paths and paired parentheses', () => {
	assert.equal(
		plainTextToMarkdown(
			'见 https://example.com/文档/(草稿)（备注） 和 https://example.com/a，然后',
		),
		'见 <https://example.com/文档/(草稿)>（备注） 和 <https://example.com/a>，然后',
	);
});

Deno.test('joiners inside emoji sequences survive; padding joiners go', () => {
	assert.equal(
		plainTextToMarkdown('dev 👩\u200d💻 a\u200db'),
		'dev 👩\u200d💻 ab',
	);
	assert.equal(
		htmlToMarkdown('<p>👨\u200d👩\u200d👧 x\u200d</p>'),
		'👨\u200d👩\u200d👧 x',
	);
});
