import assert from 'node:assert/strict';
import { htmlToText } from './html.ts';

Deno.test('drops scripts, styles and images; keeps link addresses', () => {
	const text = htmlToText(
		'<html><head><title>T</title><style>p{color:red}</style></head><body>' +
			'<script>alert(1)</script><p>Hello <b>world</b> &amp; you&nbsp;all</p>' +
			'<p><a href="https://example.com/x">the link</a> and ' +
			'<a href="https://example.com/y">https://example.com/y</a> and ' +
			'<a href="mailto:a@b.c">mail</a><img src="cid:logo" alt="logo"></p>' +
			'</body></html>',
	);
	assert.equal(
		text,
		'Hello world & you all\n\nthe link [https://example.com/x] and https://example.com/y and mail',
	);
});

Deno.test('lays out lists, breaks, tables and preformatted text', () => {
	const text = htmlToText(
		'<div>Line one<br>Line two</div><ul><li>first</li><li>second</li></ul>' +
			'<table><tr><td>a</td><td>b</td></tr></table><pre>  keep   spaces</pre>',
	);
	assert.equal(
		text,
		'Line one\nLine two\n\n- first\n- second\n\na b\n\n  keep   spaces',
	);
});
