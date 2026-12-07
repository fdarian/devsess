import { constants, homedir } from 'node:os';
import { relative, sep } from 'node:path';
import { Config, Effect, Option } from 'effect';
import { FileSystem } from 'effect/FileSystem';
import { callDaemon } from '../client';
import { serviceExitCode } from '../exit-status';
import { captureInvocation } from '../project-matching';
import type {
	RunResponse,
	ServiceChildResponse,
	ServiceResponse,
} from '../protocol';
import {
	formatPublishedValue,
	scrubControlCharacters,
} from '../published-value';
import { isActive, isRunActive, type RunRecord } from '../registry';
import { runSelector, shortRunId } from '../run-id';
import {
	colorEnabled,
	makeStyle,
	padEnd,
	padStart,
	type Style,
	visibleLength,
} from '../style';
import {
	CommandError,
	containsPath,
	decodeRunListResponse,
	requestId,
	resolveDaemonLocation,
	write,
} from './daemon';

const elapsed = (startedAt: string, now: number) => {
	const duration = Math.max(
		0,
		Math.floor((now - Date.parse(startedAt)) / 1000),
	);
	if (!Number.isFinite(duration)) return 'unknown uptime';
	const hours = Math.floor(duration / 3600);
	const minutes = Math.floor((duration % 3600) / 60);
	return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m ${duration % 60}s`;
};

const uptime = (startedAt: string, now: number) => {
	const seconds = Math.floor((now - Date.parse(startedAt)) / 1000);
	if (!Number.isFinite(seconds)) return 'unknown';
	const days = Math.floor(seconds / 86400);
	const hours = Math.floor((seconds % 86400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes}m`;
	if (minutes > 0) return `${minutes}m`;
	return `${Math.max(0, seconds)}s`;
};

const clockTime = (startedAt: string, now: number) => {
	const date = new Date(startedAt);
	const time = date.toLocaleTimeString(undefined, {
		hour: '2-digit',
		minute: '2-digit',
	});
	if (date.toDateString() === new Date(now).toDateString()) return time;
	return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`;
};

const memoryUnits = ['B', 'KB', 'MB', 'GB', 'TB'];

// Unit and decimals are chosen from the rounded value so 1048575 B reads
// "1.0 MB" rather than "1024 KB", and 99.97 MB reads "100 MB" rather than "100.0 MB".
const formatMemory = (bytes: number) => {
	const tenths = (index: number) =>
		Math.round((bytes / 1024 ** index) * 10) / 10;
	const found = memoryUnits.findIndex((_, index) => tenths(index) < 1024);
	const index = found === -1 ? memoryUnits.length - 1 : found;
	const decimals = index === 0 || tenths(index) >= 100 ? 0 : 1;
	return `${(bytes / 1024 ** index).toFixed(decimals)} ${memoryUnits[index]}`;
};

const tildify = (path: string) => {
	const home = homedir();
	return path === home || path.startsWith(`${home}${sep}`)
		? `~${path.slice(home.length)}`
		: path;
};

const cwdWithinProject = (run: RunResponse, cwd: string) => {
	const path = relative(run.canonicalCwd, cwd);
	if (path === '..' || path.startsWith(`..${sep}`)) return tildify(cwd);
	return path;
};

const truncate = (text: string, width: number) => {
	const points = Array.from(text);
	return points.length > width
		? `${points.slice(0, Math.max(0, width - 1)).join('')}…`
		: text;
};

const signalName = (signal: number) => {
	const entry = Object.entries(constants.signals).find(
		(candidate) => candidate[1] === signal,
	);
	return entry === undefined ? `signal ${signal}` : entry[0];
};

const exitedWithoutFailure = (service: ServiceResponse) =>
	service.state === 'failed' &&
	service.exitCode === 0 &&
	service.signal === undefined;

const exitStatusText = (service: ServiceResponse) =>
	service.exitCode === undefined
		? 'unknown'
		: String(
				serviceExitCode({ exitCode: service.exitCode, signal: service.signal }),
			);

const statusLabel = (service: ServiceResponse, style: Style) => {
	switch (service.state) {
		case 'running':
			if (service.published !== undefined) return style.green('● ready');
			if (service.awaitPublish === true) return style.yellow('◐ waiting');
			return style.green('● running');
		case 'starting':
			return style.yellow('◐ starting');
		case 'stopping':
			return style.yellow('◌ stopping');
		case 'orphaned':
			return style.magenta('! orphaned');
		case 'exited':
			// A service devsess stopped records exit 0 plus the termination signal.
			if (service.signal !== undefined && service.signal > 0)
				return style.dim('○ stopped');
			return style.dim(`○ exited ${exitStatusText(service)}`);
		case 'failed':
			if (exitedWithoutFailure(service)) return style.dim('○ exited 0');
			if (service.signal !== undefined && service.signal > 0)
				return style.red(`✗ ${signalName(service.signal)}`);
			return style.red(`✗ exit ${exitStatusText(service)}`);
	}
};

const portsText = (child: ServiceChildResponse) => {
	if (child.ports === undefined) return '';
	const ports = Object.entries(child.ports);
	if (ports.length === 1) return ports.map((port) => `:${port[1]}`).join('');
	return ports
		.map((port) => `${scrubControlCharacters(port[0])} :${port[1]}`)
		.join('  ');
};

type Row =
	| {
			readonly kind: 'service';
			readonly service: ServiceResponse;
			readonly label: string;
			readonly detailPrefix: string;
	  }
	| {
			readonly kind: 'resource';
			readonly child: ServiceChildResponse;
			readonly label: string;
	  };

const treeRows = (services: ReadonlyArray<ServiceResponse>) => {
	const names = new Set(services.map((service) => service.name));
	const dependentsOf = (parent: string | undefined) =>
		services.filter((service) =>
			parent === undefined
				? service.startedBy === undefined || !names.has(service.startedBy)
				: service.startedBy === parent,
		);
	const rows: Row[] = [];
	const visited = new Set<string>();
	const visit = (service: ServiceResponse, branch: string, stem: string) => {
		visited.add(service.name);
		const resources = service.children ?? [];
		const dependents = dependentsOf(service.name).filter(
			(dependent) => !visited.has(dependent.name),
		);
		const total = resources.length + dependents.length;
		rows.push({
			kind: 'service',
			service,
			label: `${branch}${service.name}`,
			detailPrefix: `${stem}${total > 0 ? '│  ' : '   '}`,
		});
		resources.forEach((child, index) => {
			const last = index === total - 1;
			rows.push({
				kind: 'resource',
				child,
				label: `${stem}${last ? '└─ ' : '├─ '}${child.name}`,
			});
		});
		dependents.forEach((dependent, index) => {
			const last = resources.length + index === total - 1;
			visit(
				dependent,
				`${stem}${last ? '└─ ' : '├─ '}`,
				`${stem}${last ? '   ' : '│  '}`,
			);
		});
	};
	for (const root of dependentsOf(undefined)) visit(root, '', '');
	// Services in a startedBy cycle have no real root, so draw them as roots.
	for (const service of services)
		if (!visited.has(service.name)) visit(service, '', '');
	return rows;
};

export type StatusDisplay = {
	readonly verbose: boolean;
	readonly color: boolean;
	readonly columns: number | undefined;
};

const plainDisplay: StatusDisplay = {
	verbose: false,
	color: false,
	columns: undefined,
};

type Cells = {
	readonly service: string;
	readonly status: string;
	readonly up: string;
	readonly mem: string;
	readonly pid: string;
	readonly url: string;
};

const columns: ReadonlyArray<{
	readonly title: string;
	readonly key: keyof Cells;
	readonly align: 'left' | 'right';
}> = [
	{ title: 'SERVICE', key: 'service', align: 'left' },
	{ title: 'STATUS', key: 'status', align: 'left' },
	{ title: 'UP', key: 'up', align: 'right' },
	{ title: 'MEM', key: 'mem', align: 'right' },
	{ title: 'PID', key: 'pid', align: 'right' },
	{ title: 'URL', key: 'url', align: 'left' },
];

const rowCells = (row: Row, style: Style, now: number): Cells => {
	if (row.kind === 'resource')
		return {
			service: style.dim(row.label),
			status: '',
			up: '',
			mem:
				row.child.memoryBytes === undefined
					? ''
					: formatMemory(row.child.memoryBytes),
			pid: row.child.pid === undefined ? '' : style.dim(String(row.child.pid)),
			url: style.dim(portsText(row.child)),
		};
	const service = row.service;
	const active = isActive(service.state);
	return {
		service: row.label,
		status: statusLabel(service, style),
		up:
			active && service.process !== undefined
				? uptime(service.process.startedAt, now)
				: '',
		mem:
			active && service.memoryBytes !== undefined
				? formatMemory(service.memoryBytes)
				: '',
		pid:
			service.process === undefined
				? ''
				: style.dim(String(service.process.pid)),
		url:
			service.published === undefined
				? style.dim('—')
				: style.cyan(formatPublishedValue(service.published.value)),
	};
};

const renderTable = (
	run: RunResponse,
	rows: ReadonlyArray<Row>,
	style: Style,
	display: StatusDisplay,
	now: number,
) => {
	const cells = rows.map((row) => ({
		row,
		cells: rowCells(row, style, now),
	}));
	const widths = columns.map((column) =>
		Math.max(
			column.title.length,
			...cells.map((entry) => visibleLength(entry.cells[column.key])),
		),
	);
	// The last column stays unpadded so URLs never leave trailing whitespace.
	const render = (line: Cells) =>
		`  ${columns
			.map((column, index) => {
				const value = line[column.key];
				if (index === columns.length - 1) return value;
				const width = widths[index];
				if (width === undefined) throw new Error('Missing column width');
				return column.align === 'right'
					? padStart(value, width)
					: padEnd(value, width);
			})
			.join('  ')}`.trimEnd();
	const lines = [
		render({
			service: style.dim('SERVICE'),
			status: style.dim('STATUS'),
			up: style.dim('UP'),
			mem: style.dim('MEM'),
			pid: style.dim('PID'),
			url: style.dim('URL'),
		}),
	];
	for (const entry of cells) {
		lines.push(render(entry.cells));
		if (display.verbose && entry.row.kind === 'service') {
			const cwd = scrubControlCharacters(
				cwdWithinProject(run, entry.row.service.cwd),
			);
			const command = scrubControlCharacters(entry.row.service.command);
			const text = `$ ${command}${cwd === '' ? '' : `   in ${cwd}`}`;
			const indent = `  ${entry.row.detailPrefix}`;
			if (display.columns === undefined) {
				lines.push(style.dim(`${indent}${text}`));
			} else if (display.columns > indent.length) {
				// Anything shorter than indent + "…" cannot fit, so the line is dropped.
				lines.push(
					style.dim(
						`${indent}${truncate(text, display.columns - indent.length)}`,
					),
				);
			}
		}
	}
	return lines;
};

const formatFooter = (run: RunResponse, style: Style) => {
	const active = run.services.filter((service) => isActive(service.state));
	const ready = active.filter(
		(service) => service.state === 'running' && service.published !== undefined,
	);
	const orphaned = run.services.filter(
		(service) => service.state === 'orphaned',
	);
	const failed = run.services.filter(
		(service) => service.state === 'failed' && !exitedWithoutFailure(service),
	);
	// A shared host appears under every service that consumes it but is one process.
	const hostMemory = new Map<number, number>();
	for (const child of active.flatMap((service) => service.children ?? []))
		if (child.pid !== undefined && child.memoryBytes !== undefined)
			hostMemory.set(child.pid, child.memoryBytes);
	const memory = [
		...active.flatMap((service) =>
			service.memoryBytes === undefined ? [] : [service.memoryBytes],
		),
		...hostMemory.values(),
	].reduce((sum, bytes) => sum + bytes, 0);
	return [
		style.dim(
			`${run.services.length} ${run.services.length === 1 ? 'service' : 'services'}`,
		),
		style.dim(`${ready.length} ready`),
		style.dim(`${active.length - ready.length} running`),
		...(failed.length > 0 ? [style.red(`${failed.length} failed`)] : []),
		...(orphaned.length > 0
			? [style.magenta(`${orphaned.length} orphaned`)]
			: []),
		style.dim(`${formatMemory(memory)} total`),
	].join(style.dim(' · '));
};

export const formatStatus = (
	runs: ReadonlyArray<RunResponse>,
	all: boolean,
	now = Date.now(),
	currentCwd?: string,
	knownRuns: ReadonlyArray<RunRecord> = runs,
	display: StatusDisplay = plainDisplay,
) => {
	const visible = runs.filter(isRunActive);
	if (visible.length === 0) {
		const empty = 'Nothing running. See `devsess list` for available presets.';
		const finished = runs.filter((run) => !isRunActive(run));
		const local =
			currentCwd === undefined
				? []
				: finished.filter((run) => containsPath(run.canonicalCwd, currentCwd));
		const latest = (local.length > 0 ? local : finished)
			.slice()
			.sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
		if (latest === undefined) return [empty];
		return [
			empty,
			`Last run: ${latest.projectName} [${shortRunId(latest, knownRuns)}] finished (started ${elapsed(latest.startedAt, now)} ago) — ${latest.services.map((service) => `${service.name} ${service.exitCode === undefined ? 'exit unknown' : `exit ${serviceExitCode({ exitCode: service.exitCode, signal: service.signal })}`}`).join(', ')}. See: devsess tail ${runSelector(latest, knownRuns)}`,
		];
	}
	const detailed = (run: RunRecord) =>
		all ||
		currentCwd === undefined ||
		containsPath(run.canonicalCwd, currentCwd);
	const location = (run: RunRecord) =>
		visible.some(
			(other) =>
				other.runId !== run.runId &&
				other.projectName === run.projectName &&
				other.canonicalCwd !== run.canonicalCwd,
		)
			? ` — ${run.canonicalCwd}`
			: '';
	const lines = visible.flatMap((run, index) => {
		const isDetailed = detailed(run);
		const previous = visible[index - 1];
		const separator =
			previous !== undefined && (isDetailed || detailed(previous)) ? [''] : [];
		return [
			...separator,
			...(isDetailed
				? formatRun(run, now, knownRuns, display)
				: [formatRunLine(run, now, knownRuns, location(run))]),
		];
	});
	return visible.every(detailed)
		? lines
		: [
				...lines,
				'Other projects are summarized. See `devsess status -a` for details.',
			];
};

const formatRunLine = (
	run: RunRecord,
	now: number,
	knownRuns: ReadonlyArray<RunRecord>,
	location: string,
) => {
	const ready = run.services.filter(
		(service) => service.published !== undefined,
	);
	const readiness = ready.length === 0 ? '' : `, ${ready.length} ready`;
	return `${run.projectName} running [${shortRunId(run, knownRuns)}]${location} — up ${elapsed(run.startedAt, now)}, ${run.services.length} ${run.services.length === 1 ? 'service' : 'services'}${readiness}`;
};

const formatRun = (
	run: RunResponse,
	now: number,
	knownRuns: ReadonlyArray<RunRecord>,
	display: StatusDisplay,
) => {
	const style = makeStyle(display.color);
	const header = `${style.bold(run.projectName)}  ${style.dim(
		[
			shortRunId(run, knownRuns),
			tildify(run.canonicalCwd),
			`up ${uptime(run.startedAt, now)} (since ${clockTime(run.startedAt, now)})`,
		].join('  ·  '),
	)}`;
	const lines = renderTable(run, treeRows(run.services), style, display, now);
	return [header, '', ...lines, '', `  ${formatFooter(run, style)}`];
};

export const status = (options: {
	project?: string;
	all: boolean;
	verbose: boolean;
}) =>
	Effect.gen(function* () {
		const location = yield* resolveDaemonLocation;
		const fileSystem = yield* FileSystem;
		if (!(yield* fileSystem.exists(location.socketPath))) {
			yield* write(
				'Daemon is not running. See `devsess list` for available presets.',
			);
			return;
		}
		const runs = yield* callDaemon(location.socketPath, {
			version: 1,
			requestId: requestId(),
			method: 'listRuns',
			params: {},
		}).pipe(
			Effect.flatMap(decodeRunListResponse),
			Effect.catchTag('DaemonClientError', (error) =>
				error.kind === 'unreachable' &&
				error.cause instanceof Error &&
				'code' in error.cause &&
				(error.cause.code === 'ENOENT' || error.cause.code === 'ECONNREFUSED')
					? write(
							'Daemon is not running. See `devsess list` for available presets.',
						).pipe(Effect.as(undefined))
					: new CommandError({
							message:
								error.kind === 'connect-failed'
									? error.message
									: `Daemon is not responding at ${location.socketPath}`,
							cause: error,
						}),
			),
		);
		if (runs === undefined) return;
		const visible =
			options.project === undefined
				? runs
				: runs.filter((run) => run.projectName === options.project);
		const forcedColor = yield* Config.String('FORCE_COLOR').pipe(Config.option);
		const disabledColor = yield* Config.String('NO_COLOR').pipe(Config.option);
		const invocation = yield* captureInvocation(process.cwd());
		yield* Effect.forEach(
			formatStatus(
				visible,
				options.all || options.project !== undefined,
				Date.now(),
				invocation.canonicalCwd,
				runs,
				{
					verbose: options.verbose,
					color: colorEnabled({
						forceColor: Option.getOrUndefined(forcedColor),
						noColor: Option.getOrUndefined(disabledColor),
						isTerminal: process.stdout.isTTY === true,
					}),
					columns: process.stdout.columns,
				},
			),
			write,
			{
				discard: true,
			},
		);
	});
