// Time source for rate limiting and the poll budget; replaced in tests so
// minutes of pacing run instantly.

import { sleep } from '@gety-connectors/utils/abort';

export interface Clock {
	/** Milliseconds since the epoch. */
	now(): number;
	/** Resolves after `ms`; rejects with `signal.reason` on abort. */
	sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
	now: () => Date.now(),
	sleep,
};

/**
 * Virtual time for tests: a sleep never waits for real. Pending sleeps wake
 * one at a time in wake-time order, each after the event loop has run
 * everything else that was ready, and the clock jumps to the wake time.
 */
export class FakeClock implements Clock {
	private sleepers: {
		wake: number;
		resolve: () => void;
	}[] = [];

	constructor(public time = Date.UTC(2026, 11, 30, 0, 0, 0)) {}

	now(): number {
		return this.time;
	}

	sleep(ms: number, signal: AbortSignal): Promise<void> {
		if (signal.aborted) {
			return Promise.reject(signal.reason);
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const sleeper = { wake: this.time + Math.max(0, ms), resolve };
		this.sleepers.push(sleeper);
		signal.addEventListener('abort', () => {
			this.sleepers = this.sleepers.filter((s) => s !== sleeper);
			reject(signal.reason);
		}, { once: true });
		setTimeout(() => this.wakeNext(), 0);
		return promise;
	}

	private wakeNext(): void {
		if (this.sleepers.length === 0) {
			return;
		}
		this.sleepers.sort((a, b) => a.wake - b.wake);
		const next = this.sleepers.shift()!;
		this.time = Math.max(this.time, next.wake);
		next.resolve();
	}
}
