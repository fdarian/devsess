import { isAbsolute, resolve } from 'node:path';
import { Effect, Option, Schema } from 'effect';
import {
	type ConfigPreset,
	type ConfigProject,
	type ConfigService,
	RunConfigSnapshotSchema,
} from './config';
import { DaemonError } from './daemon-errors';
import type { MatchedProject } from './project-matching';
import type { RunRecord } from './registry';

export type QualifiedPreset = {
	projectName: string;
	presetName: string;
	preset: ConfigPreset;
};

export type ProjectSelection =
	| { _tag: 'SelectedProject'; project: MatchedProject }
	| { _tag: 'NoMatchingProject' }
	| { _tag: 'AmbiguousProject'; candidates: ReadonlyArray<MatchedProject> };

export type PresetSelection =
	| { _tag: 'Selected'; preset: QualifiedPreset }
	| { _tag: 'NoMatchingPreset' }
	| { _tag: 'AmbiguousPreset'; candidates: ReadonlyArray<QualifiedPreset> };

/** Produces stable, qualified project choices for reporting and selection. */
export const qualifiedProjects = (
	projects: ReadonlyArray<MatchedProject>,
): ReadonlyArray<MatchedProject> =>
	projects
		.slice()
		.sort((left, right) => left.projectName.localeCompare(right.projectName));

/** Leaves project ambiguity visible unless a matching --project was supplied. */
export const selectProject = (
	candidates: ReadonlyArray<MatchedProject>,
	requestedProjectName?: string,
): ProjectSelection => {
	const qualifiedCandidates = qualifiedProjects(candidates);
	const applicableCandidates =
		requestedProjectName === undefined
			? qualifiedCandidates
			: qualifiedCandidates.filter(
					(candidate) => candidate.projectName === requestedProjectName,
				);
	if (applicableCandidates.length === 0) {
		return { _tag: 'NoMatchingProject' };
	}
	if (applicableCandidates.length > 1) {
		return { _tag: 'AmbiguousProject', candidates: applicableCandidates };
	}
	const project = applicableCandidates[0];
	return project === undefined
		? { _tag: 'NoMatchingProject' }
		: { _tag: 'SelectedProject', project };
};

/** Produces a stable, fully qualified picker/reporting list. */
export const qualifiedPresets = (
	projects: ReadonlyArray<MatchedProject>,
): ReadonlyArray<QualifiedPreset> =>
	projects.flatMap((project) =>
		Object.keys(project.project.presets)
			.sort((left, right) => left.localeCompare(right))
			.flatMap((presetName): Array<QualifiedPreset> => {
				const preset = project.project.presets[presetName];
				return preset === undefined
					? []
					: [{ projectName: project.projectName, presetName, preset }];
			}),
	);

/** Leaves multiple possible presets visible to the command layer. */
export const selectPreset = (
	candidates: ReadonlyArray<QualifiedPreset>,
	requestedPresetName?: string,
): PresetSelection => {
	const applicableCandidates =
		requestedPresetName === undefined
			? candidates
			: candidates.filter(
					(candidate) => candidate.presetName === requestedPresetName,
				);
	if (applicableCandidates.length === 0) {
		return { _tag: 'NoMatchingPreset' };
	}
	if (applicableCandidates.length > 1) {
		return { _tag: 'AmbiguousPreset', candidates: applicableCandidates };
	}
	const preset = applicableCandidates[0];
	return preset === undefined
		? { _tag: 'NoMatchingPreset' }
		: { _tag: 'Selected', preset };
};

/** Resolves a service's `cwd` against the project root, not the invocation directory. */
export const resolveServiceCwd = (
	service: ConfigService,
	projectRoot: string,
) => {
	if (service.cwd === undefined) {
		return projectRoot;
	}
	if (isAbsolute(service.cwd)) {
		return service.cwd;
	}
	return resolve(projectRoot, service.cwd);
};

/** A name is a service, which stands for itself, or a preset, which stands for its services. */
export const expandName = (
	project: ConfigProject,
	name: string,
): ReadonlyArray<string> | undefined => {
	if (Object.hasOwn(project.services, name)) return [name];
	if (Object.hasOwn(project.presets, name)) return project.presets[name];
	return undefined;
};

const uniqueSorted = (names: ReadonlyArray<string>) =>
	[...new Set(names)].sort((left, right) => left.localeCompare(right));

/** Union of the services the names stand for; `undefined` when a name is unknown to the project. */
export const expandNames = (
	project: ConfigProject,
	names: ReadonlyArray<string>,
) => {
	const services: Array<string> = [];
	for (const name of names) {
		const expanded = expandName(project, name);
		if (expanded === undefined) return undefined;
		services.push(...expanded);
	}
	return uniqueSorted(services);
};

/** Drops the optional `project/` qualifier from each selector. */
export const bareNames = (names: ReadonlyArray<string> | undefined) =>
	(names ?? []).map((name) => name.slice(name.lastIndexOf('/') + 1));

/**
 * The services of `run` that `names` stand for, or `undefined` if any name is unknown
 * to it. Runs started before the config reshape carry no project snapshot, so only
 * their service names resolve.
 */
export const runSelectsNames = (
	run: RunRecord,
	names: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
	const snapshot = Schema.decodeUnknownOption(RunConfigSnapshotSchema)(
		run.configSnapshot,
	);
	const runServices = run.services.map((service) => service.name);
	const selected: Array<string> = [];
	for (const name of names) {
		if (runServices.includes(name)) selected.push(name);
		else {
			const expanded = Option.isSome(snapshot)
				? expandName(snapshot.value.project, name)
				: undefined;
			if (
				expanded === undefined ||
				!expanded.every((service) => runServices.includes(service))
			)
				return undefined;
			selected.push(...expanded);
		}
	}
	return uniqueSorted(selected);
};

/** Whether `name` is a service or preset in the config snapshot the run was started with, whether or not the run contains it. */
export const runConfiguresName = (run: RunRecord, name: string) => {
	const snapshot = Schema.decodeUnknownOption(RunConfigSnapshotSchema)(
		run.configSnapshot,
	);
	return (
		Option.isSome(snapshot) &&
		expandName(snapshot.value.project, name) !== undefined
	);
};

/** The config the run was started with, which the daemon needs to map a directory to a service. */
export const decodeRunSnapshot = (run: RunRecord) =>
	Schema.decodeUnknownEffect(RunConfigSnapshotSchema)(run.configSnapshot).pipe(
		Effect.mapError(
			(cause) =>
				new DaemonError({
					message: `Run ${run.runId} has no usable config snapshot; stop it and start it again`,
					cause,
				}),
		),
	);
