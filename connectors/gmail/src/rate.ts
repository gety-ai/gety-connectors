// Cost-paced rate limiter for the Gmail per-user quota.
//
// Gmail allows 6,000 quota units per user per minute. Requests are issued at
// a smooth rate R with no burst allowance: a request costing c is issued at
// max(now, t), and t then moves to issue + c * 60 s / R. Because the schedule
// restarts from max(now, t), idle time or a backoff never builds up credit to
// spend in a burst. Within any 60-second window the units issued are at most
// R + (largest single cost) = 4,940 + 60 = 5,000.

import type { Clock } from './clock.ts';

export const UNITS_PER_MINUTE = 4_940;

/** Thrown instead of waiting past the poll's deadline. */
export class DeadlineError extends Error {
	constructor() {
		super('poll budget deadline reached');
		this.name = 'DeadlineError';
	}
}

export class RateLimiter {
	private next = -Infinity;

	constructor(
		private readonly clock: Clock,
		private readonly unitsPerMinute = UNITS_PER_MINUTE,
	) {}

	/** Milliseconds the given units occupy in the schedule. */
	spanMs(units: number): number {
		return units * 60_000 / this.unitsPerMinute;
	}

	/** Earliest time the next request could be issued. */
	nextIssueAt(): number {
		return Math.max(this.clock.now(), this.next);
	}

	/**
	 * Reserves a slot for a request costing `units` and waits for it. The
	 * reservation is made synchronously, so concurrent callers never share a
	 * slot. Throws `DeadlineError` without reserving when the slot is later
	 * than `deadline`. Resolves with the issue time.
	 */
	async acquire(
		units: number,
		signal: AbortSignal,
		deadline = Infinity,
	): Promise<number> {
		signal.throwIfAborted();
		const issue = this.nextIssueAt();
		if (issue > deadline) {
			throw new DeadlineError();
		}
		this.next = issue + this.spanMs(units);
		const wait = issue - this.clock.now();
		if (wait > 0) {
			await this.clock.sleep(wait, signal);
		}
		return issue;
	}
}
