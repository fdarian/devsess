import { Data, Effect, Schema } from 'effect';
import { readDaemonIdentity, sendDaemonRequest } from './daemon-client';

/** The daemon refused or could not complete an `awaitRunning`; `message` is the daemon's own explanation where it gave one. */
export class AwaitRunningError extends Data.TaggedError('AwaitRunningError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

const AwaitServiceResult = Schema.Union([
	Schema.Struct({ _tag: Schema.Literal('published'), value: Schema.Json }),
	Schema.Struct({ _tag: Schema.Literal('notConfigured') }),
]);

/**
 * Asks the daemon that spawned this process to wait for the service in `dir`.
 * Resolves to `undefined` when there is no daemon identity or the daemon does
 * not manage that directory, so the caller can fall back to the file signal.
 */
export const awaitDaemonService = (dir: string) =>
	Effect.gen(function* () {
		const identity = yield* readDaemonIdentity;
		if (identity === undefined) return undefined;
		const result = yield* sendDaemonRequest(
			identity,
			{
				version: 1,
				requestId: crypto.randomUUID(),
				method: 'awaitService',
				params: {
					runId: identity.runId,
					service: identity.service,
					...(identity.instanceId === undefined
						? {}
						: { instanceId: identity.instanceId }),
					dir,
				},
			},
			'none',
		).pipe(Effect.flatMap(Schema.decodeUnknownEffect(AwaitServiceResult)));
		return result._tag === 'published' ? result : undefined;
	}).pipe(
		Effect.mapError(
			(cause) => new AwaitRunningError({ message: cause.message, cause }),
		),
	);
