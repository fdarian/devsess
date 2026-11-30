import { Deferred, Effect, Exit, Option } from 'effect';
import type { FileSystem } from 'effect/FileSystem';
import type { Path } from 'effect/Path';
import type { Scope } from 'effect/Scope';
import { DaemonError } from './daemon-errors';
import { type ServiceExit, serviceExitCode } from './exit-status';
import type { OutputWorker } from './output-worker';
import type { ProcessesService, ProcessIdentity } from './processes';
import type { DaemonRequest } from './protocol';
import { createPty } from './pty';
import {
	isActive,
	isRunActive,
	type RegistryService,
	type RunRecord,
} from './registry';
import { decodeRunSnapshot, resolveServiceCwd } from './selection';
import {
	aggregateState,
	type LiveService,
	type ServiceStateApi,
	serviceKey,
} from './service-state';
import { EXIT_EVENT_TIMEOUT_MS } from './termination';

const parseShellCommand = (command: string) =>
	['/bin/sh', ['-c', command]] as const;

type ServiceToAdd = Extract<
	DaemonRequest,
	{ readonly method: 'startRun' }
>['params']['services'][number];

export type RunStart = ReturnType<typeof makeRunStart>;

export const makeRunStart = (options: {
	readonly socketPath: string;
	readonly registry: RegistryService;
	readonly processes: ProcessesService;
	readonly daemonIdentity: ProcessIdentity;
	readonly terminals: Map<string, LiveService>;
	readonly environments: Map<string, Readonly<Record<string, string>>>;
	readonly output: OutputWorker;
	readonly serviceState: ServiceStateApi;
	readonly stopRun: (
		runId: string,
		force: boolean,
		failedAddress?: { readonly runId: string; readonly serviceName: string },
		serviceNames?: ReadonlySet<string>,
	) => Effect.Effect<RunRecord, unknown, FileSystem | Path | Scope>;
	readonly onExited: (
		address: {
			readonly runId: string;
			readonly serviceName: string;
		},
		exit: ServiceExit,
		pid: number,
	) => void;
}) => {
	/** Refreshing a record marks any process it can still find as an orphan, which is wrong for a service this daemon is running. */
	const isOwnedByThisDaemon = (
		run: RunRecord,
		service: RunRecord['services'][number],
	) => {
		if (!isActive(service.state)) return false;
		if (service.process === undefined) return true;
		const live = options.terminals.get(
			serviceKey({ runId: run.runId, serviceName: service.name }),
		);
		return live !== undefined && live.exit === undefined;
	};
	const spawnAll = (
		run: RunRecord,
		names: ReadonlySet<string>,
		environment: Readonly<Record<string, string>>,
	) => {
		const rollback = Effect.gen(function* () {
			const stopped = yield* options.stopRun(
				run.runId,
				false,
				undefined,
				names,
			);
			const services = stopped.services.map((service) => {
				if (!names.has(service.name)) return service;
				const neverStarted =
					service.process === undefined &&
					service.exitCode === 0 &&
					service.signal !== undefined;
				if (neverStarted)
					return {
						...service,
						state: 'failed' as const,
						exitCode: 1,
						signal: undefined,
					};
				return {
					...service,
					state:
						service.exitCode === 0 &&
						(service.state !== 'failed' || service.signal === undefined)
							? ('exited' as const)
							: ('failed' as const),
				};
			});
			return yield* options.registry.replace({
				...stopped,
				services,
				state: aggregateState(services),
			});
		});
		return Effect.gen(function* () {
			for (const service of run.services) {
				if (names.has(service.name))
					yield* spawnService(run, service, environment);
			}
			return yield* options.registry.get(run.runId);
		}).pipe(
			Effect.catch((cause) =>
				rollback.pipe(Effect.andThen(Effect.fail(cause))),
			),
			Effect.tap((stored) =>
				Effect.sync(() => {
					if (!isRunActive(stored)) options.environments.delete(run.runId);
				}),
			),
		);
	};
	/** Adds the services that are not running to a live run and leaves the running ones alone. */
	const addServices = (
		run: RunRecord,
		requested: ReadonlyArray<ServiceToAdd>,
		addition: {
			readonly configSnapshot: RunRecord['configSnapshot'];
			readonly environment: Readonly<Record<string, string>>;
			readonly startedBy?: string;
		},
	) =>
		Effect.gen(function* () {
			const stopping = requested.find((service) =>
				run.services.some(
					(candidate) =>
						candidate.name === service.name && candidate.state === 'stopping',
				),
			);
			if (stopping !== undefined)
				return yield* new DaemonError({
					message: `Service ${stopping.name} in run ${run.runId} is still stopping`,
				});
			const added = requested.filter(
				(service) =>
					!run.services.some(
						(candidate) =>
							candidate.name === service.name &&
							(candidate.state === 'starting' || candidate.state === 'running'),
					),
			);
			const addedNames = new Set(added.map((service) => service.name));
			const services = [
				...run.services.filter((service) => !addedNames.has(service.name)),
				...added.map((service) => ({
					name: service.name,
					command: service.command,
					cwd: service.cwd,
					awaitPublish: service.awaitPublish,
					...(addition.startedBy === undefined
						? {}
						: { startedBy: addition.startedBy }),
					state: 'starting' as const,
				})),
			];
			const grown = yield* options.registry.replace({
				...run,
				configSnapshot: addition.configSnapshot,
				services,
				state: aggregateState(services),
			});
			if (added.length === 0) return grown;
			for (const service of added) {
				if (run.services.some((candidate) => candidate.name === service.name))
					yield* options.output.appendMarker(
						{ runId: run.runId, serviceName: service.name },
						`--- devsess: restarted ${service.name} ---\n`,
					);
			}
			options.environments.set(run.runId, addition.environment);
			return yield* spawnAll(grown, addedNames, addition.environment);
		});
	const growRun = (
		run: RunRecord,
		request: Extract<DaemonRequest, { readonly method: 'startRun' }>,
	) =>
		addServices(run, request.params.services, {
			configSnapshot: request.params.configSnapshot,
			environment: request.params.environment,
		});
	const startRun = (
		request: Extract<DaemonRequest, { readonly method: 'startRun' }>,
	) =>
		Effect.gen(function* () {
			const existing = yield* options.registry.list;
			let live: RunRecord | undefined;
			for (const candidate of existing) {
				if (
					candidate.projectName !== request.params.projectName ||
					candidate.canonicalCwd !== request.params.canonicalCwd
				)
					continue;
				const refreshedServices = yield* Effect.forEach(
					candidate.services,
					(service) =>
						isOwnedByThisDaemon(candidate, service)
							? Effect.succeed(service)
							: options.serviceState.refreshServiceRecord(
									service,
									service.state === 'failed' || service.state === 'exited',
								),
				);
				const refreshed = {
					...candidate,
					services: refreshedServices,
					state: aggregateState(refreshedServices),
				};
				const orphan = refreshed.services.find(
					(service) =>
						service.state === 'orphaned' && service.process !== undefined,
				);
				if (orphan !== undefined) {
					const process = orphan.process;
					if (process === undefined)
						return yield* Effect.die(
							'An orphaned service must retain its process identity',
						);
					if (
						refreshed.services.some(
							(service, index) => service !== candidate.services[index],
						)
					)
						yield* options.registry.replace(refreshed);
					const verified = yield* options.processes.owns(process);
					return yield* new DaemonError({
						message: `Cannot start in ${candidate.projectName}: run ${candidate.runId} service ${orphan.name} PID ${process.pid} PGID ${process.processGroupId} (${verified ? 'process verified alive' : 'process not verified alive; group may be reused'}). Run \`devsess stop ${candidate.runId} --force\` to clear it.`,
					});
				}
				if (
					refreshed.services.some(
						(service, index) =>
							service.state !== candidate.services[index]?.state,
					)
				)
					yield* options.registry.replace(refreshed);
				if (refreshed.services.some((service) => isActive(service.state)))
					live = refreshed;
			}
			if (live !== undefined) return yield* growRun(live, request);
			const run: RunRecord = {
				runId: request.params.runId,
				projectName: request.params.projectName,
				canonicalCwd: request.params.canonicalCwd,
				invocationCwd: request.params.invocationCwd,
				configSnapshot: request.params.configSnapshot,
				startedAt: new Date().toISOString(),
				state: 'starting',
				daemon: options.daemonIdentity,
				services: request.params.services.map((service) => ({
					name: service.name,
					command: service.command,
					cwd: service.cwd,
					awaitPublish: service.awaitPublish,
					state: 'starting',
				})),
			};
			yield* options.registry.reserve(run);
			options.environments.set(run.runId, request.params.environment);
			return yield* spawnAll(
				run,
				new Set(run.services.map((service) => service.name)),
				request.params.environment,
			).pipe(
				Effect.tapError(() =>
					Effect.sync(() => options.environments.delete(run.runId)),
				),
			);
		}).pipe(Effect.uninterruptible);
	/** Starts a configured service in a live run on behalf of another service. Like `startRun`, it must run on the daemon's serial request worker: that is what keeps it from racing a stop or restart of the same run. */
	const addService = (request: {
		readonly runId: string;
		readonly serviceName: string;
		readonly startedBy: string;
	}) =>
		Effect.gen(function* () {
			const run = yield* options.registry.get(request.runId);
			const current = run.services.find(
				(candidate) => candidate.name === request.serviceName,
			);
			if (current?.state === 'orphaned')
				return yield* new DaemonError({
					message: `Service ${request.serviceName} in run ${run.runId} is orphaned; run \`devsess stop ${run.runId} --force\` to clear it`,
				});
			const environment = options.environments.get(run.runId);
			if (environment === undefined)
				return yield* new DaemonError({
					message: `Run ${run.runId} was started by a previous daemon; stop it and start it again.`,
				});
			const snapshot = yield* decodeRunSnapshot(run);
			const configured = Object.hasOwn(
				snapshot.project.services,
				request.serviceName,
			)
				? snapshot.project.services[request.serviceName]
				: undefined;
			if (configured === undefined)
				return yield* new DaemonError({
					message: `Service ${request.serviceName} is not configured in project ${snapshot.projectName}`,
				});
			return yield* addServices(
				run,
				[
					{
						name: request.serviceName,
						command: configured.command,
						cwd: resolveServiceCwd(configured, snapshot.projectRoot),
						awaitPublish: configured.ready === 'publish',
					},
				],
				{
					configSnapshot: run.configSnapshot,
					environment,
					startedBy: request.startedBy,
				},
			);
		}).pipe(Effect.uninterruptible);
	const spawnService = (
		run: RunRecord,
		service: RunRecord['services'][number],
		environment: Readonly<Record<string, string>>,
	) =>
		Effect.gen(function* () {
			const shell = parseShellCommand(service.command);
			const instanceId = crypto.randomUUID();
			const terminal = yield* createPty({
				command: shell[0],
				args: [...shell[1]],
				cwd: service.cwd,
				env: {
					...environment,
					DEVSESS_SOCKET: options.socketPath,
					DEVSESS_RUN_ID: run.runId,
					DEVSESS_SERVICE: service.name,
					DEVSESS_INSTANCE_ID: instanceId,
				},
				cols: 80,
				rows: 24,
			});
			const address = { runId: run.runId, serviceName: service.name };
			const drained = yield* Deferred.make<void>();
			let observedExit: ServiceExit | undefined;
			let registeredLive: LiveService | undefined;
			let exitNotified = false;
			let lifecycleReady = false;
			yield* options.output.start(address, terminal);
			terminal.onData((data) => {
				options.output.enqueue(address, terminal, data);
			});
			terminal.onExit((event) => {
				const exit: ServiceExit = {
					exitCode: event.exitCode,
					signal: event.signal,
				};
				observedExit = exit;
				Deferred.doneUnsafe(drained, Effect.void);
				const live =
					registeredLive ?? options.terminals.get(serviceKey(address));
				if (live === undefined) return;
				live.exit = exit;
				if (!lifecycleReady || exitNotified) return;
				exitNotified = true;
				options.onExited(address, exit, terminal.pid);
			});
			const captured = yield* Effect.exit(
				options.processes.captureLive(terminal.pid),
			);
			if (Exit.isFailure(captured)) {
				const failure = Exit.findErrorOption(captured);
				/** A service already gone when its identity is read still exits normally; its PTY exit event just may not have arrived yet. */
				if (
					observedExit === undefined &&
					Option.isSome(failure) &&
					failure.value.reason === 'exited'
				)
					yield* Deferred.await(drained).pipe(
						Effect.timeoutOption(`${EXIT_EVENT_TIMEOUT_MS} millis`),
					);
				if (observedExit !== undefined) {
					yield* options.output.awaitIdle(address);
					yield* options.output.close(address);
					yield* options.serviceState.replaceService(
						address,
						serviceExitCode(observedExit) === 0 ? 'exited' : 'failed',
						observedExit,
					);
					return;
				}
				yield* Effect.try({
					try: () => terminal.kill('SIGKILL'),
					catch: (cause) =>
						new DaemonError({
							message: `Could not roll back unrecorded PTY ${service.name}`,
							cause,
						}),
				}).pipe(
					Effect.catch((error) =>
						error.cause instanceof Error &&
						(error.cause as NodeJS.ErrnoException).code === 'ESRCH'
							? Effect.void
							: error,
					),
				);
				yield* options.output.close(address);
				return yield* Effect.failCause(captured.cause);
			}
			const ownership = captured.value;
			const live: LiveService = {
				instanceId,
				children: [],
				address,
				terminal,
				ownership,
				drained,
				exit: observedExit,
				lease: undefined,
			};
			registeredLive = live;
			yield* Effect.gen(function* () {
				const stored = yield* options.registry.get(run.runId);
				const services = stored.services.map((candidate) =>
					candidate.name === service.name
						? {
								...candidate,
								process: ownership.identity,
								state: 'running' as const,
							}
						: candidate,
				);
				yield* options.registry.replace({
					...stored,
					services,
					state: aggregateState(services),
				});
			}).pipe(
				Effect.catch((cause) =>
					ownership.terminate.pipe(
						Effect.tap(() =>
							Effect.sync(() => options.terminals.delete(serviceKey(address))),
						),
						Effect.andThen(Effect.fail(cause)),
					),
				),
			);
			options.terminals.set(serviceKey(address), live);
			lifecycleReady = true;
			if (observedExit !== undefined && !exitNotified) {
				exitNotified = true;
				options.onExited(address, observedExit, terminal.pid);
			}
		});
	return { startRun, addService, spawnService };
};
