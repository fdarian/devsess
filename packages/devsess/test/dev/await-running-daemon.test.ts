import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit } from 'effect';
import { afterEach, vi } from 'vitest';
import { AwaitRunningError } from '../../src/dev/daemon-await';
import { sendDaemonRequest } from '../../src/dev/daemon-client';
import { awaitRunning, runningSignalPath } from '../../src/dev/running-signal';
import { makeTestDevSessionsLayer } from '../support/dev-sessions-layer';
import {
	type DaemonRequest,
	daemonEnvironment,
	respond,
	serve,
} from '../support/fake-daemon';
import { runTest } from '../support/run-test';
import { makeTempDir } from '../support/temp-dir';

// What a daemon from before `awaitService` replies to it: the schema error from
// failing to decode the request, which lists the methods that daemon accepts.
const OLD_DAEMON_METHODS = [
	'reportService',
	'retractService',
	'startRun',
	'listRuns',
	'getRun',
	'publish',
	'unpublish',
	'info',
	'shutdown',
	'stopRun',
	'stopServices',
	'restartServices',
	'tail',
	'attach',
	'input',
	'resize',
	'detach',
];

const schemaErrorListing = (methods: ReadonlyArray<string>) =>
	`Expected ${methods
		.map(
			(method) =>
				`{ readonly "version": 1, readonly "method": "${method}", ... }`,
		)
		.join(' | ')}`;

describe('awaitRunning under a daemon', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.live(
		'sends awaitService with the absolute provider dir and returns the published value',
		() =>
			runTest(
				Effect.scoped(
					Effect.gen(function* () {
						const root = yield* makeTempDir;
						const socketPath = join(root, 'daemon.sock');
						const requests: Array<DaemonRequest> = [];
						daemonEnvironment(socketPath);
						yield* serve(socketPath, (request, socket) => {
							requests.push(request);
							respond(socket, request, {
								ok: true,
								result: {
									_tag: 'published',
									value: { url: 'http://localhost:4000' },
								},
							});
						});
						const value = yield* awaitRunning<{ url: string }>(
							'./provider',
						).pipe(Effect.provide(makeTestDevSessionsLayer(root)));
						expect(value).toEqual({ url: 'http://localhost:4000' });
						expect(requests).toHaveLength(1);
						expect(requests[0]).toMatchObject({
							version: 1,
							method: 'awaitService',
							params: {
								runId: 'run-123',
								service: 'web',
								instanceId: 'instance',
								dir: join(root, 'provider'),
							},
						});
					}),
				),
			),
	);

	it.live(
		'falls back to the file signal when the daemon reports notConfigured',
		() =>
			runTest(
				Effect.scoped(
					Effect.gen(function* () {
						const root = yield* makeTempDir;
						const socketPath = join(root, 'daemon.sock');
						daemonEnvironment(socketPath);
						yield* serve(socketPath, (request, socket) =>
							respond(socket, request, {
								ok: true,
								result: { _tag: 'notConfigured' },
							}),
						);
						const provider = join(root, 'provider');
						mkdirSync(join(provider, '.data'), { recursive: true });
						writeFileSync(
							runningSignalPath(provider),
							JSON.stringify({ url: 'http://localhost:5000' }),
						);
						const value = yield* awaitRunning<{ url: string }>(
							'./provider',
						).pipe(Effect.provide(makeTestDevSessionsLayer(root)));
						expect(value).toEqual({ url: 'http://localhost:5000' });
					}),
				),
			),
	);

	it.live(
		'falls back to the file signal when the daemon predates awaitService',
		() =>
			runTest(
				Effect.scoped(
					Effect.gen(function* () {
						const root = yield* makeTempDir;
						const socketPath = join(root, 'daemon.sock');
						daemonEnvironment(socketPath);
						yield* serve(socketPath, (request, socket) =>
							respond(socket, request, {
								ok: false,
								error: schemaErrorListing(OLD_DAEMON_METHODS),
							}),
						);
						const provider = join(root, 'provider');
						mkdirSync(join(provider, '.data'), { recursive: true });
						writeFileSync(
							runningSignalPath(provider),
							JSON.stringify({ url: 'http://localhost:6000' }),
						);
						const value = yield* awaitRunning<{ url: string }>(
							'./provider',
						).pipe(Effect.provide(makeTestDevSessionsLayer(root)));
						expect(value).toEqual({ url: 'http://localhost:6000' });
					}),
				),
			),
	);

	it.live(
		'does not fall back when a daemon that knows awaitService rejects the request',
		() =>
			runTest(
				Effect.scoped(
					Effect.gen(function* () {
						const root = yield* makeTempDir;
						const socketPath = join(root, 'daemon.sock');
						daemonEnvironment(socketPath);
						const error = schemaErrorListing([
							...OLD_DAEMON_METHODS,
							'awaitService',
						]);
						yield* serve(socketPath, (request, socket) =>
							respond(socket, request, { ok: false, error }),
						);
						const failure = yield* awaitRunning('./provider').pipe(
							Effect.provide(makeTestDevSessionsLayer(root)),
							Effect.flip,
						);
						expect(failure).toBeInstanceOf(AwaitRunningError);
						expect(failure.message).toBe(error);
					}),
				),
			),
	);

	it.live(
		'fails with the daemon message instead of falling back to the file signal',
		() =>
			runTest(
				Effect.scoped(
					Effect.gen(function* () {
						const root = yield* makeTempDir;
						const socketPath = join(root, 'daemon.sock');
						daemonEnvironment(socketPath);
						yield* serve(socketPath, (request, socket) =>
							respond(socket, request, {
								ok: false,
								error: 'Service api exited before publishing',
							}),
						);
						const provider = join(root, 'provider');
						mkdirSync(join(provider, '.data'), { recursive: true });
						writeFileSync(
							runningSignalPath(provider),
							JSON.stringify({ stale: true }),
						);
						const failure = yield* awaitRunning('./provider').pipe(
							Effect.provide(makeTestDevSessionsLayer(root)),
							Effect.flip,
						);
						expect(failure).toBeInstanceOf(AwaitRunningError);
						expect(failure.message).toBe(
							'Service api exited before publishing',
						);
					}),
				),
			),
	);

	it.live('fails when the daemon closes the connection without answering', () =>
		runTest(
			Effect.scoped(
				Effect.gen(function* () {
					const root = yield* makeTempDir;
					const socketPath = join(root, 'daemon.sock');
					daemonEnvironment(socketPath);
					yield* serve(socketPath, (_request, socket) => socket.destroy());
					const exit = yield* awaitRunning('./provider').pipe(
						Effect.provide(makeTestDevSessionsLayer(root)),
						Effect.exit,
					);
					expect(Exit.isFailure(exit)).toBe(true);
				}),
			),
		),
	);

	it.live('fails when the daemon socket is unreachable', () =>
		runTest(
			Effect.gen(function* () {
				const root = yield* makeTempDir;
				daemonEnvironment(join(root, 'missing.sock'));
				const exit = yield* awaitRunning('./provider').pipe(
					Effect.provide(makeTestDevSessionsLayer(root)),
					Effect.exit,
				);
				expect(Exit.isFailure(exit)).toBe(true);
			}),
		),
	);

	it.live(
		'has no response timeout, unlike the default 5 s request timeout',
		() =>
			runTest(
				Effect.scoped(
					Effect.gen(function* () {
						const root = yield* makeTempDir;
						const socketPath = join(root, 'daemon.sock');
						daemonEnvironment(socketPath);
						yield* serve(socketPath, (request, socket) => {
							setTimeout(
								() =>
									respond(socket, request, {
										ok: true,
										result: { _tag: 'published', value: { slow: true } },
									}),
								5_500,
							);
						});
						const value = yield* awaitRunning('./provider').pipe(
							Effect.provide(makeTestDevSessionsLayer(root)),
						);
						expect(value).toEqual({ slow: true });
					}),
				),
			),
		15_000,
	);
});

describe('sendDaemonRequest timeouts', () => {
	it.live(
		'times out a slow response when given a timeout but not when given none',
		() =>
			runTest(
				Effect.scoped(
					Effect.gen(function* () {
						const root = yield* makeTempDir;
						const socketPath = join(root, 'daemon.sock');
						yield* serve(socketPath, (request, socket) => {
							setTimeout(() => respond(socket, request, { ok: true }), 300);
						});
						const identity = {
							socketPath,
							runId: 'run-123',
							service: 'web',
						};
						const send = (timeout: number | 'none') =>
							sendDaemonRequest(
								identity,
								{
									version: 1,
									requestId: crypto.randomUUID(),
									method: 'awaitService',
									params: {},
								},
								timeout,
							);
						expect(Exit.isFailure(yield* Effect.exit(send(100)))).toBe(true);
						expect(Exit.isSuccess(yield* Effect.exit(send('none')))).toBe(true);
					}),
				),
			),
	);
});
