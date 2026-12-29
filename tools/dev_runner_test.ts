import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveOAuthToken } from './dev-runner.ts';

const devRunner = fileURLToPath(new URL('./dev-runner.ts', import.meta.url));

Deno.test('a committed poll is persisted before the next poll starts', async () => {
	const dir = await Deno.makeTempDir({ prefix: 'dev-runner-test-' });
	try {
		await Deno.mkdir(join(dir, 'dist'));
		await Deno.writeTextFile(
			join(dir, 'manifest.json'),
			JSON.stringify({
				id: 'fixture',
				name: 'Fixture',
				version: '0.0.1',
				entry: 'dist/main.js',
				permissions: {},
			}),
		);
		await Deno.writeTextFile(
			join(dir, 'dist/main.js'),
			`import { Connector } from '@gety-ai/connector-sdk';
export default class Fixture extends Connector {
	async *poll() {
		yield { updates: [], state: { cursor: (this.lastState?.cursor ?? 0) + 1 } };
	}
}
`,
		);
		const statePath = join(dir, 'state.json');
		await Deno.writeTextFile(statePath, '{"cursor":0}\n');

		const child = new Deno.Command(Deno.execPath(), {
			args: [
				'run',
				'-A',
				devRunner,
				'--deno',
				Deno.execPath(),
				'--polls',
				'2',
				'--interval',
				'60',
				'--state',
				statePath,
				'--out-dir',
				join(dir, 'runs'),
			],
			cwd: dir,
			stdin: 'null',
			stdout: 'null',
			stderr: 'piped',
		}).spawn();

		// Interrupt the run in the interval between the two polls.
		let stderr = '';
		const decoder = new TextDecoder();
		for await (const chunk of child.stderr) {
			stderr += decoder.decode(chunk, { stream: true });
			if (stderr.includes('poll 1: success, 1 batches')) {
				child.kill('SIGINT');
				break;
			}
		}
		await child.status;

		assert.match(stderr, /poll 1: success, 1 batches.*state committed/);
		assert.deepEqual(JSON.parse(await Deno.readTextFile(statePath)), {
			cursor: 1,
		});
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('resolveOAuthToken requires a token exactly when oauth is declared', () => {
	const env = (name: string) => (name === 'TOKEN' ? 'ya29.t' : undefined);
	assert.equal(resolveOAuthToken({}, {}, env), null);
	assert.equal(
		resolveOAuthToken({ oauth: {} }, { oauthTokenEnv: 'TOKEN' }, env),
		'ya29.t',
	);
	assert.throws(
		() => resolveOAuthToken({ oauth: {} }, {}, env),
		/declares `oauth`/,
	);
	assert.throws(
		() => resolveOAuthToken({}, { oauthTokenEnv: 'TOKEN' }, env),
		/does not declare `oauth`/,
	);
	assert.throws(
		() => resolveOAuthToken({ oauth: {} }, { oauthTokenEnv: 'MISSING' }, env),
		/MISSING is not set/,
	);
});

Deno.test('an oauth connector gets this.oauth; a rejected token is reported', async () => {
	const dir = await Deno.makeTempDir({ prefix: 'dev-runner-test-' });
	try {
		await Deno.mkdir(join(dir, 'dist'));
		await Deno.writeTextFile(
			join(dir, 'manifest.json'),
			JSON.stringify({
				id: 'fixture',
				name: 'Fixture',
				version: '0.0.1',
				entry: 'dist/main.js',
				permissions: {},
				oauth: {},
			}),
		);
		await Deno.writeTextFile(
			join(dir, 'dist/main.js'),
			`import { Connector, OAuthUnauthorizedError } from '@gety-ai/connector-sdk';
export default class Fixture extends Connector {
	async *poll() {
		const oauth = this.oauth;
		console.log('token is ' + oauth.accessToken);
		const seconds = Math.round((oauth.expiresAt - Date.now()) / 1000);
		yield { updates: [], state: { length: oauth.accessToken.length, seconds } };
		if (this.lastState) throw new OAuthUnauthorizedError();
	}
}
`,
		);
		const statePath = join(dir, 'state.json');
		const run = async () => {
			const output = await new Deno.Command(Deno.execPath(), {
				args: [
					'run',
					'-A',
					devRunner,
					'--deno',
					Deno.execPath(),
					'--state',
					statePath,
					'--out-dir',
					join(dir, 'runs'),
					'--oauth-token-env',
					'FIXTURE_TOKEN',
					'--oauth-expires-in',
					'600',
				],
				cwd: dir,
				env: { FIXTURE_TOKEN: 'ya29.secret-fixture-token' },
				stdin: 'null',
				stdout: 'null',
				stderr: 'piped',
			}).output();
			return new TextDecoder().decode(output.stderr);
		};

		const first = await run();
		assert.match(first, /state committed/);
		assert.doesNotMatch(first, /secret-fixture-token/);
		const state = JSON.parse(await Deno.readTextFile(statePath));
		assert.equal(state.length, 'ya29.secret-fixture-token'.length);
		assert.ok(
			state.seconds > 590 && state.seconds <= 600,
			String(state.seconds),
		);

		const second = await run();
		assert.match(second, /oauth_unauthorized: the service rejected/);
		assert.match(second, /state not committed/);
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('a state the next poll could not replay fails the poll', async () => {
	const dir = await Deno.makeTempDir({ prefix: 'dev-runner-test-' });
	try {
		await Deno.mkdir(join(dir, 'dist'));
		// Fits next to an 8-byte token, not next to the largest one.
		await Deno.writeTextFile(
			join(dir, 'dist/main.js'),
			`import { Connector } from '@gety-ai/connector-sdk';
export default class Fixture extends Connector {
	async *poll() {
		yield { updates: [], state: 'x'.repeat(16 * 1024 * 1024 - 4096) };
	}
}
`,
		);
		const run = async (oauth: boolean) => {
			await Deno.writeTextFile(
				join(dir, 'manifest.json'),
				JSON.stringify({
					id: 'fixture',
					version: '0.0.1',
					entry: 'dist/main.js',
					permissions: {},
					...(oauth ? { oauth: {} } : {}),
				}),
			);
			const output = await new Deno.Command(Deno.execPath(), {
				args: [
					'run',
					'-A',
					devRunner,
					'--deno',
					Deno.execPath(),
					'--reset-state',
					'--state',
					join(dir, 'state.json'),
					'--out-dir',
					join(dir, 'runs'),
					...(oauth ? ['--oauth-token-env', 'FIXTURE_TOKEN'] : []),
				],
				cwd: dir,
				env: { FIXTURE_TOKEN: 'ya29.tok' },
				stdin: 'null',
				stdout: 'null',
				stderr: 'piped',
			}).output();
			return new TextDecoder().decode(output.stderr);
		};
		const plain = await run(false);
		assert.match(plain, /state committed/);
		const withOAuth = await run(true);
		assert.match(withOAuth, /StartFrame exceeded max size/);
		assert.match(withOAuth, /state not committed/);
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});
