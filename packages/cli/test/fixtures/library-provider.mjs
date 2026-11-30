// Spawned by the daemon in tests: a dev script built on the real `devsess` workspace build.
import { NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';
import { DevSessions, publishRunning } from '../../../devsess/dist/index.js';

const program = Effect.gen(function* () {
	yield* publishRunning({ url: 'http://provider.test:4000' });
	yield* Effect.never;
});

Effect.runPromise(
	Effect.scoped(program).pipe(
		Effect.provide(DevSessions.layerAt(process.cwd())),
		Effect.provide(NodeServices.layer),
	),
);
