import { createConnection } from 'node:net';
import { Config, ConfigProvider, Data, Effect, Option, Schema } from 'effect';
import { readSocketLine } from '../socket-line';

// The daemon serves requests one at a time, so a readiness report can queue
// behind slow ones (e.g. `devsess start` polling the run list while it waits).
const RESPONSE_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

const DaemonResponse = Schema.fromJsonString(
	Schema.Struct({
		version: Schema.Literal(1),
		requestId: Schema.NonEmptyString,
		ok: Schema.Boolean,
		result: Schema.optional(Schema.Unknown),
		error: Schema.optional(Schema.String),
	}),
);

export class DaemonRequestError extends Data.TaggedError('DaemonRequestError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

const describeCause = (cause: unknown) =>
	cause instanceof Error ? cause.message : String(cause);

type ServiceIdentity = {
	readonly socketPath: string;
	readonly runId: string;
	readonly service: string;
	readonly instanceId?: string;
};

export const readDaemonIdentity = Effect.gen(function* () {
	const provider = ConfigProvider.fromEnv();
	const read = (key: string) =>
		Config.String(key)
			.pipe(Config.option)
			.parse(provider)
			.pipe(Effect.map(Option.getOrUndefined));
	const socketPath = yield* read('DEVSESS_SOCKET');
	const runId = yield* read('DEVSESS_RUN_ID');
	const service = yield* read('DEVSESS_SERVICE');
	const instanceId = yield* read('DEVSESS_INSTANCE_ID');
	if (socketPath === undefined || runId === undefined || service === undefined)
		return undefined;
	return {
		socketPath,
		runId,
		service,
		...(instanceId === undefined ? {} : { instanceId }),
	};
});

export const sendDaemonRequest = (
	identity: ServiceIdentity,
	request: {
		readonly version: 1;
		readonly requestId: string;
		readonly method: string;
		readonly params: Readonly<Record<string, unknown>>;
	},
	timeoutMs: number | 'none' = RESPONSE_TIMEOUT_MS,
) =>
	Effect.tryPromise({
		try: (signal) =>
			new Promise<string>((resolve, reject) => {
				const socket = createConnection(identity.socketPath);
				let settled = false;
				const finish = (complete: () => void) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal.removeEventListener('abort', aborted);
					socket.destroy();
					complete();
				};
				const timer =
					timeoutMs === 'none'
						? undefined
						: setTimeout(
								() =>
									finish(() => reject(new Error('Daemon request timed out'))),
								timeoutMs,
							);
				const aborted = () =>
					finish(() => reject(new Error('Daemon request interrupted')));
				signal.addEventListener('abort', aborted);
				socket.once('connect', () =>
					socket.write(`${JSON.stringify(request)}\n`),
				);
				readSocketLine(socket, MAX_RESPONSE_BYTES).then(
					(line) => finish(() => resolve(line)),
					(cause) => finish(() => reject(cause)),
				);
			}),
		catch: (cause) =>
			new DaemonRequestError({
				message: `Could not send request to daemon: ${describeCause(cause)}`,
				cause,
			}),
	}).pipe(
		Effect.flatMap((line) =>
			Schema.decodeUnknownEffect(DaemonResponse)(line).pipe(
				Effect.mapError(
					(cause) =>
						new DaemonRequestError({
							message: `Daemon sent an unreadable response: ${describeCause(cause)}`,
							cause,
						}),
				),
			),
		),
		Effect.flatMap((response) => {
			if (response.requestId !== request.requestId)
				return new DaemonRequestError({
					message: 'Daemon response did not match the request',
				});
			if (!response.ok)
				return new DaemonRequestError({
					message: response.error ?? 'Daemon did not acknowledge request',
				});
			return Effect.succeed(response.result);
		}),
	);
