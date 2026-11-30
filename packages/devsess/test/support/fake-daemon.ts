import { createServer, type Server, type Socket } from 'node:net';
import { Effect } from 'effect';
import { vi } from 'vitest';

export type DaemonRequest = {
	readonly version: number;
	readonly requestId: string;
	readonly method: string;
	readonly params: {
		readonly runId: string;
		readonly service: string;
		readonly instanceId?: string;
		readonly dir?: string;
		readonly value?: unknown;
	};
};

/** Listens on a unix socket and hands the first line of each connection to `onRequest`. */
export const serve = (
	socketPath: string,
	onRequest: (request: DaemonRequest, socket: Socket) => void,
) =>
	Effect.acquireRelease(
		Effect.tryPromise({
			try: () =>
				new Promise<Server>((resolve, reject) => {
					const server = createServer((socket) => {
						let input = '';
						socket.on('data', (chunk) => {
							input += chunk.toString();
							const boundary = input.indexOf('\n');
							if (boundary === -1) return;
							onRequest(
								JSON.parse(input.slice(0, boundary)) as DaemonRequest,
								socket,
							);
						});
					});
					server.once('error', reject);
					server.listen(socketPath, () => resolve(server));
				}),
			catch: (cause) => new Error('Could not open test socket', { cause }),
		}),
		(server) => Effect.sync(() => server.close()),
	);

export const respond = (socket: Socket, request: DaemonRequest, body: object) =>
	socket.end(
		`${JSON.stringify({ version: 1, requestId: request.requestId, ...body })}\n`,
	);

/** Stubs the env a service spawned by a daemon would see; undo with `vi.unstubAllEnvs()`. */
export const daemonEnvironment = (socketPath: string) => {
	vi.stubEnv('DEVSESS_SOCKET', socketPath);
	vi.stubEnv('DEVSESS_RUN_ID', 'run-123');
	vi.stubEnv('DEVSESS_SERVICE', 'web');
	vi.stubEnv('DEVSESS_INSTANCE_ID', 'instance');
};
