import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber } from 'effect';
import { FileSystem } from 'effect/FileSystem';
import { TestClock } from 'effect/testing';
import { vi } from 'vitest';
import {
	decodeRunListResponse,
	decodeRunResponse,
} from '../../src/cli/commands/daemon';
import { formatStatus } from '../../src/cli/commands/status';
import {
	makeMemorySampler,
	measureSeparateProcesses,
	ProcessError,
	parseProcessTree,
	separateProcessLeader,
	serviceMemoryBytes,
} from '../../src/cli/processes';
import type { ServiceResponse } from '../../src/cli/protocol';
import { Registry, type RunRecord } from '../../src/cli/registry';
import { makeRequestDispatcher } from '../../src/cli/request-dispatch';
import type { LiveService } from '../../src/cli/service-state';
import { MEMORY_SAMPLE_MAX_WAIT_MS } from '../../src/cli/termination';
import { runTest } from '../support/run-test';
import { makeTempDir } from '../support/temp-dir';

const tree = parseProcessTree(
	[
		'100 1 100 S Tue Sep 22 00:00:00 2026 1024',
		'101 100 100 S Tue Sep 22 00:00:00 2026 2048',
		'102 101 102 S Tue Sep 22 00:00:00 2026 4096',
		'103 102 103 S Tue Sep 22 00:00:00 2026 8192',
		'200 1 200 S Tue Sep 22 00:00:00 2026 9999',
	].join('\n'),
);
const identity = { pid: 100, processGroupId: 100, startedAt: 'birth' };
const run: RunRecord = {
	runId: 'run',
	projectName: 'project',
	canonicalCwd: '/workspace',
	invocationCwd: '/workspace',
	configSnapshot: {},
	startedAt: '2026-09-22T00:00:00.000Z',
	state: 'running',
	daemon: identity,
	services: [
		{
			name: 'web',
			command: 'sleep 30',
			cwd: '/workspace',
			state: 'running',
			process: identity,
		},
		{
			name: 'done',
			command: 'exit 0',
			cwd: '/workspace',
			state: 'exited',
			process: identity,
		},
	],
};

const lstart = (second: number) =>
	`Tue Sep 22 00:00:${String(second).padStart(2, '0')} 2026`;
const processLine = (
	pid: number,
	parentPid: number,
	group: number,
	kilobytes: number,
	second = 0,
) => `${pid} ${parentPid} ${group} S ${lstart(second)} ${kilobytes}`;
const KB = 1024;

describe('separate-process children', () => {
	// web 100 (group 100) spawned host 300 in its own group, which has a worker 301.
	const hosted = parseProcessTree(
		[
			processLine(100, 1, 100, 1024),
			processLine(101, 100, 100, 2048),
			processLine(300, 100, 300, 4096),
			processLine(301, 300, 301, 8192),
			processLine(400, 1, 400, 16384),
		].join('\n'),
	);
	const measure = (processes: typeof hosted, pids: ReadonlyArray<number>) =>
		measureSeparateProcesses(
			processes,
			pids.flatMap((pid) => {
				const leader = separateProcessLeader(processes, pid);
				return leader === undefined ? [] : [leader];
			}),
		);

	it('counts a child once for itself and not for its parent', () => {
		expect(serviceMemoryBytes(hosted, identity)).toBe(15360 * KB);
		const measured = measure(hosted, [300]);
		expect(measured.get(300)?.memoryBytes).toBe(12288 * KB);
		expect(serviceMemoryBytes(hosted, identity, measured.get(300)?.pids)).toBe(
			3072 * KB,
		);
	});

	it('only accepts a process group leader as a separate process', () => {
		expect(separateProcessLeader(hosted, 300)?.pid).toBe(300);
		expect(separateProcessLeader(hosted, 101)).toBeUndefined();
		expect(separateProcessLeader(hosted, 301)?.pid).toBe(301);
		expect(separateProcessLeader(hosted, 999)).toBeUndefined();
		const reused = parseProcessTree(
			[processLine(100, 1, 100, 1024), processLine(300, 100, 100, 4096)].join(
				'\n',
			),
		);
		expect(separateProcessLeader(reused, 300)).toBeUndefined();
	});

	it('leaves an unmeasurable child inside its parent', () => {
		const unmeasured = hosted.map((process) =>
			process.pid === 301 ? { ...process, memoryBytes: undefined } : process,
		);
		expect(measure(unmeasured, [300]).size).toBe(0);
		expect(serviceMemoryBytes(unmeasured, identity)).toBeUndefined();
	});

	it('makes nested children disjoint so their sums add up to the whole', () => {
		// hatchet 300 launched postgres 500 (own group), which has worker 501.
		const nested = parseProcessTree(
			[
				processLine(100, 1, 100, 1024),
				processLine(300, 100, 300, 4096),
				processLine(301, 300, 300, 2048),
				processLine(500, 300, 500, 8192),
				processLine(501, 500, 500, 16384),
			].join('\n'),
		);
		const measured = measure(nested, [300, 500]);
		expect(measured.get(300)?.memoryBytes).toBe(6144 * KB);
		expect(measured.get(500)?.memoryBytes).toBe(24576 * KB);
		const excluded = new Set([
			...(measured.get(300)?.pids ?? []),
			...(measured.get(500)?.pids ?? []),
		]);
		expect(serviceMemoryBytes(nested, identity, excluded)).toBe(1024 * KB);
		expect(
			(measured.get(300)?.memoryBytes ?? 0) +
				(measured.get(500)?.memoryBytes ?? 0) +
				1024 * KB,
		).toBe(serviceMemoryBytes(nested, identity));
	});
});

describe('child memory in listRuns and getRun', () => {
	const serviceProcess = (pid: number) => ({
		pid,
		processGroupId: pid,
		startedAt: 'birth',
	});
	const setup = (
		initial: ReadonlyArray<ReturnType<typeof parseProcessTree>[number]>,
		serviceNames: ReadonlyArray<string>,
		otherRunServices: ReadonlyArray<string> = [],
	) =>
		Effect.gen(function* () {
			const root = yield* makeTempDir;
			const registry = yield* Registry.pipe(
				Effect.provide(
					Registry.layer({
						dataDirectory: root,
						logsDirectory: join(root, 'logs'),
					}),
				),
			);
			const runs = [
				{ runId: 'run', names: serviceNames, base: 100 },
				...(otherRunServices.length === 0
					? []
					: [{ runId: 'other', names: otherRunServices, base: 1000 }]),
			];
			const lives = new Map<string, LiveService>();
			for (const entry of runs) {
				yield* registry.reserve({
					...run,
					runId: entry.runId,
					canonicalCwd: `/workspace/${entry.runId}`,
					invocationCwd: `/workspace/${entry.runId}`,
					services: entry.names.map((name, index) => ({
						name,
						command: 'sleep 30',
						cwd: '/workspace',
						state: 'running' as const,
						process: serviceProcess(entry.base * (index + 1)),
					})),
				});
				for (const [index, name] of entry.names.entries())
					lives.set(`${entry.runId}:${name}`, {
						instanceId: `instance-${entry.runId}-${name}`,
						children: [],
						exit: undefined,
						address: { runId: entry.runId, serviceName: name },
						ownership: {
							identity: serviceProcess(entry.base * (index + 1)),
							terminate: Effect.succeed(undefined),
						},
						drained: yield* Deferred.make<void>(),
						lease: undefined,
						terminal: {} as never,
					});
			}
			let current = initial;
			let clock = 0;
			const dispatcher = makeRequestDispatcher({
				registry,
				processes: {
					capture: (pid: number) => {
						const entry = current.find((process) => process.pid === pid);
						return entry === undefined
							? Effect.fail(
									new ProcessError({
										message: `Process ${pid} exited`,
										reason: 'exited',
									}),
								)
							: Effect.succeed({
									pid,
									processGroupId: entry.processGroupId,
									startedAt: entry.startedAt,
								});
					},
				},
				memorySample: makeMemorySampler(
					() => Effect.sync(() => current),
					() => (clock += 3000),
				),
				terminals: lives,
				environments: new Map(),
				sockets: new Map(),
				output: {} as never,
				serviceState: {} as never,
				subscriptions: {} as never,
				runStart: {} as never,
				runStop: {} as never,
				reply: () => Effect.void,
				fail: () => Effect.void,
			});
			const report = (
				service: string,
				name: string,
				pid?: number,
				runId = 'run',
			) =>
				dispatcher.processRequest(
					{
						version: 1 as const,
						requestId: 'report',
						method: 'reportService' as const,
						params: {
							runId,
							service,
							name,
							instanceId: `instance-${runId}-${service}`,
							...(pid === undefined ? {} : { pid }),
						},
					},
					undefined,
				);
			const get = (runId = 'run') =>
				dispatcher
					.processRequest(
						{
							version: 1,
							requestId: 'get',
							method: 'getRun',
							params: { runId },
						},
						undefined,
					)
					.pipe(Effect.flatMap(decodeRunResponse));
			const list = dispatcher
				.processRequest(
					{
						version: 1,
						requestId: 'list',
						method: 'listRuns',
						params: {},
					},
					undefined,
				)
				.pipe(Effect.flatMap(decodeRunListResponse));
			return {
				lives,
				report,
				get,
				list,
				replaceTree: (next: typeof initial) => {
					current = next;
				},
			};
		});
	const processTree = (...lines: ReadonlyArray<string>) =>
		parseProcessTree(lines.join('\n'));

	it.effect(
		'attaches memory and pid only to a measured child and keeps pid-less reports',
		() =>
			runTest(
				Effect.gen(function* () {
					const tree = processTree(
						processLine(100, 1, 100, 1024),
						processLine(101, 100, 100, 2048),
						processLine(300, 100, 300, 4096),
						processLine(301, 300, 301, 8192),
					);
					const harness = yield* setup(tree, ['web']);
					yield* harness.report('web', 'postgres', 300);
					yield* harness.report('web', 'in-process', 101);
					yield* harness.report('web', 'gone', 777);
					yield* harness.report('web', 'legacy');
					const web = (yield* harness.get()).services[0];
					expect(web?.memoryBytes).toBe(3072 * KB);
					expect(web?.children).toEqual([
						{ name: 'postgres', pid: 300, memoryBytes: 12288 * KB },
						{ name: 'in-process' },
						{ name: 'gone' },
						{ name: 'legacy' },
					]);
					// The start time is pinned when the pid is reported; a pid already gone is stored without one.
					expect(harness.lives.get('run:web')?.children).toEqual([
						{ name: 'postgres', pid: 300, startedAt: tree[2]?.startedAt },
						{ name: 'in-process', pid: 101, startedAt: tree[1]?.startedAt },
						{ name: 'gone' },
						{ name: 'legacy' },
					]);
					const pinned = structuredClone(
						harness.lives.get('run:web')?.children,
					);
					yield* harness.list;
					expect(harness.lives.get('run:web')?.children).toEqual(pinned);
				}),
			),
	);

	it.effect(
		'subtracts a host from the service that launched it, not only the reporter',
		() =>
			runTest(
				Effect.gen(function* () {
					// web 100 launched host 500; only api 200 reports it.
					const tree = processTree(
						processLine(100, 1, 100, 1024),
						processLine(200, 1, 200, 2048),
						processLine(500, 100, 500, 4096),
					);
					const harness = yield* setup(tree, ['web', 'api']);
					yield* harness.report('api', 'postgres', 500);
					const response = yield* harness.get();
					expect(response.services[0]?.memoryBytes).toBe(1024 * KB);
					expect(response.services[1]?.memoryBytes).toBe(2048 * KB);
					expect(response.services[1]?.children).toEqual([
						{ name: 'postgres', pid: 500, memoryBytes: 4096 * KB },
					]);
					expect(formatStatus([response], false).at(-1)).toContain('7.0 MB');
				}),
			),
	);

	it.effect('treats a reused pid as gone', () =>
		runTest(
			Effect.gen(function* () {
				const original = processTree(
					processLine(100, 1, 100, 1024),
					processLine(300, 100, 300, 4096, 5),
				);
				const harness = yield* setup(original, ['web']);
				yield* harness.report('web', 'postgres', 300);
				expect((yield* harness.get()).services[0]?.children).toEqual([
					{ name: 'postgres', pid: 300, memoryBytes: 4096 * KB },
				]);

				// The host died, so it is no longer measured.
				harness.replaceTree(processTree(processLine(100, 1, 100, 1024)));
				expect((yield* harness.get()).services[0]?.children).toEqual([
					{ name: 'postgres' },
				]);

				// 300 now belongs to a non-leader of web's group.
				harness.replaceTree(
					processTree(
						processLine(100, 1, 100, 1024),
						processLine(300, 100, 100, 9999, 9),
					),
				);
				const nonLeader = (yield* harness.get()).services[0];
				expect(nonLeader?.children).toEqual([{ name: 'postgres' }]);
				expect(nonLeader?.memoryBytes).toBe((1024 + 9999) * KB);

				// A new leader with a different start time is not the pinned process.
				harness.replaceTree(
					processTree(
						processLine(100, 1, 100, 1024),
						processLine(300, 100, 300, 9999, 9),
					),
				);
				const newLeader = (yield* harness.get()).services[0];
				expect(newLeader?.children).toEqual([{ name: 'postgres' }]);
				expect(newLeader?.memoryBytes).toBe((1024 + 9999) * KB);

				// The same process is measured again.
				harness.replaceTree(original);
				expect((yield* harness.get()).services[0]?.children).toEqual([
					{ name: 'postgres', pid: 300, memoryBytes: 4096 * KB },
				]);
			}),
		),
	);

	it.effect(
		'excludes a host from services in every run, not only its own',
		() =>
			runTest(
				Effect.gen(function* () {
					// web 100 (run) launched host 500; only other-run service 1000 reports it.
					const tree = processTree(
						processLine(100, 1, 100, 1024),
						processLine(1000, 1, 1000, 2048),
						processLine(500, 100, 500, 4096),
					);
					const harness = yield* setup(tree, ['web'], ['api']);
					yield* harness.report('api', 'postgres', 500, 'other');
					const web = (yield* harness.get('run')).services[0];
					expect(web?.memoryBytes).toBe(1024 * KB);
					expect(web).not.toHaveProperty('children');
					const listed = yield* harness.list;
					expect(
						listed.find((value) => value.runId === 'run')?.services[0]
							?.memoryBytes,
					).toBe(1024 * KB);
					expect(
						listed.find((value) => value.runId === 'other')?.services[0]
							?.children,
					).toEqual([{ name: 'postgres', pid: 500, memoryBytes: 4096 * KB }]);
				}),
			),
	);

	it.effect('sums nested hosts reported by one service without overlap', () =>
		runTest(
			Effect.gen(function* () {
				const tree = processTree(
					processLine(100, 1, 100, 1024),
					processLine(300, 100, 300, 4096),
					processLine(500, 300, 500, 8192),
				);
				const harness = yield* setup(tree, ['web']);
				yield* harness.report('web', 'hatchet', 300);
				yield* harness.report('web', 'postgres', 500);
				const response = yield* harness.get();
				expect(response.services[0]?.memoryBytes).toBe(1024 * KB);
				expect(response.services[0]?.children).toEqual([
					{ name: 'hatchet', pid: 300, memoryBytes: 4096 * KB },
					{ name: 'postgres', pid: 500, memoryBytes: 8192 * KB },
				]);
				expect(formatStatus([response], false).at(-1)).toContain('13.0 MB');
			}),
		),
	);

	it.effect('clears a pid when a name is re-reported without one', () =>
		runTest(
			Effect.gen(function* () {
				const tree = processTree(
					processLine(100, 1, 100, 1024),
					processLine(300, 100, 300, 4096),
				);
				const harness = yield* setup(tree, ['web']);
				yield* harness.report('web', 'postgres', 300);
				yield* harness.report('web', 'postgres');
				const web = (yield* harness.get()).services[0];
				expect(web?.children).toEqual([{ name: 'postgres' }]);
				expect(web?.memoryBytes).toBe(5120 * KB);
			}),
		),
	);
});

describe('service memory', () => {
	it.effect(
		'sums group members and escaped descendants once and caches samples for two seconds',
		() =>
			Effect.gen(function* () {
				expect(tree).toHaveLength(5);
				expect(serviceMemoryBytes([...tree, ...tree], identity)).toBe(
					15360 * 1024,
				);
				expect(serviceMemoryBytes([], identity)).toBeUndefined();
				let now = 0;
				const read = vi.fn(() => Effect.succeed(tree));
				const sample = makeMemorySampler(read, () => now);
				yield* sample;
				yield* sample;
				expect(read).toHaveBeenCalledTimes(1);
				now = 2000;
				yield* sample;
				expect(read).toHaveBeenCalledTimes(2);
			}),
	);

	it.effect(
		'enriches listRuns and getRun without persisting memory and omits it on failure or finished services',
		() =>
			runTest(
				Effect.gen(function* () {
					const root = yield* makeTempDir;
					const registry = yield* Registry.pipe(
						Effect.provide(
							Registry.layer({
								dataDirectory: root,
								logsDirectory: join(root, 'logs'),
							}),
						),
					);
					yield* registry.reserve(run);
					const read = vi.fn(() => Effect.succeed(tree));
					const drained = yield* Deferred.make<void>();
					const live: LiveService = {
						instanceId: 'instance',
						children: [],
						exit: undefined,
						address: { runId: 'run', serviceName: 'web' },
						ownership: { identity, terminate: Effect.succeed(undefined) },
						drained,
						lease: undefined,
						terminal: {} as never,
					};
					const terminals = new Map([['run:web', live]]);
					const create = (memorySample: ReturnType<typeof makeMemorySampler>) =>
						makeRequestDispatcher({
							registry,
							processes: {} as never,
							memorySample,
							terminals,
							environments: new Map(),
							sockets: new Map(),
							output: {} as never,
							serviceState: {} as never,
							subscriptions: {} as never,
							runStart: {} as never,
							runStop: {} as never,
							reply: () => Effect.void,
							fail: () => Effect.void,
						});
					const dispatcher = create(makeMemorySampler(read));
					const report = {
						version: 1 as const,
						requestId: 'report',
						method: 'reportService' as const,
						params: {
							runId: 'run',
							service: 'web',
							name: 'postgres',
							instanceId: 'instance',
							ports: { sql: 5432 },
						},
					};
					yield* dispatcher.processRequest(report, undefined);
					const list = {
						version: 1 as const,
						requestId: 'list',
						method: 'listRuns' as const,
						params: {},
					};
					const get = {
						version: 1 as const,
						requestId: 'get',
						method: 'getRun' as const,
						params: { runId: 'run' },
					};
					const listed = yield* dispatcher
						.processRequest(list, undefined)
						.pipe(Effect.flatMap(decodeRunListResponse));
					const fetched = yield* dispatcher
						.processRequest(get, undefined)
						.pipe(Effect.flatMap(decodeRunResponse));
					expect(listed[0]).toEqual(fetched);
					expect(fetched.services[0]?.children).toEqual([
						{ name: 'postgres', ports: { sql: 5432 } },
					]);
					yield* dispatcher.processRequest(
						{ ...report, params: { ...report.params, ports: { sql: 5433 } } },
						undefined,
					);
					expect(live.children).toEqual([
						{ name: 'postgres', ports: { sql: 5433 } },
					]);
					yield* dispatcher.processRequest(
						{
							...report,
							params: { ...report.params, instanceId: 'old', name: 'stale' },
						},
						undefined,
					);
					expect(live.children).toHaveLength(1);
					yield* dispatcher.processRequest(
						{
							...report,
							method: 'retractService',
							params: {
								runId: 'run',
								service: 'web',
								name: 'postgres',
								instanceId: 'instance',
							},
						},
						undefined,
					);
					expect(
						(yield* dispatcher
							.processRequest(get, undefined)
							.pipe(Effect.flatMap(decodeRunResponse))).services[0],
					).not.toHaveProperty('children');
					yield* dispatcher.processRequest(report, undefined);
					live.exit = { exitCode: 0 };
					expect(
						(yield* dispatcher
							.processRequest(get, undefined)
							.pipe(Effect.flatMap(decodeRunResponse))).services[0],
					).not.toHaveProperty('children');
					terminals.clear();
					yield* dispatcher.processRequest(report, undefined);
					expect(
						(yield* dispatcher
							.processRequest(get, undefined)
							.pipe(Effect.flatMap(decodeRunResponse))).services[0],
					).not.toHaveProperty('children');
					expect(fetched.services[0]).toHaveProperty(
						'memoryBytes',
						15360 * 1024,
					);
					expect(fetched.services[1]).not.toHaveProperty('memoryBytes');
					expect(read).toHaveBeenCalledTimes(1);
					const fileSystem = yield* FileSystem;
					expect(
						yield* fileSystem.readFileString(join(root, 'running.json')),
					).not.toContain('children');
					expect(
						yield* fileSystem.readFileString(join(root, 'running.json')),
					).not.toContain('memoryBytes');
					expect((yield* registry.get('run')).services[0]).not.toHaveProperty(
						'memoryBytes',
					);
					const failing = create(
						makeMemorySampler(
							() => new ProcessError({ message: 'sampler failed' }),
						),
					);
					const failedList = yield* failing
						.processRequest(list, undefined)
						.pipe(Effect.flatMap(decodeRunListResponse));
					const failedGet = yield* failing
						.processRequest(get, undefined)
						.pipe(Effect.flatMap(decodeRunResponse));
					expect(failedList[0]?.services[0]).not.toHaveProperty('memoryBytes');
					expect(failedGet.services[0]).not.toHaveProperty('memoryBytes');
					yield* registry.replace({
						...run,
						state: 'exited',
						services: run.services.map((service) => ({
							...service,
							state: 'exited',
						})),
					});
					const skippedRead = vi.fn(() => Effect.succeed(tree));
					const finished = create(makeMemorySampler(skippedRead));
					yield* finished.processRequest(list, undefined);
					yield* finished.processRequest(get, undefined);
					expect(skippedRead).not.toHaveBeenCalled();
				}),
			),
	);

	it.effect('concurrent callers share one read', () =>
		Effect.gen(function* () {
			const read = vi.fn(() =>
				Effect.sleep('100 millis').pipe(Effect.as(tree)),
			);
			const sample = makeMemorySampler(read, () => 0);
			const results = yield* Effect.all(
				[sample, sample, sample, TestClock.adjust('100 millis')],
				{ concurrency: 'unbounded' },
			);
			expect(read).toHaveBeenCalledTimes(1);
			for (const result of results.slice(0, 3)) expect(result).toBe(tree);
		}),
	);

	it.effect(
		'answers within the wait bound while a slow read finishes in the background',
		() =>
			Effect.gen(function* () {
				let now = 0;
				const slow = Effect.sleep('2 seconds');
				const next = parseProcessTree('300 1 300 S Tue Sep 22 00:00:00 2026 1');
				const read = vi.fn(() => slow.pipe(Effect.as(next)));
				const sample = makeMemorySampler(read, () => now);

				const first = yield* Effect.forkChild(sample);
				yield* TestClock.adjust(`${MEMORY_SAMPLE_MAX_WAIT_MS} millis`);
				expect(yield* Fiber.join(first)).toBeUndefined();

				yield* TestClock.adjust('2 seconds');
				expect(yield* sample).toBe(next);
				expect(read).toHaveBeenCalledTimes(1);

				now = 2000;
				const stale = yield* Effect.forkChild(sample);
				yield* TestClock.adjust(`${MEMORY_SAMPLE_MAX_WAIT_MS} millis`);
				expect(yield* Fiber.join(stale)).toBe(next);
				expect(read).toHaveBeenCalledTimes(2);
			}),
	);

	it.effect(
		'keeps the previous tree after a failed read and backs off before retrying',
		() =>
			Effect.gen(function* () {
				let now = 0;
				let failing = false;
				const read = vi.fn(() =>
					failing
						? Effect.fail(new ProcessError({ message: 'ps too slow' }))
						: Effect.succeed(tree),
				);
				const sample = makeMemorySampler(read, () => now);
				expect(yield* sample).toBe(tree);

				failing = true;
				now = 2000;
				expect(yield* sample).toBe(tree);
				expect(read).toHaveBeenCalledTimes(2);

				now = 3999;
				expect(yield* sample).toBe(tree);
				expect(read).toHaveBeenCalledTimes(2);

				now = 4000;
				failing = false;
				expect(yield* sample).toBe(tree);
				expect(read).toHaveBeenCalledTimes(3);
			}),
	);

	it('formats optional memory compactly and accepts old responses', () => {
		const service = run.services[0];
		if (service === undefined) throw new Error('Missing fixture service');
		const rows = (candidate: ServiceResponse) =>
			formatStatus([{ ...run, services: [candidate] }], true).join('\n');
		expect(rows({ ...service, memoryBytes: 1.25 * 1024 ** 3 })).toContain(
			'1.3 GB',
		);
		expect(rows({ ...service, memoryBytes: 512 * 1024 ** 2 })).toContain(
			'512 MB',
		);
		expect(rows({ ...service, memoryBytes: 93.8 * 1024 ** 2 })).toContain(
			'93.8 MB',
		);
		expect(rows(service)).not.toContain(' GB');
		expect(
			rows({ ...service, state: 'exited', memoryBytes: 1024 ** 3 }),
		).not.toContain(' GB');
	});
});
