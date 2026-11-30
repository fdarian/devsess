// Spawned by the daemon in tests: awaits the sibling `provider` through the real `devsess` build
// and records what it received in `consumer-result.json` next to itself.
import { writeFileSync } from 'node:fs';
import { NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';
import { awaitRunning, DevSessions } from '../../../devsess/dist/index.js';

const program = Effect.gen(function* () {
	const value = yield* awaitRunning('../provider');
	writeFileSync('consumer-result.json', JSON.stringify({ value }));
	// Effect.never does not keep Node alive under runPromise; without a handle the process exits 0.
	setInterval(() => {}, 60_000);
	yield* Effect.never;
});

Effect.runPromise(
	Effect.scoped(program).pipe(
		Effect.provide(DevSessions.layerAt(process.cwd())),
		Effect.provide(NodeServices.layer),
	),
);
