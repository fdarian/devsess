import { Effect } from 'effect';
import { Prompt } from 'effect/cli';
import {
	CommandError,
	type CommandOptions,
	parseSelectors,
} from './commands/daemon';
import { readConfig, resolveDefaultConfigPath } from './config';
import { cancelPicker } from './picker-cancellation';
import {
	captureInvocationWithGit,
	type Invocation,
	type MatchedProject,
	matchProjects,
	type ProjectMatches,
} from './project-matching';
import type { RunRecord } from './registry';
import {
	expandNames,
	type QualifiedPreset,
	qualifiedPresets,
	resolveServiceCwd,
	selectPreset,
} from './selection';

export type PresetResolutionOptions = Pick<
	CommandOptions,
	'configPath' | 'project' | 'names'
>;

export type ResolvedPresetCandidates = {
	readonly configPath: string;
	readonly invocation: Invocation;
	readonly matches: ProjectMatches;
	readonly projects: ReadonlyArray<MatchedProject>;
	readonly candidates: ReadonlyArray<QualifiedPreset>;
};

const configPathFor = (path: string | undefined) =>
	path === undefined ? resolveDefaultConfigPath : Effect.succeed(path);

export const resolvePresetCandidates = (
	options: Pick<PresetResolutionOptions, 'configPath' | 'project'>,
) =>
	Effect.gen(function* () {
		const configPath = yield* configPathFor(options.configPath);
		const config = yield* readConfig(configPath);
		const invocation = yield* captureInvocationWithGit(process.cwd());
		const matches = yield* matchProjects(config, invocation);
		const projects =
			options.project === undefined
				? matches.projects
				: matches.projects.filter(
						(project) => project.projectName === options.project,
					);
		if (projects.length === 0)
			return yield* new CommandError({
				message: 'No configured project matches this directory',
			});
		return {
			configPath,
			invocation,
			matches,
			projects,
			candidates: qualifiedPresets(projects),
		};
	});

/**
 * Most recently started first; presets that never ran keep their config order. A run
 * does not record which preset started it, so a preset counts as used by a run of its
 * project that holds all of the preset's services.
 */
export const byRecentUse = (
	candidates: ReadonlyArray<QualifiedPreset>,
	runs: ReadonlyArray<
		Pick<RunRecord, 'projectName' | 'startedAt' | 'services'>
	>,
) => {
	const lastStarted = new Map<QualifiedPreset, string>();
	for (const candidate of candidates)
		for (const run of runs) {
			if (
				run.projectName !== candidate.projectName ||
				!candidate.preset.every((name) =>
					run.services.some((service) => service.name === name),
				)
			)
				continue;
			const previous = lastStarted.get(candidate);
			if (previous === undefined || run.startedAt > previous)
				lastStarted.set(candidate, run.startedAt);
		}
	return candidates.slice().sort((left, right) => {
		const leftStarted = lastStarted.get(left);
		const rightStarted = lastStarted.get(right);
		if (leftStarted === rightStarted) return 0;
		if (leftStarted === undefined) return 1;
		if (rightStarted === undefined) return -1;
		return rightStarted.localeCompare(leftStarted);
	});
};

/** Qualifies a preset with its project only when another candidate shares its name. */
export const presetLabel = (
	candidate: QualifiedPreset,
	candidates: ReadonlyArray<QualifiedPreset>,
) =>
	candidates.some(
		(other) => other !== candidate && other.presetName === candidate.presetName,
	)
		? `${candidate.projectName}/${candidate.presetName}`
		: candidate.presetName;

export const choosePreset = <E, R>(
	candidates: ReadonlyArray<QualifiedPreset>,
	presetName: string | undefined,
	interactive: boolean,
	recentRuns: Effect.Effect<ReadonlyArray<RunRecord>, E, R>,
) => {
	const selection = selectPreset(candidates, presetName);
	if (selection._tag === 'Selected') return Effect.succeed(selection.preset);
	if (selection._tag === 'NoMatchingPreset')
		return Effect.fail(
			new CommandError({ message: 'No matching preset was found' }),
		);
	if (!interactive)
		return Effect.fail(
			new CommandError({
				message: `Preset is ambiguous: ${selection.candidates.map((candidate) => `${candidate.projectName}/${candidate.presetName}`).join(', ')}. Specify --project or a preset.`,
			}),
		);
	return recentRuns.pipe(
		Effect.flatMap((runs) =>
			Prompt.run(
				Prompt.AutoComplete({
					message: 'Choose a preset',
					choices: byRecentUse(selection.candidates, runs).map((candidate) => ({
						title: presetLabel(candidate, selection.candidates),
						value: candidate,
					})),
				}),
			).pipe(
				Effect.catchTag('QuitError', cancelPicker),
				Effect.mapError(
					() => new CommandError({ message: 'Preset selection cancelled' }),
				),
			),
		),
	);
};

export const resolveStart = <E, R>(
	options: PresetResolutionOptions,
	interactive: boolean,
	recentRuns: Effect.Effect<ReadonlyArray<RunRecord>, E, R>,
) =>
	Effect.gen(function* () {
		const selectors = yield* parseSelectors(options);
		const resolved = yield* resolvePresetCandidates({
			configPath: options.configPath,
			project: selectors.project,
		});
		if (selectors.names.length === 0) {
			const chosen = yield* choosePreset(
				resolved.candidates,
				undefined,
				interactive,
				recentRuns,
			);
			const project = resolved.projects.find(
				(candidate) => candidate.projectName === chosen.projectName,
			);
			if (project === undefined)
				return yield* new CommandError({
					message: `Project ${chosen.projectName} is no longer matched`,
				});
			return {
				invocation: resolved.invocation,
				project,
				services: toServices(project, chosen.preset),
			};
		}
		const defining = resolved.projects.flatMap((candidate) => {
			const serviceNames = expandNames(candidate.project, selectors.names);
			return serviceNames === undefined
				? []
				: [{ project: candidate, serviceNames }];
		});
		const match = defining[0];
		if (match === undefined)
			return yield* new CommandError({
				message: `No service or preset ${selectors.names.join(', ')} in ${resolved.projects.map((candidate) => `${candidate.projectName} (services: ${Object.keys(candidate.project.services).join(', ') || 'none'}; presets: ${Object.keys(candidate.project.presets).join(', ') || 'none'})`).join('; ')}.`,
			});
		if (defining.length > 1)
			return yield* new CommandError({
				message: `${selectors.names.join(', ')} is defined by more than one project: ${defining.map((candidate) => candidate.project.projectName).join(', ')}. Specify project/name or --project.`,
			});
		return {
			invocation: resolved.invocation,
			project: match.project,
			services: toServices(match.project, match.serviceNames),
		};
	});

/** Sorted by name; `ready: "publish"` is what makes `start` wait for a service. */
export const toServices = (
	project: MatchedProject,
	serviceNames: ReadonlyArray<string>,
) =>
	[...new Set(serviceNames)]
		.sort((left, right) => left.localeCompare(right))
		.flatMap((name) => {
			const service = project.project.services[name];
			if (service === undefined) return [];
			return [
				{
					name,
					command: service.command,
					cwd: resolveServiceCwd(service, project.projectRoot),
					awaitPublish: service.ready === 'publish',
				},
			];
		});
