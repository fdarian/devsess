import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Config, Effect, Option, Schema } from 'effect';
import { FileSystem } from 'effect/FileSystem';
import { Identifier, IdentifierRecord } from './identifiers';

const ServiceSchema = Schema.Struct({
	command: Schema.NonEmptyString,
	cwd: Schema.optionalKey(Schema.NonEmptyString),
	ready: Schema.optionalKey(Schema.Literal('publish')),
});

const PresetSchema = Schema.NonEmptyArray(Identifier);

const ProjectPathSchema = Schema.String.check(
	Schema.makeFilter((path) => isAbsolute(path) || path.startsWith('~/'), {
		message: 'Project path matchers must be absolute or begin with `~/`',
	}),
);

const ProjectMatcherSchema = Schema.Union([
	Schema.Struct({ type: Schema.Literal('path'), path: ProjectPathSchema }),
	Schema.Struct({ type: Schema.Literal('git'), repo: Schema.NonEmptyString }),
]);

const ProjectSchema = Schema.Struct({
	matcher: ProjectMatcherSchema,
	services: IdentifierRecord(ServiceSchema),
	presets: IdentifierRecord(PresetSchema),
}).check(
	Schema.makeFilter((project) => {
		const collision = Object.keys(project.presets).find((name) =>
			Object.hasOwn(project.services, name),
		);
		if (collision !== undefined)
			return `Service and preset names must be unique, but \`${collision}\` is both`;
		for (const presetName of Object.keys(project.presets)) {
			const unknown = project.presets[presetName]?.find(
				(name) => !Object.hasOwn(project.services, name),
			);
			if (unknown !== undefined)
				return `Preset \`${presetName}\` names unknown service \`${unknown}\``;
		}
		return true;
	}),
);

/** What `startRun` stores on the run, so later commands can expand names without the config file. */
export const RunConfigSnapshotSchema = Schema.Struct({
	projectName: Identifier,
	projectRoot: Schema.NonEmptyString,
	project: ProjectSchema,
});

export const DevsessConfigSchema = Schema.Struct({
	projects: IdentifierRecord(ProjectSchema),
});

export type DevsessConfig = typeof DevsessConfigSchema.Type;
export type ConfigProject = typeof ProjectSchema.Type;
export type ConfigPreset = typeof PresetSchema.Type;
export type ConfigService = typeof ServiceSchema.Type;
export type ProjectMatcher = typeof ProjectMatcherSchema.Type;

export class ConfigError extends Schema.TaggedError<ConfigError>()(
	'ConfigError',
	{ message: Schema.String },
) {}

const newShapeExample = JSON.stringify(
	{
		projects: {
			myproject: {
				matcher: { type: 'git', repo: 'owner/repo' },
				services: {
					api: {
						cwd: 'services/api',
						command: 'bun run dev',
						ready: 'publish',
					},
					web: { cwd: 'apps/web', command: 'bun run dev' },
				},
				presets: { default: ['web'] },
			},
		},
	},
	undefined,
	2,
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Only recognizes the pre-`ready` shapes; anything else is left to schema validation. */
const hasLegacyShape = (document: unknown) => {
	if (!isRecord(document) || !isRecord(document.projects)) return false;
	return Object.values(document.projects).some(
		(project) =>
			isRecord(project) &&
			((isRecord(project.presets) &&
				Object.values(project.presets).some((preset) => isRecord(preset))) ||
				(isRecord(project.services) &&
					Object.values(project.services).some(
						(service) => isRecord(service) && 'awaitPublish' in service,
					))),
	);
};

const ConfigJsonSchema = Schema.fromJsonString(DevsessConfigSchema);

export const defaultConfigPath = (
	homeDirectory: string,
	xdgConfigHome?: string,
) =>
	join(
		xdgConfigHome === undefined
			? join(homeDirectory, '.config')
			: xdgConfigHome,
		'devsess',
		'config.json',
	);

/** Resolves the XDG default without opening or inspecting the resulting file. */
export const resolveDefaultConfigPath = Effect.gen(function* () {
	const xdgConfigHome = yield* Config.String('XDG_CONFIG_HOME').pipe(
		Config.option,
	);
	return Option.match(xdgConfigHome, {
		onNone: () => defaultConfigPath(homedir()),
		onSome: (path) => defaultConfigPath(homedir(), path),
	});
});

/** Decodes the complete JSON document before any configured command is used. */
export const decodeConfig = (content: string) =>
	Effect.gen(function* () {
		const document = yield* Schema.decodeUnknownEffect(
			Schema.fromJsonString(Schema.Unknown),
		)(content);
		if (hasLegacyShape(document))
			return yield* new ConfigError({
				message: `This config uses the old shape: a preset that holds its own \`services\`, or \`awaitPublish\` on a preset or service. Services now live at the project level, a preset is a list of service names, and \`awaitPublish\` is replaced by \`ready: "publish"\` on a service that calls publishRunning:\n${newShapeExample}`,
			});
		return yield* Schema.decodeUnknownEffect(ConfigJsonSchema, {
			onExcessProperty: 'error',
		})(content);
	});

/** Reads a caller-selected global configuration file; it never probes user paths. */
export const readConfig = (configPath: string) =>
	Effect.gen(function* () {
		const fileSystem = yield* FileSystem;
		const content = yield* fileSystem.readFileString(configPath);
		return yield* decodeConfig(content);
	});
