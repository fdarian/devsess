import { Data, Effect, Schema } from 'effect';
import {
	type DaemonRequestError,
	readDaemonIdentity,
	sendDaemonRequest,
} from './daemon-client';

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
 * A daemon that predates `awaitService` fails to decode the request and answers
 * with the schema error, which lists every method it accepts. That list is the
 * only signal: the error carries no code, and a current daemon's list contains
 * `awaitService`.
 */
const isUnknownMethodResponse = (error: DaemonRequestError) =>
	error.message.startsWith(
		'Expected { readonly "version": 1, readonly "method": ',
	) && !error.message.includes('"method": "awaitService"');

/**
 * Asks the daemon that spawned this process to wait for the service in `dir`.
 * Resolves to `undefined` when there is no daemon identity, the daemon does
 * not manage that directory, or it is too old to know `awaitService`, so the
 * caller can fall back to the file signal.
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
		).pipe(
			Effect.catchIf(isUnknownMethodResponse, () =>
				Effect.succeed({ _tag: 'notConfigured' as const }),
			),
			Effect.flatMap(Schema.decodeUnknownEffect(AwaitServiceResult)),
		);
		return result._tag === 'published' ? result : undefined;
	}).pipe(
		Effect.mapError(
			(cause) => new AwaitRunningError({ message: cause.message, cause }),
		),
	);
