import { describe, expect, it } from 'vitest';
import { containsPath } from '../../src/cli/commands/daemon';
import { startRunParams } from '../../src/cli/commands/start';

const project = {
	projectName: 'monorepo',
	projectRoot: '/work/monorepo',
	project: {
		matcher: { type: 'path' as const, path: '/work/monorepo' },
		services: {
			web: { command: 'dev', cwd: 'apps/web' },
			engine: { command: 'dev', cwd: 'services/engine' },
		},
		presets: {},
	},
};

const paramsFrom = (invocationCwd: string) =>
	startRunParams(
		{
			invocation: { invocationCwd, canonicalCwd: invocationCwd },
			project,
			services: [],
		},
		'run',
		{},
	);

describe('run identity', () => {
	it('keys a run on the project root, whichever directory start ran in', () => {
		const fromWeb = paramsFrom('/work/monorepo/apps/web');
		const fromEngine = paramsFrom('/work/monorepo/services/engine');
		expect(fromWeb.canonicalCwd).toBe('/work/monorepo');
		expect(fromEngine.canonicalCwd).toBe(fromWeb.canonicalCwd);
		expect(fromWeb.invocationCwd).toBe('/work/monorepo/apps/web');
		expect(fromEngine.invocationCwd).toBe('/work/monorepo/services/engine');
	});

	it('selects the run from every directory inside the project', () => {
		const run = paramsFrom('/work/monorepo/apps/web');
		for (const cwd of [
			'/work/monorepo',
			'/work/monorepo/apps/web',
			'/work/monorepo/services/engine',
		])
			expect(containsPath(run.canonicalCwd, cwd)).toBe(true);
		expect(containsPath(run.canonicalCwd, '/work/other')).toBe(false);
	});
});
