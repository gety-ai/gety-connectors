import assert from 'node:assert/strict';
import { inScope, labelChangeMatters, listQuery } from './filter.ts';

const skip = { skipPromotionsSocial: true };
const keep = { skipPromotionsSocial: false };

Deno.test('inScope excludes spam, trash, drafts and chats', () => {
	assert.equal(inScope(['INBOX', 'CATEGORY_PERSONAL'], skip), true);
	assert.equal(inScope([], skip), true, 'archived mail is in scope');
	for (const label of ['SPAM', 'TRASH', 'DRAFT', 'CHAT']) {
		assert.equal(inScope(['INBOX', label], keep), false, label);
	}
});

Deno.test('inScope skips promotions and social only when asked', () => {
	for (const label of ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL']) {
		assert.equal(inScope(['INBOX', label], skip), false, label);
		assert.equal(inScope(['INBOX', label], keep), true, label);
	}
	assert.equal(inScope(['CATEGORY_UPDATES'], skip), true);
});

Deno.test('labelChangeMatters only for scope and user labels', () => {
	const user = new Set(['Label_1']);
	assert.equal(labelChangeMatters(['TRASH'], keep, user), true);
	assert.equal(labelChangeMatters(['SPAM'], keep, user), true);
	assert.equal(labelChangeMatters(['Label_1'], keep, user), true);
	assert.equal(labelChangeMatters(['CATEGORY_SOCIAL'], skip, user), true);
	assert.equal(labelChangeMatters(['CATEGORY_SOCIAL'], keep, user), false);
	for (const label of ['UNREAD', 'STARRED', 'INBOX', 'IMPORTANT']) {
		assert.equal(labelChangeMatters([label], skip, user), false, label);
	}
});

Deno.test('listQuery adds category and interval terms', () => {
	assert.equal(listQuery(keep), '-in:drafts -in:chats');
	assert.equal(
		listQuery(skip, { after: 100, before: 200 }),
		'-in:drafts -in:chats -category:promotions -category:social after:100 before:200',
	);
	assert.equal(
		listQuery(keep, { after: 5, before: null }),
		'-in:drafts -in:chats after:5',
	);
});
