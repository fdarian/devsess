import type { Socket } from 'node:net';
import { type Deferred, Effect } from 'effect';
import type { FileSystem } from 'effect/FileSystem';
import type { Path } from 'effect/Path';
import type { IPty } from 'node-pty';
import { type ServiceExit, UNKNOWN_EXIT_CODE } from './exit-status';
import type { LogAddress } from './logs';
import type {
	LiveProcessOwnership,
	ProcessesService,
	ProcessIdentity,
} from './processes';
import type { ServiceChild } from './protocol';
import {
	isActive,
	type RegistryService,
	type RunRecord,
	refreshService,
	type ServiceRecord,
	type ServiceState,
} from './registry';
import { TERMINATION_TERM_SIGNAL } from './termination';

export type LiveChild = ServiceChild & {
	/** Start time of the process that held `pid` when it was reported; a mismatch later means the pid was reused. */
	startedAt?: string;
};

export type LiveService = {
	readonly instanceId: string;
	children: Array<LiveChild>;
	readonly terminal: IPty;
	readonly address: LogAddress;
	readonly ownership: LiveProcessOwnership;
	/** Resolved by the PTY's exit event, which node-pty only emits once the master socket has closed, i.e. after every byte the service wrote reached `onData`. */
	readonly drained: Deferred.Deferred<void>;
	exit: ServiceExit | undefined;
	lease:
		| { readonly id: string; readonly socket: Socket | undefined }
		| undefined;
};

export const serviceKey = (address: LogAddress) =>
	`${address.runId}:${address.serviceName}`;

export const aggregateState = (
	services: ReadonlyArray<ServiceRecord>,
): ServiceState => {
	if (services.some((service) => service.state === 'starting'))
		return 'starting';
	if (services.some((service) => service.state === 'stopping'))
		return 'stopping';
	if (services.some((service) => service.state === 'failed')) return 'failed';
	if (services.some((service) => service.state === 'orphaned'))
		return 'orphaned';
	if (services.every((service) => service.state === 'exited')) return 'exited';
	return 'running';
};

export const orphanRemedy = (
	run: RunRecord,
	service: ServiceRecord,
	processGroupId: number,
) =>
	`Service ${service.name} in run ${run.runId} (${run.projectName}) has an unverified process group ${processGroupId}. Run \`kill -TERM -${processGroupId}\` manually, or run \`devsess stop --force\` to terminate it and unblock the run.`;

export const stoppedExit = (
	live: LiveService | undefined,
	terminationSignal?: number,
): ServiceExit =>
	live === undefined || live.exit === undefined
		? {
				exitCode: 0,
				signal:
					terminationSignal === undefined
						? TERMINATION_TERM_SIGNAL
						: terminationSignal,
			}
		: live.exit;

export const completedExit = (
	service: ServiceRecord,
): ServiceExit | undefined => {
	if (service.state !== 'exited' && service.state !== 'failed')
		return undefined;
	if (service.exitCode !== undefined)
		return { exitCode: service.exitCode, signal: service.signal };
	return { exitCode: UNKNOWN_EXIT_CODE };
};

export type ServiceStateApi = {
	readonly replaceService: (
		address: LogAddress,
		state: ServiceState,
		exit?: ServiceExit,
		expectedPid?: number,
	) => Effect.Effect<RunRecord | undefined, unknown, FileSystem | Path>;
	readonly refreshServiceRecord: (
		service: ServiceRecord,
		verifyOwnership: boolean,
	) => Effect.Effect<ServiceRecord, unknown, FileSystem | Path>;
	readonly reconcile: Effect.Effect<void, unknown, FileSystem | Path>;
};

export const makeServiceState = (options: {
	readonly registry: RegistryService;
	readonly processes: ProcessesService;
}): ServiceStateApi => {
	const replaceService = (
		address: LogAddress,
		state: ServiceState,
		exit?: ServiceExit,
		expectedPid?: number,
	) => {
		const completionStatus =
			state === 'exited' || state === 'failed'
				? ('unknown' as const)
				: undefined;
		return options.registry.get(address.runId).pipe(
			Effect.flatMap((run) => {
				if (
					expectedPid !== undefined &&
					run.services.find((service) => service.name === address.serviceName)
						?.process?.pid !== expectedPid
				)
					return Effect.succeed(undefined);
				const services = run.services.map((service) =>
					service.name === address.serviceName
						? exit === undefined
							? {
									...service,
									state,
									exitStatus: completionStatus,
									published: isActive(state) ? service.published : undefined,
								}
							: {
									...service,
									state,
									published: isActive(state) ? service.published : undefined,
									exitCode: exit.exitCode,
									signal: exit.signal,
									exitStatus: undefined,
								}
						: service,
				);
				return options.registry.replace({
					...run,
					services,
					state: aggregateState(services),
				});
			}),
		);
	};
	/** `ps` can fail under load; an unverified owner is treated as not owned, and the ps-free group probe then decides alive or dead. */
	const ownsOrUnverified = (identity: ProcessIdentity) =>
		options.processes
			.owns(identity)
			.pipe(
				Effect.catchTag('ProcessError', (error) =>
					Effect.logWarning(
						`Could not verify process ${identity.pid}; falling back to its process group: ${error.message}`,
					).pipe(Effect.as(false)),
				),
			);
	const refreshServiceRecord = (
		service: ServiceRecord,
		verifyOwnership: boolean,
	) => {
		if (service.state === 'exited' || service.state === 'failed') {
			if (service.process === undefined) return Effect.succeed(service);
			return ownsOrUnverified(service.process).pipe(
				Effect.map((owned) =>
					owned
						? { ...service, state: 'orphaned' as const, published: undefined }
						: service,
				),
			);
		}
		if (service.process === undefined)
			return Effect.succeed(refreshService(service, 'missing'));
		const process = service.process;
		if (!verifyOwnership)
			return options.processes
				.groupAlive(process.processGroupId)
				.pipe(
					Effect.map((alive) =>
						refreshService(service, alive ? 'alive' : 'dead'),
					),
				);
		return ownsOrUnverified(process).pipe(
			Effect.flatMap((owned) =>
				owned
					? Effect.succeed(refreshService(service, 'owned'))
					: options.processes
							.groupAlive(process.processGroupId)
							.pipe(
								Effect.map((alive) =>
									refreshService(service, alive ? 'alive' : 'dead'),
								),
							),
			),
		);
	};
	const reconcileRuns = () =>
		options.registry.list.pipe(
			Effect.flatMap((runs) =>
				Effect.forEach(runs, (run) => {
					return Effect.forEach(run.services, (service) =>
						refreshServiceRecord(service, true),
					).pipe(
						Effect.flatMap((services) => {
							if (
								services.every(
									(service, index) => service === run.services[index],
								)
							)
								return Effect.void;
							return options.registry
								.replace({
									...run,
									services,
									state: aggregateState(services),
								})
								.pipe(Effect.asVoid);
						}),
					);
				}),
			),
		);
	const reconcile = reconcileRuns();
	return {
		replaceService,
		refreshServiceRecord,
		reconcile,
	};
};
