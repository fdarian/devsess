import { Cause, Effect, Exit, Queue, Runtime } from 'effect';
import { callDaemon } from '../client';
import { serviceExitCode } from '../exit-status';
import { resolveStart } from '../preset-resolution';
import type { DaemonRequest } from '../protocol';
import { formatPublishedValue } from '../published-value';
import { isRunActive, type RunRecord, type ServiceRecord } from '../registry';
import { serviceSelector, shortRunId } from '../run-id';
import { openDaemonStream } from '../terminal';
import type { CommandOptions } from './daemon';
import {
	CommandError,
	decodeRunListResponse,
	decodeRunResponse,
	ensureDaemon,
	requestId,
	resolveDaemonLocation,
	write,
} from './daemon';

class StartCommandError extends CommandError {
	override readonly [Runtime.errorReported] = false;
}

export const recentOutput = (
	socketPath: string,
	run: RunRecord,
	service: ServiceRecord,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const stream = yield* openDaemonStream({
				socketPath,
				request: {
					version: 1,
					requestId: requestId(),
					method: 'tail',
					params: { runId: run.runId, serviceName: service.name },
				},
			});
			let text = '';
			while (true) {
				const frame = yield* Queue.take(stream.frames);
				if (frame._tag === 'output') {
					if (frame.value.event === 'exit') break;
					if (frame.value.event === 'end') break;
					text = `${text}${frame.value.data}`.slice(-16000);
				} else if (frame._tag === 'error') return yield* frame.error;
				else if (frame._tag === 'closed')
					return yield* new CommandError({
						message: 'Log stream closed before exit',
					});
				else if (!frame.value.ok)
					return yield* new CommandError({
						message:
							frame.value.error === undefined
								? 'Daemon rejected tail request'
								: frame.value.error,
					});
			}
			return text
				.split(/\r?\n/)
				.filter((line) => line.length > 0)
				.slice(-10);
		}),
	).pipe(Effect.timeout('2 seconds'));

const observedRun = (socketPath: string, runId: string) =>
	callDaemon(socketPath, {
		version: 1,
		requestId: requestId(),
		method: 'getRun',
		params: { runId },
	}).pipe(Effect.flatMap(decodeRunResponse));

export const watchStart = (
	socketPath: string,
	initial: RunRecord,
	awaited: ReadonlySet<string> | undefined,
	selected?: ReadonlySet<string>,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const deadline = Date.now() + 2000;
			const warningDeadline = Date.now() + 15000;
			const seen = new Set<string>();
			const runs = yield* callDaemon(socketPath, {
				version: 1,
				requestId: requestId(),
				method: 'listRuns',
				params: {},
			}).pipe(Effect.flatMap(decodeRunListResponse));
			let run = yield* observedRun(socketPath, initial.runId);
			let warned = false;
			while (true) {
				for (const service of run.services) {
					if (
						service.published === undefined ||
						seen.has(service.name) ||
						(selected !== undefined && !selected.has(service.name))
					)
						continue;
					seen.add(service.name);
					yield* write(
						`${service.name} ready → ${formatPublishedValue(service.published.value)}`,
					);
				}
				if (awaited === undefined) {
					if (Date.now() >= deadline || !isRunActive(run))
						return { run, runs, seen };
				} else {
					const pending = [...awaited].filter((name) => !seen.has(name));
					if (
						pending.length === 0 ||
						pending.some((name) =>
							run.services.some(
								(service) => service.name === name && isFinished(service),
							),
						)
					)
						return { run, runs, seen };
					if (!warned && Date.now() >= warningDeadline) {
						warned = true;
						yield* Effect.sync(() =>
							process.stderr.write(
								`Still waiting for readiness: ${pending.join(', ')}\n${pending.map((name) => `  devsess tail ${serviceSelector(run, runs, name)}`).join('\n')}\n`,
							),
						);
					}
				}
				yield* Effect.sleep('500 millis');
				run = yield* observedRun(socketPath, run.runId);
			}
		}),
	).pipe(
		Effect.onInterrupt(() =>
			awaited === undefined
				? Effect.void
				: write(
						'Stopped waiting; services keep running. See `devsess status`.',
					),
		),
	);

const isFinished = (service: ServiceRecord) =>
	service.state === 'exited' || service.state === 'failed';
export const unpublishedExits = (
	run: RunRecord,
	awaited: ReadonlySet<string>,
	seen: ReadonlySet<string>,
) =>
	run.services.filter(
		(service) =>
			awaited.has(service.name) &&
			!seen.has(service.name) &&
			isFinished(service),
	);
export const isFailure = (service: ServiceRecord) =>
	isFinished(service) &&
	(service.state === 'failed' ||
		service.exitCode !== 0 ||
		(service.signal !== undefined && service.signal > 0));

export const formatStartFailure = (
	run: RunRecord,
	service: ServiceRecord,
	lines: ReadonlyArray<string>,
	runs: ReadonlyArray<RunRecord> = [run],
) =>
	`${service.name}: ${service.state}${service.exitCode === undefined ? ' (exit status unknown)' : ` (exit ${serviceExitCode({ exitCode: service.exitCode, signal: service.signal })})`}\n${lines.map((line) => `    ${line}`).join('\n')}\n  See: devsess tail ${serviceSelector(run, runs, service.name)}`;

const clientEnvironment = () =>
	Object.fromEntries(
		Object.entries(process.env).flatMap((entry) => {
			const key = entry[0];
			const value = entry[1];
			return value === undefined || key === undefined ? [] : [[key, value]];
		}),
	);

/** A run is identified by its project and project root, so every directory of a project joins the same run. `canonicalCwd` carries the root; `invocationCwd` stays the directory the command was run from. */
export const startRunParams = (
	resolved: Pick<
		Effect.Success<ReturnType<typeof resolveStart>>,
		'invocation' | 'project' | 'services'
	>,
	runId: string,
	environment: Readonly<Record<string, string>>,
): Extract<DaemonRequest, { readonly method: 'startRun' }>['params'] => ({
	runId,
	projectName: resolved.project.projectName,
	canonicalCwd: resolved.project.projectRoot,
	invocationCwd: resolved.invocation.invocationCwd,
	configSnapshot: {
		projectName: resolved.project.projectName,
		projectRoot: resolved.project.projectRoot,
		project: resolved.project.project,
	},
	environment,
	services: resolved.services,
});

const recentRuns = Effect.gen(function* () {
	const location = yield* resolveDaemonLocation;
	yield* ensureDaemon(location);
	return yield* callDaemon(location.socketPath, {
		version: 1,
		requestId: requestId(),
		method: 'listRuns',
		params: {},
	}).pipe(Effect.flatMap(decodeRunListResponse));
});

/** Starts the named services and presets after capturing the client environment at this boundary. */
export const start = (options: CommandOptions, interactive: boolean) =>
	Effect.gen(function* () {
		const resolved = yield* resolveStart(options, interactive, recentRuns);
		const projectName = resolved.project.projectName;
		const location = yield* resolveDaemonLocation;
		yield* ensureDaemon(location);
		const request: DaemonRequest = {
			version: 1,
			requestId: requestId(),
			method: 'startRun',
			params: startRunParams(resolved, requestId(), clientEnvironment()),
		};
		const run = yield* callDaemon(location.socketPath, request).pipe(
			Effect.mapError(
				(error) =>
					new StartCommandError({
						message:
							error.responseError === undefined
								? error.message
								: error.responseError,
					}),
			),
			Effect.tapError((error) =>
				Effect.sync(() => process.stderr.write(`${error.message}\n`)),
			),
			Effect.flatMap(decodeRunResponse),
		);
		const publishers = resolved.services
			.filter((service) => service.awaitPublish)
			.map((service) => service.name);
		const requested = new Set(resolved.services.map((service) => service.name));
		const awaited = publishers.length > 0 ? new Set(publishers) : undefined;
		if (awaited !== undefined)
			yield* write(
				`Waiting for ${[...awaited].join(', ')} to publish readiness…`,
			);
		const watched = yield* watchStart(
			location.socketPath,
			run,
			awaited,
			requested,
		);
		const observed = watched.run;
		const requestedServices = observed.services.filter((service) =>
			requested.has(service.name),
		);
		const exited = requestedServices.filter(isFinished);
		const report = yield* Effect.forEach(exited, (service) =>
			Effect.gen(function* () {
				const output = yield* Effect.exit(
					recentOutput(location.socketPath, observed, service),
				);
				const lines = Exit.isSuccess(output)
					? output.value
					: [`Output unavailable: ${String(Cause.squash(output.cause))}`];
				return formatStartFailure(observed, service, lines, watched.runs);
			}),
		);
		const summary = report.join('\n  ');
		const missingReadiness =
			awaited !== undefined &&
			unpublishedExits(observed, awaited, watched.seen).length > 0;
		if (
			missingReadiness ||
			(awaited === undefined &&
				requestedServices.length > 0 &&
				requestedServices.every(isFailure))
		)
			return yield* new CommandError({
				message: `Run ${observed.projectName} [${shortRunId(observed, watched.runs)}] failed shortly after start:\n  ${summary}`,
			});
		yield* write(
			`Started ${[...requested].join(', ')} in ${projectName}: ${run.runId}`,
		);
		if (report.length > 0)
			yield* Effect.sync(() =>
				process.stderr.write(
					`Service exited shortly after start:\n  ${summary}\n`,
				),
			);
	});
