import assert from 'node:assert/strict';
import { jsonResponse } from '@gety-connectors/testing';
import { errorResponse, FakeGmail, textMessage } from './fake_gmail.ts';
import {
	fetchMessages,
	GmailApiError,
	GmailClient,
	type GmailClientOptions,
	GmailShapeError,
} from './gmail.ts';
import { DeadlineError, RateLimiter } from './rate.ts';

class OAuthUnauthorizedError extends Error {
	override name = 'OAuthUnauthorizedError';
}

function client(
	fake: FakeGmail,
	overrides: Partial<GmailClientOptions> = {},
): GmailClient {
	const clock = fake.clock;
	return new GmailClient({
		fetch: fake.access().fetch,
		limiter: new RateLimiter(clock),
		clock,
		signal: new AbortController().signal,
		deadline: clock.now() + 15 * 60_000,
		random: () => 0.5,
		...overrides,
	});
}

Deno.test('requests carry the bearer token and are paced by cost', async () => {
	const fake = new FakeGmail();
	for (let n = 1; n <= 5; n += 1) fake.add(textMessage(n));
	const api = client(fake);
	await api.getProfile();
	await fetchMessages(api, ['m0001', 'm0002', 'm0003', 'm0004', 'm0005'], 8);
	assert.ok(
		fake.requests.every((r) => r.authorization === 'Bearer ya29.test-token'),
	);
	const gets = fake.requests.filter((r) => r.call === 'messages.get');
	// 60 units at 4,940 per minute: about 729 ms apart.
	for (let i = 1; i < gets.length; i += 1) {
		assert.ok(
			gets[i].at - gets[i - 1].at >= 728,
			String(gets[i].at - gets[i - 1].at),
		);
	}
	assert.equal(gets[0].params.get('format'), 'full');
});

Deno.test('rate limit responses are retried after Retry-After', async () => {
	const fake = new FakeGmail();
	fake.add(textMessage(1));
	let calls = 0;
	fake.intercept = () => {
		calls += 1;
		if (calls === 1) {
			return errorResponse(429, 'rateLimitExceeded', { 'retry-after': '7' });
		}
		if (calls === 2) return errorResponse(403, 'userRateLimitExceeded');
		return undefined;
	};
	const notices: string[] = [];
	const api = client(fake, {
		onRetry: (n) => notices.push(`${n.reason}@${n.delayMs}`),
	});
	const start = fake.clock.now();
	const message = await api.getMessage('m0001');
	assert.equal(message?.id, 'm0001');
	assert.equal(calls, 3);
	assert.equal(notices[0], '429 rateLimitExceeded@7000');
	assert.match(notices[1], /^403 userRateLimitExceeded@/);
	assert.ok(fake.clock.now() - start >= 7_000);
});

Deno.test('5xx is retried until the failure allowance runs out', async () => {
	const fake = new FakeGmail();
	fake.intercept = () => errorResponse(503, 'backendError');
	const api = client(fake, { maxFailures: 2 });
	await assert.rejects(api.getProfile(), (error: unknown) => {
		assert.ok(error instanceof GmailApiError);
		assert.equal(
			error.message,
			'gmail api error: 503 backendError (users.getProfile)',
		);
		return true;
	});
	assert.equal(fake.count('getProfile'), 3);
});

Deno.test('network errors are retried', async () => {
	const fake = new FakeGmail();
	let calls = 0;
	fake.intercept = () => {
		calls += 1;
		if (calls === 1) throw new TypeError('connection reset');
		return undefined;
	};
	const profile = await client(fake).getProfile();
	assert.equal(profile.emailAddress, 'me@example.com');
	assert.equal(calls, 2);
});

Deno.test('401 from the SDK propagates unchanged and is not retried', async () => {
	const fake = new FakeGmail();
	const thrown = new OAuthUnauthorizedError('unauthorized');
	let calls = 0;
	const api = client(fake, {
		fetch: () => {
			calls += 1;
			return Promise.reject(thrown);
		},
	});
	await assert.rejects(api.getProfile(), (error) => error === thrown);
	assert.equal(calls, 1);
});

Deno.test('other 4xx fail at once without quoting the body', async () => {
	const fake = new FakeGmail();
	fake.intercept = () => errorResponse(403, 'insufficientPermissions');
	await assert.rejects(client(fake).listLabels(), (error: unknown) => {
		assert.ok(error instanceof GmailApiError);
		assert.equal(
			error.message,
			'gmail api error: 403 insufficientPermissions (users.labels.list)',
		);
		assert.doesNotMatch(error.message, /SENTINEL/);
		return true;
	});
	assert.equal(fake.count('labels.list'), 1);
});

Deno.test('messages.get 404 means gone; history 404 means expired', async () => {
	const fake = new FakeGmail();
	const api = client(fake);
	assert.equal(await api.getMessage('missing'), null);
	fake.expireHistory();
	assert.equal(await api.listHistory('1', null, 100), null);
});

Deno.test('malformed responses are shape errors', async () => {
	const fake = new FakeGmail();
	fake.intercept = (r) => {
		if (r.call === 'getProfile') return jsonResponse({ emailAddress: 'x' });
		if (r.call === 'messages.list') return jsonResponse({ messages: 'nope' });
		if (r.call === 'history.list') {
			return jsonResponse({ historyId: '5', nextPageToken: 'same' });
		}
		return new Response('not json', { status: 200 });
	};
	const api = client(fake);
	await assert.rejects(api.getProfile(), GmailShapeError);
	await assert.rejects(api.listMessages('', null, 10), GmailShapeError);
	await assert.rejects(
		api.listHistory('1', 'same', 10),
		/repeats the current page/,
	);
	await assert.rejects(api.listLabels(), GmailShapeError);
});

Deno.test('a backoff that would pass the deadline stops with DeadlineError', async () => {
	const fake = new FakeGmail();
	fake.intercept = () =>
		errorResponse(429, 'rateLimitExceeded', { 'retry-after': '120' });
	const api = client(fake, { deadline: fake.clock.now() + 60_000 });
	await assert.rejects(api.getProfile(), DeadlineError);
	assert.equal(fake.count('getProfile'), 1);
});

Deno.test('fetchMessages reports an incomplete batch at the deadline', async () => {
	const fake = new FakeGmail();
	for (let n = 1; n <= 10; n += 1) fake.add(textMessage(n));
	const api = client(fake, { deadline: fake.clock.now() + 2_000 });
	const ids = [...fake.messages.keys()];
	const { results, complete } = await fetchMessages(api, ids, 3);
	assert.equal(complete, false);
	assert.ok(results.size >= 1 && results.size < ids.length);
});

Deno.test('history records are parsed into ids and label changes', async () => {
	const fake = new FakeGmail();
	fake.add(textMessage(1));
	fake.relabel('m0001', ['Label_1'], ['UNREAD']);
	fake.remove('m0001');
	const page = await client(fake).listHistory('1000', null, 100);
	assert.deepEqual(page?.records, [
		{
			id: '1001',
			added: ['m0001'],
			deleted: [],
			labelsAdded: [],
			labelsRemoved: [],
		},
		{
			id: '1002',
			added: [],
			deleted: [],
			labelsAdded: [{ id: 'm0001', labelIds: ['Label_1'] }],
			labelsRemoved: [{ id: 'm0001', labelIds: ['UNREAD'] }],
		},
		{
			id: '1003',
			added: [],
			deleted: ['m0001'],
			labelsAdded: [],
			labelsRemoved: [],
		},
	]);
	assert.equal(page?.historyId, '1003');
	assert.equal(page?.nextPageToken, null);
});
