import assert from 'node:assert/strict';
import { FakeClock } from './clock.ts';
import { DeadlineError, RateLimiter } from './rate.ts';

const signal = new AbortController().signal;

function maxWindowUnits(issues: { at: number; units: number }[]): number {
	let max = 0;
	for (const start of issues) {
		const sum = issues
			.filter((i) => i.at >= start.at && i.at < start.at + 60_000)
			.reduce((total, i) => total + i.units, 0);
		max = Math.max(max, sum);
	}
	return max;
}

Deno.test('no 60-second window exceeds 5,000 units, first minute included', async () => {
	const clock = new FakeClock();
	const limiter = new RateLimiter(clock);
	const issues: { at: number; units: number }[] = [];
	// Concurrent callers, as eight workers would be, mixing call costs.
	await Promise.all(Array.from({ length: 8 }, async (_, worker) => {
		for (let i = 0; i < 60; i += 1) {
			const units = (i + worker) % 10 === 0 ? 5 : 60;
			issues.push({ at: await limiter.acquire(units, signal), units });
		}
	}));
	assert.ok(maxWindowUnits(issues) <= 5_000, String(maxWindowUnits(issues)));
	const firstMinute = issues.filter((i) => i.at < issues[0].at + 60_000);
	assert.ok(firstMinute.reduce((t, i) => t + i.units, 0) <= 5_000);
});

Deno.test('idle time builds no burst credit', async () => {
	const clock = new FakeClock();
	const limiter = new RateLimiter(clock);
	const issues: { at: number; units: number }[] = [];
	for (let i = 0; i < 50; i += 1) {
		issues.push({ at: await limiter.acquire(60, signal), units: 60 });
	}
	clock.time += 10 * 60_000;
	for (let i = 0; i < 120; i += 1) {
		issues.push({ at: await limiter.acquire(60, signal), units: 60 });
	}
	assert.ok(maxWindowUnits(issues) <= 5_000);
});

Deno.test('acquire refuses a slot past the deadline without reserving it', async () => {
	const clock = new FakeClock();
	const limiter = new RateLimiter(clock);
	const deadline = clock.now() + 500;
	await limiter.acquire(60, signal, deadline);
	const next = limiter.nextIssueAt();
	await assert.rejects(limiter.acquire(60, signal, deadline), DeadlineError);
	assert.equal(limiter.nextIssueAt(), next);
});

Deno.test('acquire stops on abort', async () => {
	const clock = new FakeClock();
	const limiter = new RateLimiter(clock);
	const controller = new AbortController();
	controller.abort(new Error('cancelled'));
	await assert.rejects(limiter.acquire(60, controller.signal), /cancelled/);
});
