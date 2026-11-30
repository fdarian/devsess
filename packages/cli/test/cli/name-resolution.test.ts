import { join } from 'node:path';
import { NodeTerminal } from '@effect/platform-node';
import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect, Exit, Layer } from 'effect';
import { FileSystem } from 'effect/FileSystem';
import { Terminal } from 'effect/Terminal';
import { chooseRun, parseSelectors } from '../../src/cli/commands/daemon';
import { chooseServices } from '../../src/cli/commands/service-selection';
import type { ConfigProject } from '../../src/cli/config';
import { resolveStart } from '../../src/cli/preset-resolution';
import type { RunRecord } from '../../src/cli/registry';
import {
	expandName,
	expandNames,
	runPresetName,
	runSelectsNames,
} from '../../src/cli/selection';
import { runTest } from '../support/run-test';
import { makeTempDir } from '../support/temp-dir';

const project: ConfigProject = {
	matcher: { type: 'path', path: '/work/alpha' },
	services: {
		engine: { command: 'bun engine', ready: 'publish' },
		web: { command: 'bun web' },
		storybook: { command: 'bun storybook' },
	},
	presets: { default: ['web'], full: ['engine', 'web'] },
};

const run = (
	runId: string,
	presetName: string,
	serviceNames: ReadonlyArray<string>,
	snapshot: RunRecord['configSnapshot'] = {
		projectName: 'alpha',
		presetName,
		projectRoot: '/work/alpha',
		project,
	},
): RunRecord => ({
	runId,
	projectName: 'alpha',
	presetName,
	canonicalCwd: '/work/alpha',
	invocationCwd: '/work/alpha',
	configSnapshot: snapshot,
	startedAt: '2026-09-23T00:00:00.000Z',
	state: 'running',
	daemon: { pid: 42, processGroupId: 42, startedAt: 'birth' },
	services: serviceNames.map((name) => ({
		name,
		command: 'sleep 60',
		cwd: '/work/alpha',
		state: 'running' as const,
	})),
});

const withTerminal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	runTest(
		effect.pipe(
			Effect.provide(
				Layer.effect(
					Terminal,
					NodeTerminal.make(() => false),
				),
			),
		),
	);

describe('expanding names', () => {
	it('treats a service as itself and a preset as its services', () => {
		expect(expandName(project, 'web')).toEqual(['web']);
		expect(expandName(project, 'full')).toEqual(['engine', 'web']);
		expect(expandName(project, 'missing')).toBeUndefined();
		expect(expandName(project, 'constructor')).toBeUndefined();
	});

	it('unions several names and fails the whole selection on an unknown one', () => {
		expect(expandNames(project, ['storybook', 'full'])).toEqual([
			'engine',
			'storybook',
			'web',
		]);
		expect(expandNames(project, ['web', 'missing'])).toBeUndefined();
	});

	it('labels a run by its sorted, deduplicated names', () => {
		expect(runPresetName(['default'])).toBe('default');
		expect(runPresetName(['web', 'engine', 'web'])).toBe('engine-web');
	});
});

describe('parsing selectors', () => {
	it.effect('splits project/name and dedupes names', () =>
		Effect.gen(function* () {
			const parsed = yield* parseSelectors({
				names: ['alpha/web', 'engine', 'web'],
			});
			expect(parsed).toEqual({ project: 'alpha', names: ['web', 'engine'] });
		}),
	);

	it.effect('rejects conflicting projects and malformed selectors', () =>
		Effect.gen(function* () {
			for (const options of [
				{ names: ['alpha/web', 'beta/web'] },
				{ names: ['alpha/web'], project: 'beta' },
				{ names: ['a/b/c'] },
				{ names: ['alpha/'] },
			]) {
				const exit = yield* Effect.exit(parseSelectors(options));
				expect(exit._tag).toBe('Failure');
			}
		}),
	);
});

describe('selecting names inside a run', () => {
	it('resolves services, the run own preset, and presets from the snapshot', () => {
		const started = run('a', 'default', ['engine', 'web']);
		expect(runSelectsNames(started, ['web'])).toEqual(['web']);
		expect(runSelectsNames(started, ['default'])).toEqual(['engine', 'web']);
		expect(runSelectsNames(started, ['full'])).toEqual(['engine', 'web']);
		expect(runSelectsNames(started, ['storybook'])).toBeUndefined();
		expect(runSelectsNames(started, ['web', 'missing'])).toBeUndefined();
	});

	it('does not claim a preset the run only partly started', () => {
		expect(runSelectsNames(run('a', 'web', ['web']), ['full'])).toBeUndefined();
	});

	it('still resolves service names for a run recorded before the config reshape', () => {
		const legacy = run('a', 'default', ['engine', 'web'], { preset: {} });
		expect(runSelectsNames(legacy, ['web'])).toEqual(['web']);
		expect(runSelectsNames(legacy, ['full'])).toBeUndefined();
	});

	it.live(
		'picks the run by a service or preset name and narrows to its services',
		() =>
			withTerminal(
				Effect.gen(function* () {
					const storybook = run('storybook-run', 'storybook', ['storybook']);
					const full = run('full-run', 'full', ['engine', 'web']);
					const byService = yield* chooseRun(
						[storybook, full],
						{ names: ['engine'] },
						'tail',
						false,
					);
					expect(byService.runId).toBe('full-run');
					const byPreset = yield* chooseRun(
						[storybook, full],
						{ names: ['alpha/storybook'] },
						'stop',
						false,
					);
					expect(byPreset.runId).toBe('storybook-run');
					const services = yield* chooseServices(
						byService,
						{ names: ['engine'] },
						'tail',
						false,
					);
					expect(services.map((service) => service.name)).toEqual(['engine']);
					const preset = yield* chooseServices(
						full,
						{ names: ['full'] },
						'restart',
						false,
					);
					expect(preset.map((service) => service.name)).toEqual([
						'engine',
						'web',
					]);
				}),
			),
	);

	it.live(
		'prefers the run started under the same name when several contain the service',
		() =>
			withTerminal(
				Effect.gen(function* () {
					const web = run('web-run', 'web', ['web']);
					const full = run('full-run', 'full', ['engine', 'web']);
					const selected = yield* chooseRun(
						[full, web],
						{ names: ['web'] },
						'stop',
						false,
					);
					expect(selected.runId).toBe('web-run');
				}),
			),
	);

	it.live('fails when no running run knows the name', () =>
		withTerminal(
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					chooseRun(
						[run('web-run', 'web', ['web'])],
						{ names: ['storybook'] },
						'stop',
						false,
					),
				);
				expect(Exit.isFailure(exit)).toBe(true);
				if (Exit.isFailure(exit))
					expect(String(Cause.squash(exit.cause))).toContain(
						'Nothing running matches storybook',
					);
			}),
		),
	);
});

describe('resolving names to start', () => {
	const writeConfig = (projects: Record<string, unknown>) =>
		Effect.gen(function* () {
			const directory = yield* makeTempDir;
			const configPath = join(directory, 'config.json');
			const fileSystem = yield* FileSystem;
			yield* fileSystem.writeFileString(
				configPath,
				JSON.stringify({ projects }),
			);
			return configPath;
		});
	const alpha = (service: string) => ({
		matcher: { type: 'path', path: process.cwd() },
		services: {
			[service]: { command: `run ${service}`, cwd: 'sub' },
			shared: { command: 'run shared', ready: 'publish' },
		},
		presets: { dev: [service] },
	});
	const never = Effect.die('explicit names never read recent runs');

	it.live(
		'starts a service, a preset, or both, resolving cwd from the project root',
		() =>
			runTest(
				Effect.gen(function* () {
					const configPath = yield* writeConfig({ alpha: alpha('web') });
					const service = yield* resolveStart(
						{ configPath, names: ['shared'] },
						false,
						never,
					);
					expect(service.presetName).toBe('shared');
					expect(service.services).toEqual([
						{
							name: 'shared',
							command: 'run shared',
							cwd: process.cwd(),
							awaitPublish: true,
						},
					]);
					const both = yield* resolveStart(
						{ configPath, names: ['dev', 'shared'] },
						false,
						never,
					);
					expect(both.presetName).toBe('dev-shared');
					expect(both.services.map((entry) => entry.name)).toEqual([
						'shared',
						'web',
					]);
					expect(both.services[1]?.cwd).toBe(join(process.cwd(), 'sub'));
				}),
			),
	);

	it.live(
		'reports an unknown name together with what the project defines',
		() =>
			runTest(
				Effect.gen(function* () {
					const configPath = yield* writeConfig({ alpha: alpha('web') });
					const exit = yield* Effect.exit(
						resolveStart({ configPath, names: ['web', 'nope'] }, false, never),
					);
					expect(Exit.isFailure(exit)).toBe(true);
					if (Exit.isFailure(exit)) {
						const message = String(Cause.squash(exit.cause));
						expect(message).toContain('No service or preset web, nope');
						expect(message).toContain('services: web, shared');
						expect(message).toContain('presets: dev');
					}
				}),
			),
	);

	it.live('needs project/name when two matched projects define the name', () =>
		runTest(
			Effect.gen(function* () {
				const configPath = yield* writeConfig({
					alpha: alpha('web'),
					beta: alpha('api'),
				});
				const ambiguous = yield* Effect.exit(
					resolveStart({ configPath, names: ['dev'] }, false, never),
				);
				expect(Exit.isFailure(ambiguous)).toBe(true);
				if (Exit.isFailure(ambiguous))
					expect(String(Cause.squash(ambiguous.cause))).toContain(
						'defined by more than one project: alpha, beta',
					);
				const qualified = yield* resolveStart(
					{ configPath, names: ['beta/dev'] },
					false,
					never,
				);
				expect(qualified.project.projectName).toBe('beta');
				expect(qualified.services.map((entry) => entry.name)).toEqual(['api']);
				const unique = yield* resolveStart(
					{ configPath, names: ['api'] },
					false,
					never,
				);
				expect(unique.project.projectName).toBe('beta');
			}),
		),
	);
});
