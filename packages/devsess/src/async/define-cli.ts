import { Effect, type Scope } from 'effect';
import type { FileSystem } from 'effect/FileSystem';
import type { Path } from 'effect/Path';
import type { ChildProcessSpawner } from 'effect/process/ChildProcessSpawner';
import {
	awaitRunningAt,
	publishRunningAt,
	resolveSiblingDir,
} from '../dev/running-signal';
import { getStickyPort, getStickyPortOf } from '../dev/sticky-port';
import { runManagedSubprocess } from '../dev/subprocess';
import { DevSessions } from '../dev-sessions';
import type { DevPlatform } from './platform';
import { type CommandConfig, runDevCli } from './run-dev-cli';
import { type DevSession, toAsyncSession } from './session';

/** Promise-returning mirror of the Effect core's free functions (`getStickyPort`, `getStickyPortOf`, `runManagedSubprocess`, `publishRunning`, `awaitRunning`), bundled into a single per-run context. */
type AsyncRunContext = {
	session: () => Promise<DevSession>;
	getStickyPort: (options?: { name?: string }) => Promise<number>;
	getStickyPortOf: (
		pkg: string,
		options?: { name?: string },
	) => Promise<number>;
	runManagedSubprocess: (
		...args: Parameters<typeof runManagedSubprocess>
	) => Promise<Effect.Success<ReturnType<typeof runManagedSubprocess>>>;
	publishRunning: (data: unknown) => Promise<void>;
	awaitRunning: <T>(pkg: string) => Promise<T>;
};

export const defineDevCli = (config: {
	name: string;
	dir: string;
	options?: CommandConfig;
	platform: DevPlatform;
	run: (
		ctx: AsyncRunContext,
		opts: Record<string, unknown>,
	) => Promise<void> | void;
}): ((argv: string[]) => void) =>
	runDevCli({
		name: config.name,
		dir: config.dir,
		options: config.options,
		platform: config.platform,
		makeHandler: (opts) =>
			Effect.gen(function* () {
				const sessions = yield* DevSessions;
				const session = yield* Effect.cached(sessions.getLatestOrCreate);

				// Capture the process-lifetime context (the Scope opened by `runDevCli`'s
				// outer `Effect.scoped`, plus DevSessions | FileSystem | Path | ChildProcessSpawner).
				// Running each ctx helper with this captured context — instead of a fresh,
				// transient `Effect.runPromise` per call — attaches its scoped resources
				// (managed subprocess, running-signal file) to that process-lifetime scope,
				// so they only release when the CLI process ends, not right after the Promise settles.
				const services = yield* Effect.context<
					DevSessions | FileSystem | Path | ChildProcessSpawner | Scope.Scope
				>();

				const ctx: AsyncRunContext = {
					session: () =>
						Effect.runPromiseWith(services)(session).then(toAsyncSession),
					getStickyPort: (options) =>
						Effect.runPromiseWith(services)(
							Effect.flatMap(session, (resolved) =>
								getStickyPort(resolved, options),
							),
						),
					getStickyPortOf: (pkg, options) =>
						Effect.runPromiseWith(services)(getStickyPortOf(pkg, options)),
					runManagedSubprocess: (...args) =>
						Effect.runPromiseWith(services)(runManagedSubprocess(...args)),
					publishRunning: (data) =>
						Effect.runPromiseWith(services)(publishRunningAt(config.dir, data)),
					awaitRunning: <T>(pkg: string) =>
						Effect.runPromiseWith(services)(
							awaitRunningAt<T>(resolveSiblingDir(pkg, config.dir)),
						),
				};

				yield* Effect.promise(() => Promise.resolve(config.run(ctx, opts)));
			}),
	});
