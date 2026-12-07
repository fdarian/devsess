import { describe, expect, it } from '@effect/vitest';
import { makeAnsiStripper } from '../../src/cli/ansi';
import { formatStatus } from '../../src/cli/commands/status';
import type { RunResponse } from '../../src/cli/protocol';
import type { RunRecord } from '../../src/cli/registry';
import { colorEnabled } from '../../src/cli/style';

const run = (
	runId: string,
	projectName: string,
	state: RunRecord['state'],
): RunRecord => ({
	runId,
	projectName,
	canonicalCwd: `/work/${projectName}`,
	invocationCwd: `/work/${projectName}`,
	configSnapshot: {},
	startedAt: '2026-09-12T00:00:00.000Z',
	state,
	daemon: {
		pid: 2,
		processGroupId: 2,
		startedAt: '2026-09-12T00:00:00.000Z',
	},
	services: [
		{
			name: 'web',
			command: 'bun run dev',
			cwd: `/work/${projectName}`,
			state,
		},
	],
});

const startedAt = '2026-09-12T00:00:00.000Z';
const now = Date.parse('2026-09-12T01:00:00.000Z');

/** The table's service rows, without header, footer or blank lines. */
const statusRows = (record: RunRecord) =>
	formatStatus([record], false, now).slice(3, -2);

describe('CLI status formatting', () => {
	it('shows checkout paths for same-named active runs', () => {
		const local = run('first-run', 'nisi', 'running');
		const remote = {
			...run('second-run', 'nisi', 'running'),
			canonicalCwd: '/work/nisi-other',
		};
		const lines = formatStatus([local, remote], true);
		expect(lines[0]).toMatch(
			/^nisi {2}first-ru {2}· {2}\/work\/nisi {2}· {2}up /,
		);
		expect(lines).toContainEqual(
			expect.stringMatching(
				/^nisi {2}second-r {2}· {2}\/work\/nisi-other {2}· {2}up /,
			),
		);
		const summary = formatStatus(
			[local, remote],
			false,
			Date.now(),
			'/work/nisi',
		);
		expect(
			summary.some((line) => line.includes('— /work/nisi-other — up')),
		).toBe(true);
	});
	it('shows unambiguous short IDs across active and finished runs', () => {
		const current = run(
			'c585f251-a000-0000-0000-000000000000',
			'mockingbird',
			'running',
		);
		const old = run('c585f251-b000-0000-0000-000000000000', 'other', 'exited');
		expect(formatStatus([current, old], false)[0]).toMatch(
			/^mockingbird {2}c585f251-a {2}· /,
		);
		const all = formatStatus([current, old], true, Date.now(), undefined, [
			current,
			old,
		]);
		expect(all[0]).toMatch(/^mockingbird {2}c585f251-a {2}· /);
		expect(all).not.toContain('other [');
		const onlyFinished = formatStatus([old], false, Date.now(), '/work/other', [
			current,
			old,
		]);
		expect(onlyFinished[1]).toContain('Last run: other [c585f251-b]');
		expect(onlyFinished[1]).toContain('devsess tail c585f251-b');
	});
	it('renders published URLs, named URLs, and compact JSON while leaving unpublished services unchanged', () => {
		const current = run('ready-run', 'oagent', 'running');
		const web = current.services[0];
		if (web === undefined) return expect.fail('Missing service fixture');
		const publishedAt = '2026-09-23T00:00:00.000Z';
		const visible: RunRecord = {
			...current,
			services: [
				{
					...web,
					process: { pid: 123, processGroupId: 123, startedAt },
					published: { value: { url: 'http://localhost:5173' }, publishedAt },
				},
				{
					...web,
					name: 'api',
					published: {
						value: {
							urls: {
								app: 'http://localhost:5173',
								api: 'http://localhost:3000',
							},
						},
						publishedAt,
					},
				},
				{
					...web,
					name: 'worker',
					published: { value: { detail: 'x'.repeat(200) }, publishedAt },
				},
				{ ...web, name: 'db' },
			],
		};
		const lines = formatStatus([visible], false, now);
		expect(lines[3]).toBe(
			'  web      ● ready    1h 0m       123  http://localhost:5173',
		);
		expect(lines[4]).toBe(
			'  api      ● ready                     app=http://localhost:5173, api=http://localhost:3000',
		);
		expect(lines[5]).toMatch(/^ {2}worker\s+● ready\s+\{"detail":"x+…$/);
		expect(lines[6]).toBe('  db       ● running                   —');
	});
	it('omits exited runs and an empty elsewhere group', () => {
		const current = run('current', 'devsess', 'running');
		const exited = run('exited', 'old-project', 'exited');

		const lines = formatStatus([current, exited], false, now);
		expect(lines[0]).toMatch(
			/^devsess {2}current {2}· {2}\/work\/devsess {2}· {2}up 1h 0m \(since .+\)$/,
		);
		expect(lines.slice(1)).toEqual([
			'',
			'  SERVICE  STATUS     UP  MEM  PID  URL',
			'  web      ● running                —',
			'',
			'  1 service · 0 ready · 1 running · 0 B total',
		]);
	});

	it('prefixes the start time with its date when the run did not start today', () => {
		const current = run('current', 'devsess', 'running');
		const next = Date.parse('2026-09-14T00:00:00.000Z');
		const date = new Date(startedAt);
		const since = `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
		expect(formatStatus([current], false, next)[0]).toMatch(
			new RegExp(
				`up 2d 0h \\(since ${since.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)$`,
			),
		);
	});

	it('shows active runs across projects', () => {
		const current = run('current', 'devsess', 'running');
		const elsewhere = run('elsewhere', 'other-project', 'orphaned');

		expect(formatStatus([current, elsewhere], false, now)).toContainEqual(
			expect.stringMatching(/^other-project {2}elsewher {2}· /),
		);
	});

	it('keeps the last-run summary in --all mode when nothing is active', () => {
		const finished = {
			...run('finished', 'oagent', 'exited'),
			state: 'running' as const,
		};
		expect(
			formatStatus(
				[finished],
				false,
				Date.parse('2026-09-12T00:02:00.000Z'),
				'/work/oagent',
			),
		).toEqual([
			'Nothing running. See `devsess list` for available presets.',
			'Last run: oagent [finished] finished (started 2m 0s ago) — web exit unknown. See: devsess tail finished',
		]);
		expect(formatStatus([], true)).toEqual([
			'Nothing running. See `devsess list` for available presets.',
		]);
		expect(
			formatStatus(
				[finished],
				true,
				Date.parse('2026-09-12T00:02:00.000Z'),
				'/work/oagent',
			),
		).toEqual([
			'Nothing running. See `devsess list` for available presets.',
			'Last run: oagent [finished] finished (started 2m 0s ago) — web exit unknown. See: devsess tail finished',
		]);
	});

	it('prefers the latest finished run in the current project and labels legacy failed/zero records correctly', () => {
		const elsewhere = {
			...run('newer', 'other', 'failed'),
			startedAt: '2026-09-12T00:01:00.000Z',
		};
		const local = {
			...run('local', 'oagent', 'failed'),
			services: [
				{
					name: 'web',
					command: 'bun dev',
					cwd: '/work/oagent',
					state: 'failed' as const,
					exitCode: 0,
				},
			],
		};
		expect(
			formatStatus(
				[elsewhere, local],
				false,
				Date.parse('2026-09-12T00:02:00.000Z'),
				'/work/oagent',
			)[1],
		).toContain('Last run: oagent [local]');
		const web = local.services[0];
		if (web === undefined) return expect.fail('Missing service fixture');
		const live = (service: RunRecord['services'][number]) => ({
			...run('live', 'oagent', 'running'),
			services: [service, { ...web, name: 'db', state: 'running' as const }],
		});
		const firstRow = (record: RunRecord) => statusRows(record).slice(0, 1);
		expect(firstRow(live({ ...web, state: 'failed' }))).toEqual([
			'  web      ○ exited 0                —',
		]);
		expect(firstRow(live({ ...web, state: 'failed', exitCode: 7 }))).toEqual([
			'  web      ✗ exit 7                 —',
		]);
		expect(
			firstRow(live({ ...web, state: 'failed', exitCode: 143, signal: 15 })),
		).toEqual(['  web      ✗ SIGTERM                —']);
		expect(firstRow(live({ ...web, state: 'failed', signal: 9 }))).toEqual([
			'  web      ✗ SIGKILL                —',
		]);
	});

	it('renders unknown exit status explicitly', () => {
		const web = run('r', 'oagent', 'running').services[0];
		if (web === undefined) return expect.fail('Missing service fixture');
		const current = {
			...run('live', 'oagent', 'running'),
			services: [
				{ ...web, state: 'exited' as const, exitStatus: 'unknown' as const },
				{ ...web, name: 'db', state: 'running' as const },
			],
		};
		expect(statusRows(current)[0]).toContain('○ exited unknown');
	});

	it('builds a tree from startedBy with resources before dependent services', () => {
		const base = run('tree-run', 'oagent', 'running').services[0];
		if (base === undefined) return expect.fail('Missing service fixture');
		const process = (pid: number) => ({
			pid,
			processGroupId: pid,
			startedAt,
		});
		const publishedAt = '2026-09-12T00:00:30.000Z';
		const tree: RunResponse = {
			...run('tree-run', 'oagent', 'running'),
			services: [
				{
					...base,
					name: 'web',
					process: process(101),
					memoryBytes: 250 * 1024 ** 2,
					published: { value: { url: 'http://localhost:3000' }, publishedAt },
					children: [{ name: 'postgres', ports: { db: 5432 } }],
				},
				{
					...base,
					name: 'api',
					startedBy: 'web',
					process: process(102),
					memoryBytes: 90 * 1024 ** 2,
					children: [{ name: 'redis', ports: { cache: 6379, queue: 6380 } }],
				},
				{
					...base,
					name: 'auth',
					startedBy: 'api',
					process: process(103),
					memoryBytes: 512 * 1024,
				},
				{ ...base, name: 'orphan-dep', startedBy: 'gone' },
			],
		};
		expect(statusRows(tree)).toEqual([
			'  web          ● ready    1h 0m   250 MB  101  http://localhost:3000',
			'  ├─ postgres                                  :5432',
			'  └─ api       ● running  1h 0m  90.0 MB  102  —',
			'     ├─ redis                                  cache :6379  queue :6380',
			'     └─ auth   ● running  1h 0m   512 KB  103  —',
			'  orphan-dep   ● running                       —',
		]);
		expect(formatStatus([tree], false, now).at(-1)).toBe(
			'  4 services · 1 ready · 3 running · 341 MB total',
		);
	});

	it('shows memory and pid on child rows and counts a shared host once in the footer', () => {
		const base = run('host-run', 'oagent', 'running').services[0];
		if (base === undefined) return expect.fail('Missing service fixture');
		const process = (pid: number) => ({
			pid,
			processGroupId: pid,
			startedAt,
		});
		const postgres = {
			name: 'postgres',
			ports: { sql: 5432 },
			pid: 900,
			memoryBytes: 100 * 1024 ** 2,
		};
		const hosted: RunResponse = {
			...run('host-run', 'oagent', 'running'),
			services: [
				{
					...base,
					name: 'web',
					process: process(101),
					memoryBytes: 50 * 1024 ** 2,
					children: [postgres],
				},
				{
					...base,
					name: 'api',
					process: process(102),
					memoryBytes: 30 * 1024 ** 2,
					children: [postgres, { name: 'redis', ports: { cache: 6379 } }],
				},
			],
		};
		expect(statusRows(hosted)).toEqual([
			'  web          ● running  1h 0m  50.0 MB  101  —',
			'  └─ postgres                     100 MB  900  :5432',
			'  api          ● running  1h 0m  30.0 MB  102  —',
			'  ├─ postgres                     100 MB  900  :5432',
			'  └─ redis                                     :6379',
		]);
		expect(formatStatus([hosted], false, now).at(-1)).toBe(
			'  2 services · 0 ready · 2 running · 180 MB total',
		);
	});

	it('marks a running service that awaits publication as waiting', () => {
		const base = run('wait-run', 'oagent', 'running').services[0];
		if (base === undefined) return expect.fail('Missing service fixture');
		const waiting = {
			...run('wait-run', 'oagent', 'running'),
			services: [{ ...base, awaitPublish: true }],
		};
		expect(statusRows(waiting)).toEqual([
			'  web      ◐ waiting                —',
		]);
	});

	it('adds the command and project-relative cwd under each service with --verbose', () => {
		const base = run('verbose-run', 'oagent', 'running').services[0];
		if (base === undefined) return expect.fail('Missing service fixture');
		const verbose: RunRecord = {
			...run('verbose-run', 'oagent', 'running'),
			services: [
				{ ...base, name: 'web', cwd: '/work/oagent/apps/web' },
				{
					...base,
					name: 'api',
					cwd: '/work/oagent',
					command: 'bun run dev --local web',
					startedBy: 'web',
				},
				{ ...base, name: 'tool', cwd: '/elsewhere/tool' },
			],
		};
		const lines = formatStatus([verbose], false, now, undefined, undefined, {
			verbose: true,
			color: false,
			columns: undefined,
		});
		expect(lines.slice(3, -2)).toEqual([
			'  web      ● running                —',
			'  │  $ bun run dev   in apps/web',
			'  └─ api   ● running                —',
			'        $ bun run dev --local web',
			'  tool     ● running                —',
			'     $ bun run dev   in /elsewhere/tool',
		]);
		expect(lines.at(-1)).toBe('  3 services · 0 ready · 3 running · 0 B total');
		const narrow = formatStatus([verbose], false, now, undefined, undefined, {
			verbose: true,
			color: false,
			columns: 20,
		});
		expect(narrow[4]).toBe('  │  $ bun run dev …');
		expect(narrow[4]).toHaveLength(20);
	});

	it('resolves color from the terminal, NO_COLOR and FORCE_COLOR', () => {
		const resolve = (
			forceColor: string | undefined,
			noColor: string | undefined,
			isTerminal: boolean,
		) => colorEnabled({ forceColor, noColor, isTerminal });
		expect(resolve(undefined, undefined, true)).toBe(true);
		expect(resolve(undefined, undefined, false)).toBe(false);
		expect(resolve(undefined, '1', true)).toBe(false);
		expect(resolve('1', undefined, false)).toBe(true);
		expect(resolve('', undefined, false)).toBe(false);
		expect(resolve('', undefined, true)).toBe(true);
		expect(resolve(undefined, '', true)).toBe(true);
		expect(resolve('0', undefined, true)).toBe(false);
		expect(resolve('false', undefined, true)).toBe(false);
		expect(resolve('0', '1', true)).toBe(false);
	});

	it('colors statuses only when color is enabled', () => {
		const current = run('color-run', 'oagent', 'running');
		const plain = formatStatus([current], false, now).join('\n');
		const colored = formatStatus([current], false, now, undefined, undefined, {
			verbose: false,
			color: true,
			columns: undefined,
		}).join('\n');
		expect(plain).not.toContain('\x1b[');
		expect(colored).toContain('\x1b[32m● running\x1b[0m');
		expect(makeAnsiStripper()(colored)).toBe(plain);
	});

	it('details the current project and summarizes other running projects', () => {
		const local = run('local-run', 'oagent', 'running');
		const other = run('other-run', 'mockingbird', 'running');
		const lines = formatStatus([local, other], false, now, '/work/oagent');
		expect(lines[0]).toMatch(/^oagent {2}local-ru {2}· /);
		expect(lines.slice(-2)).toEqual([
			'mockingbird running [other-ru] — up 1h 0m, 1 service',
			'Other projects are summarized. See `devsess status -a` for details.',
		]);
		expect(
			formatStatus([local, other], true, now, '/work/oagent').filter((line) =>
				line.startsWith('mockingbird'),
			),
		).toEqual([expect.stringMatching(/^mockingbird {2}other-ru {2}· /)]);
		const finished = run('finished-project-run', 'finished-project', 'exited');
		const allActive = formatStatus(
			[local, other, finished],
			true,
			now,
			'/work/oagent',
		).join('\n');
		expect(allActive).toContain('oagent  local-ru');
		expect(allActive).toContain('mockingbird  other-ru');
		expect(allActive).not.toContain('finished-project');
		expect(allActive).not.toContain('Other projects are summarized');
	});

	it('shows service PID and exit code independently of the aggregate state', () => {
		const current = run('active-session', 'oagent', 'running');
		const visible: RunRecord = {
			...current,
			services: [
				{
					name: 'web',
					command: 'bun run dev',
					cwd: '/work/oagent',
					state: 'running',
					process: { pid: 123, processGroupId: 123, startedAt },
				},
				{
					name: 'worker',
					command: 'bun worker',
					cwd: '/work/oagent',
					state: 'exited',
					exitCode: 7,
				},
			],
		};
		expect(statusRows(visible)).toEqual([
			'  web      ● running   1h 0m       123  —',
			'  worker   ○ exited 7                   —',
		]);
	});

	it('draws services caught in a startedBy cycle', () => {
		const base = run('cycle-run', 'oagent', 'running').services[0];
		if (base === undefined) return expect.fail('Missing service fixture');
		const cyclic = {
			...run('cycle-run', 'oagent', 'running'),
			services: [
				{ ...base, name: 'a', startedBy: 'b' },
				{ ...base, name: 'b', startedBy: 'a' },
				{ ...base, name: 'self', startedBy: 'self' },
				{ ...base, name: 'root' },
			],
		};
		expect(statusRows(cyclic).map((row) => row.slice(0, 11).trimEnd())).toEqual(
			['  root', '  a', '  └─ b', '  self'],
		);
	});

	it('renders a service stopped by devsess as stopped, not as an exit code', () => {
		const web = run('r', 'oagent', 'running').services[0];
		if (web === undefined) return expect.fail('Missing service fixture');
		const stopped = {
			...run('live', 'oagent', 'running'),
			services: [
				{ ...web, state: 'exited' as const, exitCode: 0, signal: 15 },
				{ ...web, name: 'db', state: 'running' as const },
			],
		};
		expect(statusRows(stopped)[0]).toBe(
			'  web      ○ stopped                —',
		);
	});

	it('scrubs control characters and truncates by code point in verbose mode', () => {
		const base = run('v', 'oagent', 'running').services[0];
		if (base === undefined) return expect.fail('Missing service fixture');
		const multiline = {
			...run('v', 'oagent', 'running'),
			services: [
				{ ...base, command: 'echo one\ntwo\x1b[31m', cwd: '/work/oagent/a\nb' },
				{
					...base,
					name: 'emoji',
					command: '😀😀😀😀😀😀😀😀😀😀',
					children: [{ name: 'db', ports: { 'x\ny': 1, z: 2 } }],
				},
			],
		};
		const display = (columns: number | undefined) => ({
			verbose: true,
			color: false,
			columns,
		});
		const lines = formatStatus(
			[multiline],
			false,
			now,
			undefined,
			undefined,
			display(undefined),
		);
		expect(lines).toContain('     $ echo one two [31m   in a b');
		expect(lines).toContainEqual(expect.stringContaining('x y :1  z :2'));
		const narrow = formatStatus(
			[multiline],
			false,
			now,
			undefined,
			undefined,
			display(12),
		);
		const emoji = narrow.find((line) => line.includes('😀'));
		expect(emoji).toBe('  │  $ 😀😀😀😀…');
		expect(Array.from(emoji ?? '')).toHaveLength(12);
		const tiny = formatStatus(
			[multiline],
			false,
			now,
			undefined,
			undefined,
			display(5),
		);
		expect(tiny.every((line) => !line.includes('$ '))).toBe(true);
	});

	it('styles each footer part and counts orphaned services', () => {
		const base = run('f', 'oagent', 'running').services[0];
		if (base === undefined) return expect.fail('Missing service fixture');
		const mixed = {
			...run('f', 'oagent', 'running'),
			services: [
				{
					...base,
					name: 'a',
					published: { value: { url: 'u' }, publishedAt: startedAt },
				},
				{ ...base, name: 'b', state: 'starting' as const },
				{ ...base, name: 'c', state: 'failed' as const, exitCode: 2 },
				{ ...base, name: 'd', state: 'orphaned' as const },
				{ ...base, name: 'e', memoryBytes: 1048575 },
			],
		};
		const lines = formatStatus([mixed], false, now, undefined, undefined, {
			verbose: false,
			color: true,
			columns: undefined,
		});
		const footer = lines.at(-1) ?? '';
		expect(footer).toContain(
			'\x1b[31m1 failed\x1b[0m\x1b[2m · \x1b[0m\x1b[35m1 orphaned\x1b[0m',
		);
		expect(makeAnsiStripper()(footer)).toBe(
			'  5 services · 1 ready · 2 running · 1 failed · 1 orphaned · 1.0 MB total',
		);
		const sized = (memoryBytes: number) =>
			formatStatus(
				[{ ...mixed, services: [{ ...base, memoryBytes }] }],
				false,
				now,
			).at(-1);
		expect(sized(99.97 * 1024 ** 2)).toContain('100 MB total');
		expect(sized(1023.96 * 1024)).toContain('1.0 MB total');
	});

	it('separates consecutive detailed runs and following summaries with a blank line', () => {
		const first = run('first-run', 'one', 'running');
		const second = run('second-run', 'two', 'running');
		const third = run('third-run', 'three', 'running');
		const lines = formatStatus([first, second, third], false, now, '/work/one');
		const summaries = lines.filter((line) => line.includes(' running ['));
		expect(summaries).toHaveLength(2);
		expect(lines.indexOf(summaries[0] ?? '') - 1).toBeGreaterThan(0);
		expect(lines[lines.indexOf(summaries[0] ?? '') - 1]).toBe('');
		expect(lines[lines.indexOf(summaries[1] ?? '') - 1]).toBe(summaries[0]);
		const all = formatStatus([first, second], true, now);
		expect(all.filter((line) => line === '')).toHaveLength(5);
		expect(
			all[all.indexOf('  1 service · 0 ready · 1 running · 0 B total') + 1],
		).toBe('');
	});
});
