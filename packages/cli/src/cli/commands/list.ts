import { Effect, Option } from 'effect';
import { callDaemon } from '../client';
import {
	type PresetResolutionOptions,
	type ResolvedPresetCandidates,
	resolvePresetCandidates,
	toServices,
} from '../preset-resolution';
import { PROTOCOL_VERSION } from '../protocol';
import { isActive, type RunRecord } from '../registry';
import {
	decodeRunListResponse,
	requestId,
	resolveDaemonLocation,
	write,
} from './daemon';

const reachableRuns = (socketPath: string) =>
	callDaemon(socketPath, {
		version: PROTOCOL_VERSION,
		requestId: requestId(),
		method: 'listRuns',
		params: {},
	}).pipe(
		Effect.flatMap(decodeRunListResponse),
		Effect.map(Option.some),
		Effect.catch(() => Effect.succeed(Option.none<ReadonlyArray<RunRecord>>())),
	);

const runningServices = (runs: ReadonlyArray<RunRecord>, projectName: string) =>
	new Set(
		runs
			.filter((run) => run.projectName === projectName)
			.flatMap((run) =>
				run.services
					.filter((service) => isActive(service.state))
					.map((service) => service.name),
			),
	);

export const formatPresetList = (
	resolved: ResolvedPresetCandidates,
	runs: Option.Option<ReadonlyArray<RunRecord>>,
	interactive: boolean,
) => {
	const lines = [`Config file: ${resolved.configPath}`, 'Matched projects:'];
	const matchLabel =
		resolved.matches.matchType === 'git'
			? 'git origin'
			: resolved.matches.matchType;
	for (const project of resolved.projects)
		lines.push(`  ${project.projectName} (matched by ${matchLabel})`);
	lines.push('Services:');
	for (const project of resolved.projects) {
		const running = !Option.isSome(runs)
			? new Set<string>()
			: runningServices(runs.value, project.projectName);
		const services = toServices(project, Object.keys(project.project.services));
		if (services.length === 0) lines.push(`  ${project.projectName}: none`);
		for (const service of services)
			lines.push(
				`  ${project.projectName}/${service.name}${running.has(service.name) ? ' [running]' : ''}: ${service.command} (cwd: ${service.cwd})${service.awaitPublish ? ' [ready: publish]' : ''}`,
			);
	}
	if (resolved.candidates.length === 0) {
		lines.push('Presets: none');
		lines.push('Bare start: would fail because no matching preset exists.');
		return lines;
	}
	lines.push('Presets:');
	for (const candidate of resolved.candidates) {
		const running =
			Option.isSome(runs) &&
			candidate.preset.every((name) =>
				runningServices(runs.value, candidate.projectName).has(name),
			);
		lines.push(
			`  ${candidate.projectName}/${candidate.presetName}${running ? ' [running]' : ''}: ${candidate.preset.join(', ')}`,
		);
	}
	if (resolved.candidates.length === 1) {
		const candidate = resolved.candidates[0];
		if (candidate === undefined) return lines;
		lines.push(
			`Bare start: auto-selects ${candidate.projectName}/${candidate.presetName}.`,
		);
	} else if (interactive) {
		lines.push(
			`Bare start: interactive picker for ${resolved.candidates.length} candidates; non-interactive invocation would fail.`,
		);
	} else {
		lines.push(
			'Bare start: would fail non-interactively; an interactive TTY would show a picker.',
		);
	}
	return lines;
};

export const list = (
	options: Pick<PresetResolutionOptions, 'configPath' | 'project'> & {
		names?: boolean;
	},
) =>
	Effect.gen(function* () {
		const resolved = yield* resolvePresetCandidates(options);
		if (options.names) {
			const qualified = (projectName: string, name: string) =>
				resolved.projects.length === 1 ? name : `${projectName}/${name}`;
			const serviceNames = resolved.projects.flatMap((project) =>
				Object.keys(project.project.services)
					.sort((left, right) => left.localeCompare(right))
					.map((name) => qualified(project.projectName, name)),
			);
			const presetNames = resolved.candidates.map((candidate) =>
				qualified(candidate.projectName, candidate.presetName),
			);
			yield* Effect.forEach([...serviceNames, ...presetNames], write, {
				discard: true,
			});
			return;
		}
		const location = yield* resolveDaemonLocation;
		const runs = yield* reachableRuns(location.socketPath);
		const lines = formatPresetList(
			resolved,
			runs,
			process.stdin.isTTY === true,
		);
		yield* Effect.forEach(lines, write, { discard: true });
	});
