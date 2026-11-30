import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit } from 'effect';
import { afterEach, vi } from 'vitest';
import { AwaitRunningError } from '../../src/dev/daemon-await';
import { sendDaemonRequest } from '../../src/dev/daemon-client';
import { awaitRunning, runningSignalPath } from '../../src/dev/running-signal';
import { makeTestDevSessionsLayer } from '../support/dev-sessions-layer';
import { runTest } from '../support/run-test';
import { makeTempDir } from '../support/temp-dir';

type AwaitRequest = {
	readonly version: number;
	readonly requestId: string;
	readonly method: string;
	readonly params: {
		readonly runId: string;
		readonly service: string;
		readonly instanceId?: string;
		readonly dir: string;
	};
};

const serve = (
	socketPath: string,
	onRequest: (request: AwaitRequest, socket: Socket) => void,
) =>
	Effect.acquireRelease(
		Effect.tryPromise({
			try: () =>
				new Promise<Server>((resolve, reject) => {
					const server = createServer((socket) => {
						let input = '';
						socket.on('data', (chunk) => {
							input += chunk.toString();
							const boundary = input.indexOf('\n');
							if (boundary === -1) return;
							onRequest(
								JSON.parse(input.slice(0, boundary)) as AwaitRequest,
								socket,
							);
						});
					});
					server.once('error', reject);
					server.listen(socketPath, () => resolve(server));
				}),
			catch: (cause) => new Error('Could not open test socket', { cause }),
		}),
		(server) => Effect.sync(() => server.close()),
	);

const respond = (socket: Socket, request: AwaitRequest, body: object) =>
	socket.end(
		`${JSON.stringify({ version: 1, requestId: request.requestId, ...body })}\n`,
	);

const daemonEnvironment = (socketPath: string) => {
	vi.stubEnv('DEVSESS_SOCKET', socketPath);
	vi.stubEnv('DEVSESS_RUN_ID', 'run-123');
	vi.stubEnv('DEVSESS_SERVICE', 'web');
	vi.stubEnv('DEVSESS_INSTANCE_ID', 'instance');
};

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
						const requests: Array<AwaitRequest> = [];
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
