import type { Socket } from 'node:net';
import { Deferred, Effect, Exit, Option } from 'effect';
import type { FileSystem } from 'effect/FileSystem';
import type { Path } from 'effect/Path';
import type { Scope } from 'effect/Scope';
import type { AwaitServiceStart } from './await-service';
import { DaemonError, errorMessage } from './daemon-errors';
import { type ServiceExit, serviceExitCode } from './exit-status';
import type { LogAddress } from './logs';
import type { OutputWorker } from './output-worker';
import {
	makeMemorySampler,
	measureSeparateProcesses,
	type ProcessesService,
	type SeparateProcess,
	separateProcessLeader,
	serviceMemoryBytes,
	type TreeProcess,
} from './processes';
import {
	type DaemonRequest,
	decodeRequest,
	decodeRequestId,
	type ServiceChildResponse,
} from './protocol';
import { resizePty, writePty } from './pty';
import {
	bestEffortPrune,
	isActive,
	isRunActive,
	type RegistryService,
	type RunRecord,
} from './registry';
import type { RunStart } from './run-start';
import type { RunStop } from './run-stop';
import {
	aggregateState,
	completedExit,
	type LiveChild,
	type LiveService,
	type ServiceStateApi,
	serviceKey,
} from './service-state';
import type { SocketState, Subscriptions } from './subscriptions';

export { DaemonError } from './daemon-errors';

const READ_ONLY_METHODS: ReadonlySet<DaemonRequest['method']> = new Set([
	'info',
	'listRuns',
	'getRun',
]);

/** Requests that only read daemon state and change none, so they may run while a mutating request is in flight. */
export const isReadOnlyRequest = (incoming: DaemonRequest) =>
	READ_ONLY_METHODS.has(incoming.method);

export type ClientRequestMessage = {
	readonly _tag: 'request';
	readonly incoming: DaemonRequest | string;
	readonly socket: Socket | undefined;
	readonly reply: Deferred.Deferred<unknown, DaemonError> | undefined;
};

export type LifecycleMessage =
	| {
			readonly _tag: 'exited';
			readonly address: {
				readonly runId: string;
				readonly serviceName: string;
			};
			readonly exitCode: number;
			readonly signal?: number;
			readonly pid?: number;
	  }
	| {
			readonly _tag: 'persistenceFailure';
			readonly address: {
				readonly runId: string;
				readonly serviceName: string;
			};
			readonly cause: unknown;
	  };

export type DaemonMessage = ClientRequestMessage | LifecycleMessage;

export type RequestDispatcher = {
	readonly processRequest: (
		incoming: DaemonRequest,
		socket: Socket | undefined,
	) => Effect.Effect<unknown, unknown, FileSystem | Path | Scope>;
	readonly handleClient: (
		message: ClientRequestMessage,
	) => Effect.Effect<void, unknown, FileSystem | Path | Scope>;
	readonly handleLifecycle: (
		message: LifecycleMessage,
	) => Effect.Effect<void, unknown, FileSystem | Path | Scope>;
	readonly handle: (
		message: DaemonMessage,
	) => Effect.Effect<void, unknown, FileSystem | Path | Scope>;
};

export const makeRequestDispatcher = (options: {
	readonly registry: RegistryService;
	readonly terminals: Map<string, LiveService>;
	readonly environments: Map<string, Readonly<Record<string, string>>>;
	readonly sockets: Map<Socket, SocketState>;
	readonly output: OutputWorker;
	readonly serviceState: ServiceStateApi;
	readonly subscriptions: Subscriptions;
	readonly runStart: RunStart;
	readonly runStop: RunStop;
	readonly processes: Pick<ProcessesService, 'capture'>;
	readonly memorySample?: ReturnType<typeof makeMemorySampler>;
	readonly info?: () => Effect.Effect<unknown, unknown, FileSystem | Path>;
	readonly requestShutdown?: Effect.Effect<void>;
	readonly awaiting?: {
		/** The part of `awaitService` that runs on the request worker. */
		readonly begin: (
			params: Extract<
				DaemonRequest,
				{ readonly method: 'awaitService' }
			>['params'],
		) => Effect.Effect<AwaitServiceStart, unknown, FileSystem | Path | Scope>;
		/** Runs the rest of a request off the worker, so a held-open wait cannot starve the `publish` it waits for. */
		readonly detach: (
			message: ClientRequestMessage,
			rest: Effect.Effect<void, unknown, FileSystem | Path | Scope>,
		) => Effect.Effect<void>;
	};
	readonly reply: (
		socket: Socket,
		requestId: string,
		result: unknown,
	) => Effect.Effect<void>;
	readonly fail: (
		socket: Socket,
		requestId: string,
		cause: unknown,
	) => Effect.Effect<void>;
}): RequestDispatcher => {
	const restartingRuns = new Set<string>();
	const memorySample =
		options.memorySample === undefined
			? makeMemorySampler()
			: options.memorySample;
	const activeServices = (run: RunRecord) =>
		run.services.flatMap((service) => {
			if (!isActive(service.state) || service.process === undefined) return [];
			const live = options.terminals.get(
				serviceKey({ runId: run.runId, serviceName: service.name }),
			);
			return [
				{
					service,
					process: service.process,
					children:
						live !== undefined && live.exit === undefined ? live.children : [],
				},
			];
		});
	const separateLeader = (
		tree: ReadonlyArray<TreeProcess>,
		child: LiveChild,
	) => {
		if (child.pid === undefined || child.startedAt === undefined)
			return undefined;
		const leader = separateProcessLeader(tree, child.pid);
		return leader?.startedAt === child.startedAt ? leader : undefined;
	};
	const withTelemetry = (runs: ReadonlyArray<RunRecord>) =>
		Effect.gen(function* () {
			if (!runs.some((run) => activeServices(run).length > 0)) return runs;
			const tree = yield* memorySample;
			// Shared hosts are per checkout, so one host can serve several runs.
			const everyRun = yield* options.registry.list;
			const active = everyRun.flatMap(activeServices);
			const servicePids = new Set(active.map((entry) => entry.process.pid));
			const leaders = new Map<number, TreeProcess>();
			if (tree !== undefined)
				for (const child of active.flatMap((entry) => entry.children)) {
					if (child.pid === undefined || servicePids.has(child.pid)) continue;
					const leader = separateLeader(tree, child);
					if (leader !== undefined) leaders.set(leader.pid, leader);
				}
			const measured =
				tree === undefined
					? new Map<number, SeparateProcess>()
					: measureSeparateProcesses(tree, [...leaders.values()]);
			const excluded = new Set(
				[...measured.values()].flatMap((process) => [...process.pids]),
			);
			const childResponse = (child: LiveChild): ServiceChildResponse => {
				const own = {
					name: child.name,
					...(child.ports === undefined ? {} : { ports: child.ports }),
				};
				const separate =
					tree === undefined ||
					child.pid === undefined ||
					separateLeader(tree, child) === undefined
						? undefined
						: measured.get(child.pid);
				return separate === undefined || child.pid === undefined
					? own
					: { ...own, pid: child.pid, memoryBytes: separate.memoryBytes };
			};
			return runs.map((run) => {
				const entries = activeServices(run);
				return {
					...run,
					services: run.services.map((service) => {
						const entry = entries.find((value) => value.service === service);
						if (entry === undefined) return service;
						const children =
							entry.children.length === 0
								? {}
								: { children: entry.children.map(childResponse) };
						const memoryBytes =
							tree === undefined
								? undefined
								: serviceMemoryBytes(tree, entry.process, excluded);
						return memoryBytes === undefined
							? { ...service, ...children }
							: { ...service, ...children, memoryBytes };
					}),
				};
			});
		});
	const forgetFinished = (runId: string) =>
		options.registry.get(runId).pipe(
			Effect.tap((run) =>
				Effect.sync(() => {
					if (!isRunActive(run) && !restartingRuns.has(runId))
						options.environments.delete(runId);
				}),
			),
			Effect.asVoid,
		);
	const isSocketClosed = (socket: Socket | undefined) => {
		if (socket === undefined) return false;
		const state = options.sockets.get(socket);
		return state === undefined || state.closed;
	};
	const processRequest = (
		incoming: DaemonRequest,
		socket: Socket | undefined,
	) => {
		if (isSocketClosed(socket))
			return Effect.fail(new DaemonError({ message: 'Socket is closed' }));
		if (incoming.method === 'listRuns')
			return options.registry.list.pipe(Effect.flatMap(withTelemetry));
		if (incoming.method === 'getRun')
			return options.registry.get(incoming.params.runId).pipe(
				Effect.flatMap((run) => withTelemetry([run])),
				Effect.map((runs) => runs[0]),
			);
		if (incoming.method === 'info')
			return options.info === undefined
				? Effect.fail(
						new DaemonError({ message: 'Daemon info is unavailable' }),
					)
				: options.info();
		if (incoming.method === 'shutdown')
			return options.registry.list.pipe(
				Effect.flatMap((runs) => {
					const active = runs.filter(isRunActive);
					if (active.length > 0 && incoming.params.force !== true)
						return Effect.fail(
							new DaemonError({
								message: `Cannot shut down daemon while runs are active: ${active.map((run) => `${run.projectName}`).join(', ')}. Use --force to stop them.`,
							}),
						);
					return Effect.forEach(
						active,
						(run) =>
							options.runStop
								.stopRun(run.runId, true)
								.pipe(Effect.tap(() => forgetFinished(run.runId))),
						{ discard: true },
					).pipe(Effect.as({}));
				}),
			);
		if (incoming.method === 'awaitService')
			return options.awaiting === undefined
				? Effect.fail(
						new DaemonError({ message: 'awaitService is unavailable' }),
					)
				: options.awaiting
						.begin(incoming.params)
						.pipe(
							Effect.flatMap((started) =>
								started._tag === 'settled'
									? Effect.succeed(started.result)
									: started.wait,
							),
						);
		if (incoming.method === 'startRun')
			return options.runStart.startRun(incoming).pipe(
				Effect.tap(() => bestEffortPrune(options.registry)),
				Effect.tapError(() => bestEffortPrune(options.registry)),
			);
		if (
			incoming.method === 'reportService' ||
			incoming.method === 'retractService'
		)
			return Effect.gen(function* () {
				const live = options.terminals.get(
					serviceKey({
						runId: incoming.params.runId,
						serviceName: incoming.params.service,
					}),
				);
				if (
					live === undefined ||
					live.exit !== undefined ||
					incoming.params.instanceId !== live.instanceId
				)
					return {};
				if (incoming.method === 'retractService') {
					live.children = live.children.filter(
						(child) => child.name !== incoming.params.name,
					);
					return {};
				}
				// Pinned now so a pid reused later is not mistaken for the host that reported.
				const captured =
					incoming.params.pid === undefined
						? Option.none()
						: yield* options.processes
								.capture(incoming.params.pid)
								.pipe(Effect.option);
				const child: LiveChild = {
					name: incoming.params.name,
					...(incoming.params.ports === undefined
						? {}
						: { ports: incoming.params.ports }),
					...(Option.isSome(captured)
						? {
								pid: captured.value.pid,
								startedAt: captured.value.startedAt,
							}
						: {}),
				};
				const children = live.children;
				const index = children.findIndex((value) => value.name === child.name);
				if (index === -1) children.push(child);
				else children[index] = child;
				live.children = children;
				return {};
			});
		if (incoming.method === 'publish' || incoming.method === 'unpublish')
			return Effect.gen(function* () {
				const run = yield* options.registry.get(incoming.params.runId);
				const service = run.services.find(
					(candidate) => candidate.name === incoming.params.service,
				);
				if (service === undefined)
					return yield* new DaemonError({
						message: `Service ${incoming.params.service} was not found in run ${run.runId}`,
					});
				const live = options.terminals.get(
					serviceKey({ runId: run.runId, serviceName: service.name }),
				);
				if (
					service.state !== 'running' ||
					live === undefined ||
					live.exit !== undefined ||
					(incoming.params.instanceId !== undefined &&
						incoming.params.instanceId !== live.instanceId)
				)
					return yield* new DaemonError({
						message: `Service ${service.name} in run ${run.runId} is not live`,
					});
				const services = run.services.map((candidate) =>
					candidate.name === service.name
						? {
								...candidate,
								published:
									incoming.method === 'publish'
										? {
												value: incoming.params.value,
												publishedAt: new Date().toISOString(),
											}
										: undefined,
							}
						: candidate,
				);
				yield* options.registry.replace({ ...run, services });
				return {};
			});
		if (incoming.method === 'stopRun')
			return options.runStop
				.stopRun(incoming.params.runId, incoming.params.force === true)
				.pipe(
					Effect.tap(() => forgetFinished(incoming.params.runId)),
					Effect.tap(() => bestEffortPrune(options.registry)),
				);
		if (incoming.method === 'stopServices')
			return Effect.gen(function* () {
				const run = yield* options.registry.get(incoming.params.runId);
				const names = new Set(incoming.params.serviceNames);
				if (
					names.size === 0 ||
					names.size !== incoming.params.serviceNames.length
				)
					return yield* new DaemonError({
						message: 'Select distinct services to stop',
					});
				for (const name of names) {
					if (!run.services.some((service) => service.name === name))
						return yield* new DaemonError({
							message: `Service ${name} was not found in run ${run.runId}`,
						});
				}
				return yield* options.runStop.stopRun(
					run.runId,
					incoming.params.force === true,
					undefined,
					names,
				);
			}).pipe(
				Effect.tap(() => forgetFinished(incoming.params.runId)),
				Effect.tap(() => bestEffortPrune(options.registry)),
			);
		if (incoming.method === 'restartServices')
			return Effect.gen(function* () {
				const run = yield* options.registry.get(incoming.params.runId);
				if (!isRunActive(run))
					return yield* new DaemonError({
						message: `Run ${run.runId} is not active`,
					});
				const names = new Set(incoming.params.serviceNames);
				if (
					names.size === 0 ||
					names.size !== incoming.params.serviceNames.length
				)
					return yield* new DaemonError({
						message: 'Select distinct services to restart',
					});
				for (const name of names) {
					const service = run.services.find(
						(candidate) => candidate.name === name,
					);
					if (service === undefined)
						return yield* new DaemonError({
							message: `Service ${name} was not found in run ${run.runId}`,
						});
				}
				const environment = options.environments.get(run.runId);
				if (environment === undefined)
					return yield* new DaemonError({
						message: `Run ${run.runId} was started by a previous daemon; stop it and start it again to enable restart.`,
					});
				restartingRuns.add(run.runId);
				return yield* Effect.gen(function* () {
					yield* options.runStop.stopRun(run.runId, false, undefined, names);
					for (const name of names) {
						const current = yield* options.registry.get(run.runId);
						const service = current.services.find(
							(candidate) => candidate.name === name,
						);
						if (service === undefined)
							return yield* Effect.die(`Service ${name} disappeared`);
						const services = current.services.map((candidate) =>
							candidate.name === name
								? {
										...candidate,
										state: 'starting' as const,
										process: undefined,
										published: undefined,
										exitCode: undefined,
										signal: undefined,
										exitStatus: undefined,
									}
								: candidate,
						);
						const starting = yield* options.registry.replace({
							...current,
							services,
							state: aggregateState(services),
						});
						yield* options.output.appendMarker(
							{ runId: run.runId, serviceName: name },
							`--- devsess: restarted ${name} ---\n`,
						);
						yield* options.runStart.spawnService(
							starting,
							service,
							environment,
						);
					}
					return yield* options.registry.get(run.runId);
				}).pipe(
					Effect.exit,
					Effect.flatMap((result) =>
						Effect.sync(() => restartingRuns.delete(run.runId)).pipe(
							Effect.andThen(forgetFinished(run.runId)),
							Effect.andThen(
								Exit.isFailure(result)
									? Effect.failCause(result.cause)
									: Effect.succeed(result.value),
							),
						),
					),
				);
			}).pipe(Effect.uninterruptible);
		const address = {
			runId: incoming.params.runId,
			serviceName: incoming.params.serviceName,
		};
		if (incoming.method === 'tail')
			return socket === undefined
				? options.registry.get(address.runId)
				: Effect.sync(() => options.subscriptions.retain(address)).pipe(
						Effect.andThen(
							Effect.gen(function* () {
								const run = yield* options.registry.get(address.runId);
								const service = run.services.find(
									(candidate) => candidate.name === address.serviceName,
								);
								if (service === undefined)
									return yield* new DaemonError({
										message: `Service ${address.serviceName} was not found in run ${address.runId}`,
									});
								return yield* options.subscriptions
									.subscribe(
										socket,
										incoming.requestId,
										address,
										incoming.params.after ?? 0,
										completedExit(service),
										incoming.params.lines,
										incoming.params.follow !== false,
									)
									.pipe(Effect.as({}));
							}),
						),
						Effect.ensuring(
							Effect.sync(() => options.subscriptions.release(address)),
						),
					);
		const live = options.terminals.get(serviceKey(address));
		if (incoming.method === 'attach') {
			if (live === undefined)
				return Effect.fail(new DaemonError({ message: 'Service is not live' }));
			if (live.lease !== undefined)
				return Effect.fail(
					new DaemonError({
						message: 'Service already has an input writer',
					}),
				);
			const leaseId = crypto.randomUUID();
			live.lease = { id: leaseId, socket };
			return socket === undefined
				? Effect.succeed({ leaseId })
				: options.subscriptions
						.subscribe(socket, incoming.requestId, address, 0)
						.pipe(Effect.as({ leaseId }));
		}
		if (live === undefined || live.lease?.id !== incoming.params.leaseId)
			return Effect.fail(
				new DaemonError({ message: 'Input writer lease is not held' }),
			);
		if (incoming.method === 'detach')
			return Effect.sync(() => {
				live.lease = undefined;
			}).pipe(Effect.as({}));
		if (incoming.method === 'input')
			return writePty(live.terminal, incoming.params.data).pipe(Effect.as({}));
		return resizePty(
			live.terminal,
			incoming.params.cols,
			incoming.params.rows,
		).pipe(Effect.as({}));
	};
	/**
	 * The exit handler failed, typically because `ps` did: the leader is dead either way. Keeping the
	 * entry would leak it and let a later stop flip the service back to `stopping`, so it is dropped
	 * first. node-pty only reports the exit after it has closed the master, so there is no PTY left to close.
	 */
	const releaseAfterFailedExit = (
		address: LogAddress,
		live: LiveService,
		exit: ServiceExit,
	) =>
		Effect.gen(function* () {
			const key = serviceKey(address);
			if (options.terminals.get(key) !== live) return;
			options.terminals.delete(key);
			const gone = yield* options.runStop.groupGone(live.ownership.identity);
			const state = !gone
				? ('orphaned' as const)
				: serviceExitCode(exit) === 0
					? ('exited' as const)
					: ('failed' as const);
			const updated = yield* options.serviceState.replaceService(
				address,
				state,
				exit,
				live.ownership.identity.pid,
			);
			if (updated === undefined) return;
			yield* options.runStop.finishService(address, exit, live);
			if (state === 'orphaned') return;
			yield* options.subscriptions.markPersisted(address);
			yield* forgetFinished(address.runId);
		});
	const handleLifecycle = (message: LifecycleMessage) => {
		if (message._tag === 'persistenceFailure')
			return options.runStop
				.stopRun(message.address.runId, false, message.address)
				.pipe(
					Effect.tap(() => forgetFinished(message.address.runId)),
					Effect.catch((cause) => Effect.logError(cause)),
					Effect.andThen(bestEffortPrune(options.registry)),
					Effect.asVoid,
				);
		if (message._tag === 'exited') {
			const key = serviceKey(message.address);
			const live = options.terminals.get(key);
			if (live === undefined) return Effect.void;
			if (message.pid !== undefined && live.terminal.pid !== message.pid)
				return Effect.void;
			const exit: ServiceExit = {
				exitCode: message.exitCode,
				signal: message.signal,
			};
			return live.ownership.terminate.pipe(
				Effect.flatMap(() =>
					options.terminals.get(key) === live
						? options.serviceState.replaceService(
								message.address,
								serviceExitCode(exit) === 0 ? 'exited' : 'failed',
								exit,
								live.ownership.identity.pid,
							)
						: Effect.succeed(undefined),
				),
				Effect.flatMap((updated) =>
					Effect.suspend(() => {
						if (updated === undefined || options.terminals.get(key) !== live)
							return Effect.void;
						options.terminals.delete(key);
						return options.runStop
							.finishService(message.address, exit, live)
							.pipe(
								Effect.andThen(
									options.subscriptions.markPersisted(message.address),
								),
								Effect.andThen(forgetFinished(message.address.runId)),
							);
					}),
				),
				Effect.asVoid,
				Effect.catch((cause) =>
					releaseAfterFailedExit(message.address, live, exit).pipe(
						Effect.catch((releaseCause) => Effect.logError(releaseCause)),
						Effect.andThen(Effect.logError(cause)),
					),
				),
				Effect.andThen(bestEffortPrune(options.registry)),
			);
		}
		return Effect.void;
	};
	const answer = (
		message: ClientRequestMessage,
		incoming: DaemonRequest,
		result: Effect.Effect<unknown, unknown, FileSystem | Path | Scope>,
	) =>
		result.pipe(
			Effect.tap((value) =>
				message.socket === undefined
					? Effect.void
					: options.reply(message.socket, incoming.requestId, value),
			),
			Effect.tap((value) =>
				message.reply === undefined
					? Effect.void
					: Deferred.succeed(message.reply, value),
			),
			Effect.tap(() =>
				incoming.method === 'shutdown' && options.requestShutdown !== undefined
					? options.requestShutdown
					: Effect.void,
			),
			Effect.catch((cause) =>
				Effect.all(
					[
						message.socket === undefined
							? Effect.void
							: options.fail(message.socket, incoming.requestId, cause),
						message.reply === undefined
							? Effect.void
							: Deferred.fail(
									message.reply,
									new DaemonError({
										message: errorMessage(cause),
										cause,
									}),
								),
					],
					{ discard: true },
				).pipe(Effect.asVoid),
			),
		);
	/** Everything up to holding the wait open happens here, on the worker that called `handleClient`. */
	const answerAwaitService = (
		message: ClientRequestMessage,
		incoming: Extract<DaemonRequest, { readonly method: 'awaitService' }>,
	) => {
		const awaiting = options.awaiting;
		if (awaiting === undefined)
			return answer(
				message,
				incoming,
				Effect.fail(
					new DaemonError({ message: 'awaitService is unavailable' }),
				),
			);
		return Effect.suspend(() =>
			isSocketClosed(message.socket)
				? Effect.fail(new DaemonError({ message: 'Socket is closed' }))
				: awaiting.begin(incoming.params),
		).pipe(
			Effect.matchEffect({
				onFailure: (cause) => answer(message, incoming, Effect.fail(cause)),
				onSuccess: (started) => {
					if (started._tag === 'settled')
						return answer(message, incoming, Effect.succeed(started.result));
					if (isSocketClosed(message.socket)) return started.cancel;
					return awaiting.detach(
						message,
						answer(message, incoming, started.wait),
					);
				},
			}),
		);
	};
	const handleClient = (message: ClientRequestMessage) => {
		const decoded =
			typeof message.incoming === 'string'
				? decodeRequest(message.incoming)
				: Effect.succeed(message.incoming);
		return decoded.pipe(
			Effect.flatMap((incoming) =>
				incoming.method === 'awaitService'
					? answerAwaitService(message, incoming)
					: answer(
							message,
							incoming,
							Effect.suspend(() => processRequest(incoming, message.socket)),
						),
			),
			Effect.catch((cause) => {
				const socket = message.socket;
				if (socket === undefined) return Effect.void;
				const requestId =
					typeof message.incoming === 'string'
						? decodeRequestId(message.incoming).pipe(
								Effect.map((request) => request.requestId),
								Effect.catch(() => Effect.succeed('invalid')),
							)
						: Effect.succeed(message.incoming.requestId);
				return requestId.pipe(
					Effect.flatMap((id) => options.fail(socket, id, cause)),
				);
			}),
		);
	};
	const handle = (message: DaemonMessage) =>
		message._tag === 'request'
			? handleClient(message)
			: handleLifecycle(message);
	return { processRequest, handle, handleClient, handleLifecycle };
};
