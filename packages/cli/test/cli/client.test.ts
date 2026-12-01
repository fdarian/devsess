import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect, Exit } from 'effect';
import devsessPackageJson from '../../package.json' with { type: 'json' };
import { callDaemon, DaemonClientError } from '../../src/cli/client';
import { runTest } from '../support/run-test';
import { makeTempDir } from '../support/temp-dir';

const infoRequest = () =>
	({
		version: 1,
		requestId: crypto.randomUUID(),
		method: 'info',
		params: {},
	}) as const;

const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const exit = yield* Effect.exit(effect);
		if (Exit.isSuccess(exit)) throw new Error('Expected the call to fail');
		return Cause.squash(exit.cause);
	});

describe('daemon client connect failures', () => {
	it.live('a missing socket means the daemon is not running', () =>
		runTest(
			Effect.gen(function* () {
				const directory = yield* makeTempDir;
				const error = yield* failureOf(
					callDaemon(join(directory, 'missing.sock'), infoRequest()),
				);
				expect(error).toBeInstanceOf(DaemonClientError);
				expect((error as DaemonClientError).kind).toBe('unreachable');
			}),
		),
	);

	it.live(
		'a socket file left behind by a dead daemon means it is not running',
		() =>
			runTest(
				Effect.gen(function* () {
					const directory = yield* makeTempDir;
					const socketPath = join(directory, 'stale.sock');
					// SIGKILL skips the unlink that a clean close performs, leaving the stale file.
					spawnSync(process.execPath, [
						'-e',
						`require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'))`,
					]);
					expect(existsSync(socketPath)).toBe(true);
					const error = yield* failureOf(callDaemon(socketPath, infoRequest()));
					expect((error as DaemonClientError).kind).toBe('unreachable');
				}),
			),
	);

	it.live.skipIf(process.getuid?.() === 0)(
		'EACCES is reported with its errno instead of as a missing daemon',
		() =>
			runTest(
				Effect.scoped(
					Effect.gen(function* () {
						const directory = yield* makeTempDir;
						const socketPath = join(directory, 'denied.sock');
						const server = createServer();
						yield* Effect.promise(
							() =>
								new Promise<void>((resolve) =>
									server.listen(socketPath, resolve),
								),
						);
						yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
						chmodSync(socketPath, 0o000);
						const error = yield* failureOf(
							callDaemon(socketPath, infoRequest()),
						);
						expect(error).toBeInstanceOf(DaemonClientError);
						const clientError = error as DaemonClientError;
						expect(clientError.kind).toBe('connect-failed');
						expect(clientError.code).toBe('EACCES');
						expect(clientError.message).toBe(
							`Could not connect to daemon at ${socketPath}: EACCES`,
						);
					}),
				),
			),
	);
});

const startRequest = () =>
	({
		version: 1,
		requestId: crypto.randomUUID(),
		method: 'listRuns',
		params: {},
	}) as const;

const REJECTION = 'Missing key at params.presetName';

const serveDaemon = (socketPath: string, daemonVersion: string | undefined) =>
	Effect.gen(function* () {
		const server = createServer((socket) => {
			socket.once('data', (chunk) => {
				const request = JSON.parse(chunk.toString()) as {
					requestId: string;
					method: string;
				};
				const reply =
					request.method === 'info'
						? daemonVersion === undefined
							? { ok: false, error: 'Unknown method info' }
							: { ok: true, result: { packageVersion: daemonVersion } }
						: { ok: false, error: REJECTION };
				socket.end(
					`${JSON.stringify({ version: 1, requestId: request.requestId, ...reply })}\n`,
				);
			});
		});
		yield* Effect.promise(
			() => new Promise<void>((resolve) => server.listen(socketPath, resolve)),
		);
		yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
	});

describe('daemon client stale daemon hint', () => {
	it.live('a rejected request to an older daemon says to restart it', () =>
		runTest(
			Effect.scoped(
				Effect.gen(function* () {
					const directory = yield* makeTempDir;
					const socketPath = join(directory, 'old.sock');
					yield* serveDaemon(socketPath, '0.0.1');
					const error = yield* failureOf(
						callDaemon(socketPath, startRequest()),
					);
					expect(error).toBeInstanceOf(DaemonClientError);
					const clientError = error as DaemonClientError;
					expect(clientError.message).toBe(
						`The running daemon is v0.0.1 but this CLI is v${devsessPackageJson.version}. Run \`devsess daemon restart\`.`,
					);
					expect(clientError.responseError).toBe(clientError.message);
					expect((clientError.cause as DaemonClientError).responseError).toBe(
						REJECTION,
					);
				}),
			),
		),
	);

	it.live('a rejected request keeps its error when the versions match', () =>
		runTest(
			Effect.scoped(
				Effect.gen(function* () {
					const directory = yield* makeTempDir;
					const socketPath = join(directory, 'same.sock');
					yield* serveDaemon(socketPath, devsessPackageJson.version);
					const error = yield* failureOf(
						callDaemon(socketPath, startRequest()),
					);
					expect((error as DaemonClientError).responseError).toBe(REJECTION);
				}),
			),
		),
	);

	it.live('a rejected request keeps its error when info is unavailable', () =>
		runTest(
			Effect.scoped(
				Effect.gen(function* () {
					const directory = yield* makeTempDir;
					const socketPath = join(directory, 'noinfo.sock');
					yield* serveDaemon(socketPath, undefined);
					const error = yield* failureOf(
						callDaemon(socketPath, startRequest()),
					);
					expect((error as DaemonClientError).responseError).toBe(REJECTION);
				}),
			),
		),
	);
});
