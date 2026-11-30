import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber, Layer, Schema } from 'effect';
import { Daemon, makeDaemon } from '../../src/cli/daemon';
import { Logs } from '../../src/cli/logs';
import { Processes } from '../../src/cli/processes';
import {
	AwaitServiceResult,
	type DaemonRequest,
	DaemonResponse,
} from '../../src/cli/protocol';
import { Registry, type RunRecord } from '../../src/cli/registry';
import { runTest } from '../support/run-test';
import { makeTempDir } from '../support/temp-dir';

const RUN_ID = 'run';
const idle = `${process.execPath} -e 'setTimeout(() => {}, 30000)'`;
/** Takes a second and a half to stop, long enough for a request to arrive while the stop is in flight. */
const slowToStop = `trap 'sleep 1.5; exit 0' TERM; sleep 30 & wait`;
const exitsSoon = `${process.execPath} -e 'setTimeout(() => process.exit(3), 300)'`;

type ServiceConfig = {
	readonly command: string;
	readonly publishes: boolean;
};

const fixture = (
	configured: Readonly<Record<string, ServiceConfig>>,
	started: ReadonlyArray<string>,
) =>
	Effect.gen(function* () {
		const root = yield* makeTempDir;
		const projectRoot = join(root, 'project');
		const dirOf = (name: string) => join(projectRoot, 'services', name);
		for (const name of [...Object.keys(configured), 'unrelated'])
			mkdirSync(dirOf(name), { recursive: true });
		const socketPath = join(root, 'daemon.sock');
		const services = Object.fromEntries(
			Object.keys(configured).map((name) => {
				const service = configured[name];
				if (service === undefined)
					throw new Error(`Service ${name} is not configured`);
				return [
					name,
					{
						command: service.command,
						cwd: `services/${name}`,
						...(service.publishes ? { ready: 'publish' as const } : {}),
					},
				];
			}),
		);
		const startRun = (): DaemonRequest => ({
			version: 1,
			requestId: 'start',
			method: 'startRun',
			params: {
				runId: RUN_ID,
				projectName: 'project',
				canonicalCwd: projectRoot,
				invocationCwd: projectRoot,
				configSnapshot: {
					projectName: 'project',
					projectRoot,
					project: {
						matcher: { type: 'path', path: projectRoot },
						services,
						presets: {},
					},
				},
				environment: {},
				services: started.map((name) => {
					const service = configured[name];
					if (service === undefined)
						throw new Error(`Started service ${name} is not configured`);
					return { name, command: service.command, cwd: dirOf(name) };
				}),
			},
		});
		const dependencies = Layer.mergeAll(
			Registry.layer({
				dataDirectory: root,
				logsDirectory: join(root, 'logs'),
			}),
			Logs.layer({ dataDirectory: root, maxBytes: 1024 * 1024 }),
			Processes.layer,
		);
		const layer = Layer.effect(Daemon, makeDaemon({ socketPath })).pipe(
			Layer.provideMerge(dependencies),
		);
		return { socketPath, dirOf, startRun, layer };
	});

const awaitRequest = (
	service: string,
	dir: string,
	requestId = 'await',
): DaemonRequest => ({
	version: 1,
	requestId,
	method: 'awaitService',
	params: { runId: RUN_ID, service, dir },
});

const publishRequest = (service: string, url: string): DaemonRequest => ({
	version: 1,
	requestId: `publish-${service}`,
	method: 'publish',
	params: { runId: RUN_ID, service, value: { url } },
});

/** Writes the request on a fresh connection, as the library will; the response is whichever single frame the daemon sends back. */
const openRequest = (socketPath: string, request: DaemonRequest) =>
	Effect.gen(function* () {
		const socket = yield* Effect.acquireRelease(
			Effect.sync(() => createConnection(socketPath)),
			(connection) => Effect.sync(() => connection.destroy()),
		);
		const response = yield* Deferred.make<DaemonResponse>();
		let received = '';
		socket.on('error', () => undefined);
		socket.on('data', (chunk) => {
			received += chunk.toString();
			const newline = received.indexOf('\n');
			if (newline === -1) return;
			Deferred.doneUnsafe(
				response,
				Schema.decodeUnknownEffect(Schema.fromJsonString(DaemonResponse))(
					received.slice(0, newline),
				).pipe(Effect.orDie),
			);
		});
		yield* Effect.promise(
			() => new Promise<void>((resolve) => socket.once('connect', resolve)),
		);
		socket.write(`${JSON.stringify(request)}\n`);
		return { socket, response: Deferred.await(response) };
	});

const decodeResult = (response: DaemonResponse) =>
	Schema.decodeUnknownEffect(AwaitServiceResult)(response.result);

const waitForRun = (
	daemon: Daemon['Service'],
	predicate: (run: RunRecord) => boolean,
) =>
	Effect.gen(function* () {
		while (true) {
			const run = (yield* daemon.request({
				version: 1,
				requestId: 'get',
				method: 'getRun',
				params: { runId: RUN_ID },
			})) as RunRecord;
			if (predicate(run)) return run;
			yield* Effect.sleep('20 millis');
		}
	}).pipe(Effect.timeout('10 seconds'));

const isRunning = (name: string) => (run: RunRecord) =>
	run.services.some(
		(service) => service.name === name && service.state === 'running',
	);

describe('awaitService', () => {
	it.live('answers notConfigured for a directory no service uses', () =>
		runTest(
			Effect.gen(function* () {
				const test = yield* fixture(
					{ consumer: { command: idle, publishes: false } },
					['consumer'],
				);
				yield* Effect.gen(function* () {
					const daemon = yield* Daemon;
					yield* daemon.request(test.startRun());
					const request = yield* openRequest(
						test.socketPath,
						awaitRequest('consumer', test.dirOf('unrelated')),
					);
					const response = yield* request.response;
					expect(response.ok).toBe(true);
					expect(yield* decodeResult(response)).toEqual({
						_tag: 'notConfigured',
					});
					yield* daemon.request({
						version: 1,
						requestId: 'stop',
						method: 'stopRun',
						params: { runId: RUN_ID, force: true },
					});
				}).pipe(Effect.provide(test.layer));
			}),
		),
	);

	it.live('returns the value of a provider that already published', () =>
		runTest(
			Effect.gen(function* () {
				const test = yield* fixture(
					{
						consumer: { command: idle, publishes: false },
						provider: { command: idle, publishes: true },
					},
					['consumer', 'provider'],
				);
				yield* Effect.gen(function* () {
					const daemon = yield* Daemon;
					yield* daemon.request(test.startRun());
					yield* daemon.request(publishRequest('provider', 'http://x'));
					const request = yield* openRequest(
						test.socketPath,
						awaitRequest('consumer', test.dirOf('provider')),
					);
					expect(yield* decodeResult(yield* request.response)).toEqual({
						_tag: 'published',
						value: { url: 'http://x' },
					});
					yield* daemon.request({
						version: 1,
						requestId: 'stop',
						method: 'stopRun',
						params: { runId: RUN_ID, force: true },
					});
				}).pipe(Effect.provide(test.layer));
			}),
		),
	);

	it.live(
		'starts a configured provider on demand and holds the response until it publishes',
		() =>
			runTest(
				Effect.gen(function* () {
					const test = yield* fixture(
						{
							consumer: { command: idle, publishes: false },
							provider: { command: idle, publishes: true },
						},
						['consumer'],
					);
					yield* Effect.gen(function* () {
						const daemon = yield* Daemon;
						yield* daemon.request(test.startRun());
						const request = yield* openRequest(
							test.socketPath,
							awaitRequest('consumer', test.dirOf('provider')),
						);
						const run = yield* waitForRun(daemon, isRunning('provider'));
						expect(
							run.services.find((service) => service.name === 'provider')
								?.startedBy,
						).toBe('consumer');
						expect(
							run.services.find((service) => service.name === 'consumer')
								?.startedBy,
						).toBeUndefined();
						yield* daemon.request(publishRequest('provider', 'http://y'));
						expect(yield* decodeResult(yield* request.response)).toEqual({
							_tag: 'published',
							value: { url: 'http://y' },
						});
						yield* daemon.request({
							version: 1,
							requestId: 'stop',
							method: 'stopRun',
							params: { runId: RUN_ID, force: true },
						});
					}).pipe(Effect.provide(test.layer));
				}),
			),
	);

	it.live('fails at once when the configured service does not publish', () =>
		runTest(
			Effect.gen(function* () {
				const test = yield* fixture(
					{
						consumer: { command: idle, publishes: false },
						plain: { command: idle, publishes: false },
					},
					['consumer'],
				);
				yield* Effect.gen(function* () {
					const daemon = yield* Daemon;
					yield* daemon.request(test.startRun());
					const request = yield* openRequest(
						test.socketPath,
						awaitRequest('consumer', test.dirOf('plain')),
					);
					const response = yield* request.response;
					expect(response.ok).toBe(false);
					expect(response.error).toContain('plain');
					expect(response.error).toContain('ready: "publish"');
					const run = yield* waitForRun(daemon, isRunning('consumer'));
					expect(run.services.map((service) => service.name)).toEqual([
						'consumer',
					]);
					yield* daemon.request({
						version: 1,
						requestId: 'stop',
						method: 'stopRun',
						params: { runId: RUN_ID, force: true },
					});
				}).pipe(Effect.provide(test.layer));
			}),
		),
	);

	it.live('fails when the provider exits before publishing', () =>
		runTest(
			Effect.gen(function* () {
				const test = yield* fixture(
					{
						consumer: { command: idle, publishes: false },
						provider: { command: exitsSoon, publishes: true },
					},
					['consumer'],
				);
				yield* Effect.gen(function* () {
					const daemon = yield* Daemon;
					yield* daemon.request(test.startRun());
					const request = yield* openRequest(
						test.socketPath,
						awaitRequest('consumer', test.dirOf('provider')),
					);
					const response = yield* request.response.pipe(
						Effect.timeout('10 seconds'),
					);
					expect(response.ok).toBe(false);
					expect(response.error).toBe(
						'Service provider exited before publishing',
					);
					yield* daemon.request({
						version: 1,
						requestId: 'stop',
						method: 'stopRun',
						params: { runId: RUN_ID, force: true },
					});
				}).pipe(Effect.provide(test.layer));
			}),
		),
	);

	it.live('fails every wait in a dependency cycle', () =>
		runTest(
			Effect.gen(function* () {
				const test = yield* fixture(
					{
						a: { command: idle, publishes: true },
						b: { command: idle, publishes: true },
					},
					['a', 'b'],
				);
				yield* Effect.gen(function* () {
					const daemon = yield* Daemon;
					yield* daemon.request(test.startRun());
					const aWaitsB = yield* openRequest(
						test.socketPath,
						awaitRequest('a', test.dirOf('b'), 'a-b'),
					);
					yield* waitForRun(daemon, isRunning('a'));
					yield* Effect.sleep('100 millis');
					const bWaitsA = yield* openRequest(
						test.socketPath,
						awaitRequest('b', test.dirOf('a'), 'b-a'),
					);
					const second = yield* bWaitsA.response.pipe(
						Effect.timeout('10 seconds'),
					);
					const first = yield* aWaitsB.response.pipe(
						Effect.timeout('10 seconds'),
					);
					expect(second.ok).toBe(false);
					expect(second.error).toBe('dependency cycle: b -> a -> b');
					expect(first.ok).toBe(false);
					expect(first.error).toBe('dependency cycle: b -> a -> b');
					yield* daemon.request({
						version: 1,
						requestId: 'stop',
						method: 'stopRun',
						params: { runId: RUN_ID, force: true },
					});
				}).pipe(Effect.provide(test.layer));
			}),
		),
	);

	it.live('forgets a wait whose client disconnected', () =>
		runTest(
			Effect.gen(function* () {
				const test = yield* fixture(
					{
						a: { command: idle, publishes: true },
						b: { command: idle, publishes: true },
					},
					['a', 'b'],
				);
				yield* Effect.gen(function* () {
					const daemon = yield* Daemon;
					yield* daemon.request(test.startRun());
					const aWaitsB = yield* openRequest(
						test.socketPath,
						awaitRequest('a', test.dirOf('b'), 'a-b'),
					);
					yield* waitForRun(daemon, isRunning('a'));
					yield* Effect.sleep('100 millis');
					aWaitsB.socket.destroy();
					yield* Effect.sleep('100 millis');
					const bWaitsA = yield* openRequest(
						test.socketPath,
						awaitRequest('b', test.dirOf('a'), 'b-a'),
					);
					yield* Effect.sleep('100 millis');
					yield* daemon.request(publishRequest('a', 'http://a'));
					const response = yield* bWaitsA.response.pipe(
						Effect.timeout('10 seconds'),
					);
					expect(response.ok).toBe(true);
					expect(yield* decodeResult(response)).toEqual({
						_tag: 'published',
						value: { url: 'http://a' },
					});
					yield* daemon.request({
						version: 1,
						requestId: 'stop',
						method: 'stopRun',
						params: { runId: RUN_ID, force: true },
					});
				}).pipe(Effect.provide(test.layer));
			}),
		),
	);

	it.live('rejects a caller that is not a live service of the run', () =>
		runTest(
			Effect.gen(function* () {
				const test = yield* fixture(
					{ consumer: { command: idle, publishes: false } },
					['consumer'],
				);
				yield* Effect.gen(function* () {
					const daemon = yield* Daemon;
					yield* daemon.request(test.startRun());
					const ghost = yield* openRequest(
						test.socketPath,
						awaitRequest('ghost', test.dirOf('consumer')),
					);
					const response = yield* ghost.response;
					expect(response.ok).toBe(false);
					expect(response.error).toContain('ghost');
					expect(response.error).toContain('not live');
					yield* daemon.request({
						version: 1,
						requestId: 'stop',
						method: 'stopRun',
						params: { runId: RUN_ID, force: true },
					});
				}).pipe(Effect.provide(test.layer));
			}),
		),
	);

	it.live(
		'serves a real library consumer the value its on-demand provider publishes',
		() =>
			runTest(
				Effect.gen(function* () {
					const script = (name: string) =>
						fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
					const test = yield* fixture(
						{
							consumer: {
								command: `${process.execPath} ${script('library-consumer.mjs')}`,
								publishes: false,
							},
							provider: {
								command: `${process.execPath} ${script('library-provider.mjs')}`,
								publishes: true,
							},
						},
						['consumer'],
					);
					yield* Effect.gen(function* () {
						const daemon = yield* Daemon;
						yield* daemon.request(test.startRun());
						const resultFile = join(
							test.dirOf('consumer'),
							'consumer-result.json',
						);
						yield* Effect.gen(function* () {
							while (!existsSync(resultFile)) yield* Effect.sleep('50 millis');
						}).pipe(Effect.timeout('20 seconds'));
						expect(JSON.parse(readFileSync(resultFile, 'utf8'))).toEqual({
							value: { url: 'http://provider.test:4000' },
						});
						const run = yield* waitForRun(daemon, isRunning('provider'));
						expect(
							run.services.find((service) => service.name === 'provider')
								?.startedBy,
						).toBe('consumer');
						yield* daemon.request({
							version: 1,
							requestId: 'stop',
							method: 'stopRun',
							params: { runId: RUN_ID, force: true },
						});
					}).pipe(Effect.provide(test.layer));
				}),
			),
		40_000,
	);

	it.live(
		'keeps a provider started while another service is being stopped',
		() =>
			runTest(
				Effect.gen(function* () {
					const test = yield* fixture(
						{
							consumer: { command: idle, publishes: false },
							slow: { command: slowToStop, publishes: false },
							provider: { command: idle, publishes: true },
						},
						['consumer', 'slow'],
					);
					yield* Effect.gen(function* () {
						const daemon = yield* Daemon;
						yield* daemon.request(test.startRun());
						yield* waitForRun(daemon, isRunning('slow'));
						const stopping = yield* daemon
							.request({
								version: 1,
								requestId: 'stop-slow',
								method: 'stopServices',
								params: { runId: RUN_ID, serviceNames: ['slow'] },
							})
							.pipe(Effect.forkScoped({ startImmediately: true }));
						yield* Effect.sleep('300 millis');
						const request = yield* openRequest(
							test.socketPath,
							awaitRequest('consumer', test.dirOf('provider')),
						);
						yield* Fiber.join(stopping);
						yield* waitForRun(daemon, isRunning('provider'));
						yield* daemon.request(publishRequest('provider', 'http://z'));
						expect(yield* decodeResult(yield* request.response)).toEqual({
							_tag: 'published',
							value: { url: 'http://z' },
						});
						yield* daemon.request({
							version: 1,
							requestId: 'stop',
							method: 'stopRun',
							params: { runId: RUN_ID, force: true },
						});
					}).pipe(Effect.provide(test.layer));
				}),
			),
		40_000,
	);

	it.live(
		'accepts the publish of a provider that publishes the moment it starts',
		() =>
			runTest(
				Effect.gen(function* () {
					const script = fileURLToPath(
						new URL('../fixtures/early-publish.cjs', import.meta.url),
					);
					const test = yield* fixture(
						{
							consumer: { command: idle, publishes: false },
							provider: {
								command: `${process.execPath} ${script} publish-response.json`,
								publishes: true,
							},
						},
						['consumer'],
					);
					yield* Effect.gen(function* () {
						const daemon = yield* Daemon;
						yield* daemon.request(test.startRun());
						const request = yield* openRequest(
							test.socketPath,
							awaitRequest('consumer', test.dirOf('provider')),
						);
						expect(
							yield* decodeResult(
								yield* request.response.pipe(Effect.timeout('10 seconds')),
							),
						).toEqual({
							_tag: 'published',
							value: { url: 'http://early.test:4000' },
						});
						const responseFile = join(
							test.dirOf('provider'),
							'publish-response.json',
						);
						yield* Effect.gen(function* () {
							while (!existsSync(responseFile))
								yield* Effect.sleep('20 millis');
						}).pipe(Effect.timeout('5 seconds'));
						expect(JSON.parse(readFileSync(responseFile, 'utf8')).ok).toBe(
							true,
						);
						yield* daemon.request({
							version: 1,
							requestId: 'stop',
							method: 'stopRun',
							params: { runId: RUN_ID, force: true },
						});
					}).pipe(Effect.provide(test.layer));
				}),
			),
		40_000,
	);

	it.live(
		'never serves the value of a provider whose process has exited',
		() =>
			runTest(
				Effect.gen(function* () {
					const test = yield* fixture(
						{
							consumer: { command: idle, publishes: false },
							provider: { command: idle, publishes: true },
						},
						['consumer', 'provider'],
					);
					yield* Effect.gen(function* () {
						const daemon = yield* Daemon;
						yield* daemon.request(test.startRun());
						yield* daemon.request(publishRequest('provider', 'http://old'));
						const run = yield* waitForRun(daemon, isRunning('provider'));
						const pid = run.services.find(
							(service) => service.name === 'provider',
						)?.process?.pid;
						if (pid === undefined)
							return yield* Effect.die('Missing provider pid');
						process.kill(pid, 'SIGKILL');
						const request = yield* openRequest(
							test.socketPath,
							awaitRequest('consumer', test.dirOf('provider')),
						);
						// Whether the daemon had already noticed the exit decides between a respawn and an error; only the stale value is wrong.
						const publishWhenRespawned = Effect.gen(function* () {
							while (true) {
								yield* Effect.sleep('100 millis');
								yield* daemon
									.request(publishRequest('provider', 'http://new'))
									.pipe(Effect.ignore);
							}
						});
						const response = yield* Effect.race(
							request.response,
							publishWhenRespawned,
						).pipe(Effect.timeout('15 seconds'));
						if (response.ok)
							expect(yield* decodeResult(response)).toEqual({
								_tag: 'published',
								value: { url: 'http://new' },
							});
						yield* daemon.request({
							version: 1,
							requestId: 'stop',
							method: 'stopRun',
							params: { runId: RUN_ID, force: true },
						});
					}).pipe(Effect.provide(test.layer));
				}),
			),
		40_000,
	);
});
