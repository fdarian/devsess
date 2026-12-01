import { createConnection } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { Effect, Schema } from 'effect';
import devsessPackageJson from '../../package.json' with { type: 'json' };
import {
	type DaemonRequest,
	DaemonResponse,
	PROTOCOL_VERSION,
} from './protocol';
import { DEFAULT_DAEMON_REQUEST_TIMEOUT_MS } from './termination';

export class DaemonClientError extends Schema.TaggedError<DaemonClientError>()(
	'DaemonClientError',
	{
		message: Schema.String,
		cause: Schema.optional(Schema.Defect()),
		kind: Schema.optional(
			Schema.Union([
				Schema.Literal('unreachable'),
				Schema.Literal('connect-failed'),
				Schema.Literal('unresponsive'),
				Schema.Literal('timeout'),
				Schema.Literal('invalid-response'),
				Schema.Literal('incompatible'),
				Schema.Literal('rejected'),
			]),
		),
		responseError: Schema.optional(Schema.String),
		/** The errno of a `connect-failed` error, e.g. EACCES. */
		code: Schema.optional(Schema.String),
	},
) {}

/** Only these mean nothing is listening; any other connect error says something is wrong with the endpoint itself. */
const NOT_RUNNING_ERRNOS = new Set(['ENOENT', 'ECONNREFUSED']);

const errnoCode = (cause: unknown) =>
	cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
		? cause.code
		: undefined;

const connectError = (socketPath: string, cause: unknown) => {
	const code = errnoCode(cause);
	if (code !== undefined && NOT_RUNNING_ERRNOS.has(code))
		return new DaemonClientError({
			message: `Could not contact daemon at ${socketPath}`,
			cause,
			kind: 'unreachable',
		});
	const reason =
		code !== undefined
			? code
			: cause instanceof Error
				? cause.message
				: String(cause);
	return new DaemonClientError({
		message: `Could not connect to daemon at ${socketPath}: ${reason}`,
		cause,
		kind: 'connect-failed',
		code,
	});
};

/** The endpoint accepted the connection and then hung up, unlike ENOENT/ECONNREFUSED where nothing is listening. */
class ConnectionClosedError extends Error {}

/** The daemon accepted the connection but did not reply in time: busy, not gone, so it must not be mistaken for an unreachable endpoint. */
class RequestTimeoutError extends Error {}

const decodeResponse = Schema.decodeUnknownEffect(
	Schema.fromJsonString(DaemonResponse),
);

const exchange = (
	socketPath: string,
	request: DaemonRequest,
	timeoutMs: number,
) =>
	Effect.tryPromise({
		try: () =>
			new Promise<string>((resolve, reject) => {
				const socket = createConnection(socketPath);
				let input = '';
				const decoder = new StringDecoder('utf8');
				let settled = false;
				const finish = (result: () => void) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					socket.destroy();
					result();
				};
				const timer = setTimeout(
					() =>
						finish(() =>
							reject(
								new RequestTimeoutError(
									`Timed out contacting daemon at ${socketPath}`,
								),
							),
						),
					timeoutMs,
				);
				socket.once('connect', () =>
					socket.write(`${JSON.stringify(request)}\n`),
				);
				socket.on('data', (chunk) => {
					input += decoder.write(chunk);
					const boundary = input.indexOf('\n');
					if (boundary === -1) return;
					finish(() => resolve(input.slice(0, boundary)));
				});
				socket.once('close', () =>
					finish(() =>
						reject(
							new ConnectionClosedError(
								'Daemon closed the connection before replying',
							),
						),
					),
				);
				socket.once('error', (cause) => finish(() => reject(cause)));
			}),
		catch: (cause) =>
			cause instanceof ConnectionClosedError
				? new DaemonClientError({
						message: `Could not contact daemon at ${socketPath}`,
						cause,
						kind: 'unresponsive',
					})
				: cause instanceof RequestTimeoutError
					? new DaemonClientError({
							message: `Could not contact daemon at ${socketPath}`,
							cause,
							kind: 'timeout',
						})
					: connectError(socketPath, cause),
	}).pipe(
		Effect.flatMap((raw) =>
			decodeResponse(raw).pipe(
				Effect.mapError(
					(cause) =>
						new DaemonClientError({
							message: 'Daemon returned an invalid response',
							cause,
							kind: 'invalid-response',
						}),
				),
			),
		),
		Effect.flatMap((response) => {
			if (response.version !== PROTOCOL_VERSION) {
				return new DaemonClientError({
					message: `Daemon protocol version ${response.version} is incompatible`,
					kind: 'incompatible',
				});
			}
			if (response.requestId !== request.requestId) {
				return new DaemonClientError({
					message: 'Daemon response ID did not match',
					kind: 'invalid-response',
				});
			}
			if (!response.ok) {
				if (response.error === undefined) {
					return new DaemonClientError({
						message: 'Daemon rejected the request without an error',
						kind: 'rejected',
					});
				}
				return new DaemonClientError({
					message: response.error,
					kind: 'rejected',
					responseError: response.error,
				});
			}
			return Effect.succeed(response.result);
		}),
	);

const decodeDaemonVersion = Schema.decodeUnknownEffect(
	Schema.Struct({ packageVersion: Schema.NonEmptyString }),
);

/**
 * A daemon from another release can reject a request whose shape changed, or
 * answer one this CLI cannot decode, and the daemon sends no error code for
 * either. When that happens and the daemon's release differs from this CLI's,
 * the mismatch is the useful thing to report, not the schema error.
 */
const withStaleDaemonHint = (
	socketPath: string,
	request: DaemonRequest,
	error: DaemonClientError,
) => {
	if (
		request.method === 'info' ||
		(error.kind !== 'rejected' && error.kind !== 'invalid-response')
	)
		return error;
	return exchange(
		socketPath,
		{
			version: PROTOCOL_VERSION,
			requestId: crypto.randomUUID(),
			method: 'info',
			params: {},
		},
		DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
	).pipe(
		Effect.flatMap(decodeDaemonVersion),
		Effect.map((info) => info.packageVersion),
		Effect.catch(() => Effect.succeed(undefined)),
		Effect.flatMap((daemonVersion) => {
			if (
				daemonVersion === undefined ||
				daemonVersion === devsessPackageJson.version
			)
				return Effect.fail(error);
			const message = `The running daemon is v${daemonVersion} but this CLI is v${devsessPackageJson.version}. Run \`devsess daemon restart\`.`;
			return Effect.fail(
				new DaemonClientError({
					message,
					cause: error,
					kind: error.kind,
					responseError:
						error.responseError === undefined ? undefined : message,
				}),
			);
		}),
	);
};

export const callDaemon = (
	socketPath: string,
	request: DaemonRequest,
	timeoutMs = DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
) =>
	exchange(socketPath, request, timeoutMs).pipe(
		Effect.catchTag('DaemonClientError', (error) =>
			withStaleDaemonHint(socketPath, request, error),
		),
	);
