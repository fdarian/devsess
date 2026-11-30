import { Effect } from 'effect';
import { Prompt } from 'effect/cli';
import type { FileSystem } from 'effect/FileSystem';
import type { Path } from 'effect/Path';
import type { Terminal } from 'effect/Terminal';
import { cancelPicker } from '../picker-cancellation';
import type { RunRecord } from '../registry';
import { shortRunId } from '../run-id';
import { bareNames, runSelectsNames } from '../selection';
import { type ChosenRun, CommandError, type CommandOptions } from './daemon';

export const chooseServices = (
	run: RunRecord | ChosenRun,
	options: CommandOptions,
	command: 'tail' | 'attach' | 'restart' | 'stop',
	interactive = process.stdin.isTTY === true && process.stdout.isTTY === true,
	runs: ReadonlyArray<RunRecord> = [run],
): Effect.Effect<
	ReadonlyArray<RunRecord['services'][number]>,
	CommandError,
	FileSystem | Path | Terminal
> => {
	const available =
		command === 'attach'
			? run.services.filter(
					(service) =>
						service.state === 'running' || service.state === 'starting',
				)
			: run.services;
	const names = bareNames(options.names);
	const selectedNames = runSelectsNames(run, names);
	const hasSelection = selectedNames !== undefined && selectedNames.length > 0;
	if (options.allServices === true) {
		if (command === 'attach')
			return new CommandError({
				message:
					'Attach requires one service; --all-services is only for tail.',
			});
		if (hasSelection)
			return new CommandError({
				message: 'Use either service names or --all-services.',
			});
		return Effect.succeed(available);
	}
	const services = hasSelection
		? available.filter((service) => selectedNames.includes(service.name))
		: available;
	const service = services[0];
	if (services.length === 1 && service !== undefined)
		return Effect.succeed([service]);
	if (hasSelection && command !== 'attach' && services.length > 1)
		return Effect.succeed(services);
	const runIdName = names.length === 1 ? names[0] : undefined;
	const positionalId =
		selectedNames === undefined &&
		runIdName !== undefined &&
		run.runId.startsWith(runIdName);
	const runFlag =
		options.runId === undefined && !positionalId
			? ''
			: ` --run ${shortRunId(run, runs)}`;
	const selector = `${run.projectName}/${run.presetName}${runFlag}`;
	const prefix = `devsess ${command} ${selector}`;
	const serviceCommand = (candidate: { readonly name: string }) =>
		`devsess ${command} ${run.projectName}/${candidate.name}${runFlag}`;
	if (services.length === 0)
		return new CommandError({
			message: `No matching ${command === 'attach' ? 'live ' : ''}service${hasSelection ? ` named ${names.join(' ')}` : ''} in ${run.projectName}/${run.presetName}. Available: ${available.map((candidate) => candidate.name).join(', ')}. See \`devsess status\`.`,
		});
	if (interactive)
		return Prompt.run(
			Prompt.AutoComplete({
				message: `Choose a service to ${command}${'selection' in run && !run.selection.local ? ` in ${run.selection.label}` : ''}`,
				choices: [
					...(command === 'tail'
						? [{ title: 'All services', value: available }]
						: command === 'restart'
							? [{ title: 'All services', value: available }]
							: []),
					...services.map((candidate) => ({
						title: `${candidate.name} (${candidate.state})`,
						value: [candidate],
					})),
				],
			}),
		).pipe(
			Effect.catchTag('QuitError', cancelPicker),
			Effect.mapError(
				() => new CommandError({ message: 'Service selection cancelled' }),
			),
		);
	return new CommandError({
		message: `Multiple services in ${run.projectName}/${run.presetName}:\n${services.map((candidate) => `  ${candidate.name} — ${serviceCommand(candidate)}`).join('\n')}${command === 'tail' || command === 'restart' ? `\n  all services — ${prefix} --all-services` : ''}`,
	});
};
