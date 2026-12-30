// What one poll may spend: messages fetched, run time, and the access
// token's remaining life. The token is only refreshed before a poll starts,
// so a poll must finish well before it expires.

import type { Clock } from './clock.ts';
import { UNITS } from './gmail.ts';
import type { RateLimiter } from './rate.ts';

export interface BudgetLimits {
	maxMessages: number;
	maxPollMs: number;
	/** Stop this long before the access token expires. */
	tokenMarginMs: number;
}

export const DEFAULT_BUDGET: BudgetLimits = {
	maxMessages: 1_200,
	maxPollMs: 15 * 60_000,
	tokenMarginMs: 5 * 60_000,
};

export class Budget {
	readonly deadline: number;
	private fetched = 0;

	constructor(
		private readonly clock: Clock,
		private readonly limiter: RateLimiter,
		private readonly limits: BudgetLimits,
		tokenExpiresAt: Date,
	) {
		this.deadline = Math.min(
			clock.now() + limits.maxPollMs,
			tokenExpiresAt.getTime() - limits.tokenMarginMs,
		);
	}

	get messagesLeft(): number {
		return Math.max(0, this.limits.maxMessages - this.fetched);
	}

	get messagesFetched(): number {
		return this.fetched;
	}

	consume(messages: number): void {
		this.fetched += messages;
	}

	/**
	 * True when `messages` more full fetches fit in both the message budget
	 * and, at the limiter's pace, the time left.
	 */
	canFetch(messages: number): boolean {
		return messages <= this.messagesLeft &&
			this.limiter.nextIssueAt() +
						this.limiter.spanMs(messages * UNITS.messagesGetFull) <=
				this.deadline;
	}

	/** True when a cheap call (a list page) still fits before the deadline. */
	canList(): boolean {
		return this.limiter.nextIssueAt() + 60_000 <= this.deadline;
	}
}
