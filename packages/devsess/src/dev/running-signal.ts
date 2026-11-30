import { watch as fsWatch, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Deferred, Effect } from 'effect';
import { FileSystem } from 'effect/FileSystem';
import { Path } from 'effect/Path';
import { DevSessions } from '../dev-sessions';
import { awaitDaemonService } from './daemon-await';
import { publishDaemonReadiness } from './daemon-readiness';

const RUNNING_SIGNAL_FILE = '.data/running.json';

/** Path to the running-signal file for a dev-session (or sibling package) directory. */
export const runningSignalPath = (dir: string) =>
	join(dir, RUNNING_SIGNAL_FILE);

/**
 * Resolves `spec` to a directory: relative/absolute paths are resolved against
 * `fromDir`, anything else is treated as a package name and resolved via its
 * `package.json`.
 */
export const resolveSiblingDir = (spec: string, fromDir: string) => {
	if (spec.startsWith('.') || spec.startsWith('/')) {
		return resolve(fromDir, spec);
	}
	const require = createRequire(join(fromDir, 'package.json'));
	const pkgJsonPath = require.resolve(`${spec}/package.json`);
	return dirname(realpathSync(pkgJsonPath));
};

/** Atomically writes `value` as JSON to `filePath` and removes it on release. */
export const publishRunningSignal = (filePath: string, value: unknown) =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			const fs = yield* FileSystem;
			const path = yield* Path;
			const tmp = `${filePath}.tmp`;
			yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
			// Write to a temp file then rename atomically so readers never see a partial file.
			yield* fs.writeFileString(tmp, JSON.stringify(value));
			yield* fs.rename(tmp, filePath);
		}),
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem;
				yield* fs.remove(filePath).pipe(Effect.catch(() => Effect.void));
			}),
	);

/** Watches parent directory for the signal file and resolves once it can be parsed. */
export const awaitRunningSignal = <T>(
	filePath: string,
	opts: { parse: (raw: string) => T },
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem;
			const path = yield* Path;
			const dir = path.dirname(filePath);
			const filename = path.basename(filePath);

			const deferred = yield* Deferred.make<T>();

			const tryRead = Effect.gen(function* () {
				if (!(yield* fs.exists(filePath))) return false;
				const raw = yield* fs
					.readFileString(filePath)
					.pipe(Effect.catch(() => Effect.succeed(null)));
				if (raw == null) return false;
				const parsed = yield* Effect.try(() => opts.parse(raw)).pipe(
					Effect.catch(() => Effect.succeed(null)),
				);
				if (parsed == null) return false;
				yield* Deferred.succeed(deferred, parsed);
				return true;
			});

			// fsWatch throws synchronously if `dir` doesn't exist yet — e.g. a sibling
			// package's dev script has never run — so ensure it's there first.
			yield* fs.makeDirectory(dir, { recursive: true });

			yield* Effect.acquireRelease(
				Effect.sync(() =>
					// Watch parent dir — the file may not exist yet, and watching a missing file errors.
					fsWatch(dir, { recursive: false }, (eventType, eventFilename) => {
						if (eventFilename !== filename) return;
						if (eventType !== 'rename' && eventType !== 'change') return;
						Effect.runFork(tryRead);
					}),
				),
				(watcher) => Effect.sync(() => watcher.close()),
			);

			yield* tryRead;
			return yield* Deferred.await(deferred);
		}),
	);

/**
 * Publishes `value` at the running-signal file of the package in `dir` and, when
 * launched by a devsess daemon, reports it to the daemon. Both are undone when
 * the enclosing scope closes.
 */
export const publishRunningAt = (dir: string, value: unknown) =>
	Effect.gen(function* () {
		yield* publishRunningSignal(runningSignalPath(dir), value);
		yield* publishDaemonReadiness(value);
	});

/**
 * Publishes `value` at the project root's running-signal file, so a sibling package's
 * dev script can `awaitRunning` it. Removed when the enclosing scope closes.
 */
export const publishRunning = (value: unknown) =>
	Effect.gen(function* () {
		const sessions = yield* DevSessions;
		yield* publishRunningAt(sessions.dir, value);
	});

/**
 * Awaits the sibling package in `dir`. Under a devsess daemon the daemon waits
 * (and starts the service if it is configured); otherwise, or when the daemon
 * does not manage `dir`, this waits on the sibling's running-signal file.
 */
export const awaitRunningAt = <T>(dir: string) =>
	Effect.gen(function* () {
		const viaDaemon = yield* awaitDaemonService(dir);
		if (viaDaemon !== undefined) return viaDaemon.value as T;
		return yield* awaitRunningSignal<T>(runningSignalPath(dir), {
			parse: (raw) => JSON.parse(raw) as T,
		});
	});

/**
 * Awaits the running-signal file of another package in the workspace (`pkg`, resolved
 * relative to the project root the same way `resolveSiblingDir` resolves any spec).
 */
export const awaitRunning = <T>(pkg: string) =>
	Effect.gen(function* () {
		const sessions = yield* DevSessions;
		return yield* awaitRunningAt<T>(resolveSiblingDir(pkg, sessions.dir));
	});
