import { Deferred, Effect, type Schema } from 'effect';
import { FileSystem } from 'effect/FileSystem';
import type { Path } from 'effect/Path';
import type { Scope } from 'effect/Scope';
import { DaemonError } from './daemon-errors';
import type { AwaitServiceResult, DaemonRequest } from './protocol';
import type { ObservableRegistry, RunRecord } from './registry';
import type { RunStart } from './run-start';
import { decodeRunSnapshot, resolveServiceCwd } from './selection';
import { type LiveService, serviceKey } from './service-state';

type AwaitServiceParams = Extract<
	DaemonRequest,
	{ readonly method: 'awaitService' }
>['params'];

type PublishedValue = typeof Schema.Json.Type;

type PendingWait = {
	readonly runId: string;
	readonly waiter: string;
	readonly provider: string;
	/** Set once the provider has been started, so a stale `exited` record from before that does not fail the wait. */
	armed: boolean;
	readonly settled: Deferred.Deferred<PublishedValue, DaemonError>;
};

const isStartingOrRunning = (state: RunRecord['services'][number]['state']) =>
	state === 'starting' || state === 'running';

export const makeAwaitService = (options: {
	readonly registry: ObservableRegistry;
	readonly terminals: Map<string, LiveService>;
	readonly runStart: Pick<RunStart, 'addService'>;
}) => {
	/** Each entry is an edge of the wait graph: `waiter` is blocked on `provider`. */
	const pending = new Set<PendingWait>();

	const settle = (
		wait: PendingWait,
		outcome: Effect.Effect<PublishedValue, DaemonError>,
	) => {
		if (!pending.delete(wait)) return;
		Deferred.doneUnsafe(wait.settled, outcome);
	};

	const evaluate = (wait: PendingWait, run: RunRecord) => {
		const waiter = run.services.find((service) => service.name === wait.waiter);
		if (waiter === undefined || !isStartingOrRunning(waiter.state))
			return settle(
				wait,
				new DaemonError({
					message: `Service ${wait.waiter} exited while waiting for ${wait.provider}`,
				}),
			);
		if (!wait.armed) return;
		const provider = run.services.find(
			(service) => service.name === wait.provider,
		);
		if (provider?.state === 'running' && provider.published !== undefined)
			return settle(wait, Effect.succeed(provider.published.value));
		if (provider !== undefined && isStartingOrRunning(provider.state)) return;
		settle(
			wait,
			new DaemonError({
				message: `Service ${wait.provider} exited before publishing`,
			}),
		);
	};

	options.registry.subscribe((run) => {
		for (const wait of [...pending]) {
			if (wait.runId === run.runId) evaluate(wait, run);
		}
	});

	/** The waits that, together with `added`, form a cycle: `added.provider` leads back to `added.waiter`. */
	const findCycle = (added: PendingWait) => {
		const visited = new Set<string>();
		const search = (
			service: string,
			path: ReadonlyArray<PendingWait>,
		): ReadonlyArray<PendingWait> | undefined => {
			if (service === added.waiter) return path;
			if (visited.has(service)) return undefined;
			visited.add(service);
			for (const wait of pending) {
				if (
					wait === added ||
					wait.runId !== added.runId ||
					wait.waiter !== service
				)
					continue;
				const found = search(wait.provider, [...path, wait]);
				if (found !== undefined) return found;
			}
			return undefined;
		};
		const path = search(added.provider, []);
		return path === undefined ? undefined : [added, ...path];
	};

	const realPathOrMissing = (fileSystem: FileSystem, path: string) =>
		fileSystem
			.realPath(path)
			.pipe(
				Effect.catch((error) =>
					error.reason._tag === 'NotFound' ? Effect.succeed(undefined) : error,
				),
			);

	/** The publishing service whose working directory is `dir`; `undefined` when no configured service has it. */
	const resolveProvider = (run: RunRecord, dir: string) =>
		Effect.gen(function* () {
			const fileSystem = yield* FileSystem;
			const snapshot = yield* decodeRunSnapshot(run);
			const real = yield* realPathOrMissing(fileSystem, dir);
			if (real === undefined) return undefined;
			const matches: Array<string> = [];
			for (const name of Object.keys(snapshot.project.services)) {
				const service = snapshot.project.services[name];
				if (service === undefined) continue;
				const cwd = yield* realPathOrMissing(
					fileSystem,
					resolveServiceCwd(service, snapshot.projectRoot),
				);
				if (cwd === real) matches.push(name);
			}
			if (matches.length === 0) return undefined;
			const publishers = matches.filter(
				(name) => snapshot.project.services[name]?.ready === 'publish',
			);
			if (publishers.length === 0)
				return yield* new DaemonError({
					message: `${matches.join(', ')} ${matches.length === 1 ? 'is' : 'are'} configured for ${dir} but ${matches.length === 1 ? 'does' : 'do'} not set \`ready: "publish"\`, so awaitRunning cannot wait for ${matches.length === 1 ? 'it' : 'them'}`,
				});
			const [provider] = publishers;
			if (publishers.length > 1 || provider === undefined)
				return yield* new DaemonError({
					message: `${dir} is the working directory of several publishing services (${publishers.join(', ')}), so awaitRunning cannot tell which one to wait for`,
				});
			return provider;
		});

	const requireLiveCaller = (run: RunRecord, params: AwaitServiceParams) =>
		Effect.gen(function* () {
			const caller = run.services.find(
				(service) => service.name === params.service,
			);
			const live = options.terminals.get(
				serviceKey({ runId: run.runId, serviceName: params.service }),
			);
			if (
				caller === undefined ||
				caller.state !== 'running' ||
				live === undefined ||
				live.exit !== undefined ||
				(params.instanceId !== undefined &&
					params.instanceId !== live.instanceId)
			)
				return yield* new DaemonError({
					message: `Service ${params.service} in run ${run.runId} is not live`,
				});
		});

	/** Held open until the provider publishes, so it must not run on the daemon's serial request worker. */
	const awaitService = (
		params: AwaitServiceParams,
	): Effect.Effect<AwaitServiceResult, unknown, FileSystem | Path | Scope> =>
		Effect.gen(function* () {
			const run = yield* options.registry
				.get(params.runId)
				.pipe(
					Effect.catchTag(
						'devsess/cli/RunNotFound',
						() =>
							new DaemonError({ message: `Run ${params.runId} was not found` }),
					),
				);
			yield* requireLiveCaller(run, params);
			const provider = yield* resolveProvider(run, params.dir);
			if (provider === undefined) return { _tag: 'notConfigured' as const };
			const record = run.services.find((service) => service.name === provider);
			if (record?.state === 'running' && record.published !== undefined)
				return { _tag: 'published' as const, value: record.published.value };
			if (record?.state === 'stopping')
				return yield* new DaemonError({
					message: `Service ${provider} is stopping, so ${params.service} cannot wait for it`,
				});
			const wait: PendingWait = {
				runId: run.runId,
				waiter: params.service,
				provider,
				armed: false,
				settled: yield* Deferred.make<PublishedValue, DaemonError>(),
			};
			pending.add(wait);
			return yield* Effect.gen(function* () {
				const cycle = findCycle(wait);
				if (cycle !== undefined) {
					const first = cycle[0];
					const error = new DaemonError({
						message: `dependency cycle: ${[...cycle.map((edge) => edge.waiter), first?.waiter].join(' -> ')}`,
					});
					for (const edge of cycle) settle(edge, error);
				} else {
					if (record === undefined || !isStartingOrRunning(record.state))
						yield* options.runStart.addService({
							runId: run.runId,
							serviceName: provider,
							startedBy: params.service,
						});
					wait.armed = true;
					evaluate(wait, yield* options.registry.get(run.runId));
				}
				const value = yield* Deferred.await(wait.settled);
				return { _tag: 'published' as const, value };
			}).pipe(Effect.ensuring(Effect.sync(() => pending.delete(wait))));
		});

	return { awaitService };
};
