# Configure projects and presets

Read this when you need to define which checkout and services `devsess start` should run.

By default the CLI reads `$XDG_CONFIG_HOME/devsess/config.json`, or `~/.config/devsess/config.json` when `XDG_CONFIG_HOME` is unset. Pass `--config <path>` to use a specific file. The complete file is decoded before a command runs; unknown or malformed shapes fail early.

Name each project and give it a path or Git-origin matcher. A project lists its `services` (a shell command and an optional working directory each) and its `presets`, which are named lists of services to start together:

```json
{
	"projects": {
		"acme": {
			"matcher": { "type": "path", "path": "/work/acme" },
			"services": {
				"frontend": { "command": "bun run dev", "cwd": "apps/web", "ready": "publish" },
				"api": { "command": "bun run api", "cwd": "services/api", "ready": "publish" },
				"db": { "command": "bun run db" }
			},
			"presets": {
				"web": ["frontend"],
				"all": ["frontend", "api", "db"]
			}
		}
	}
}
```

Service and preset names share one namespace per project, so a name can't be both. Every name in a preset must be a service of the same project. Both are checked when the config is decoded. `devsess start frontend` and `devsess start web` are both valid; see `devsess docs read running`.

A Git matcher identifies a project by its owner/repository identity, independent of checkout location:

```json
{
	"projects": {
		"devsess": {
			"matcher": { "type": "git", "repo": "fdarian/devsess" },
			"services": {
				"docs": { "command": "bun run docs" }
			},
			"presets": {
				"default": ["docs"]
			}
		}
	}
}
```

The shorthand `fdarian/devsess` matches normalized remotes such as `git@github.com:fdarian/devsess.git` and `https://github.com/fdarian/devsess`. Project path matchers must be absolute or begin with `~/`. Path matchers use canonical paths and win over Git matchers; among path matches, the longest matching path wins. If equal matches remain, qualify the choice with `--project` (and, when needed, the service or preset name) instead of relying on config key order.

A service's `cwd` is relative to the project root: the Git top-level directory for a Git matcher, the matcher's `path` for a path matcher. An omitted `cwd` is the project root, and an absolute `cwd` is used as written. Where you run `devsess` and the daemon's working directory have no effect, so the same service always runs in the same place.

Set `ready: "publish"` on a service whose dev script calls `publishRunning` once it is serving. `start` waits for the requested services marked this way to publish, and another service's `awaitRunning` on this service's directory starts it on demand and waits for it (see `devsess docs read running`). Without `ready`, `start` doesn't wait, and `awaitRunning` on that directory fails immediately: devsess can't tell when the service is ready. The daemon passes `DEVSESS_SOCKET`, `DEVSESS_RUN_ID`, and `DEVSESS_SERVICE` to each service, including through commands such as `cd apps/web && bun run dev`; `publishRunning` and `awaitRunning` use them automatically.

## Migrating from per-preset services

Earlier versions nested `services` inside each preset and set `awaitPublish` on the preset or service. A config in that shape now fails with an error that shows the new one. To migrate, move each service to the project's `services`, turn each preset into a list of service names, and replace `awaitPublish: true` with `ready: "publish"` on the services that publish. Two things change meaning: `cwd` is now relative to the project root instead of the directory you ran `start` in, and a preset and a service can no longer share a name.

```json
{
	"matcher": { "type": "git", "repo": "acme/shop" },
	"presets": {
		"web": {
			"awaitPublish": true,
			"services": {
				"api": { "command": "bun run dev", "cwd": "services/api" },
				"web": { "command": "bun run dev", "cwd": "apps/web" }
			}
		}
	}
}
```

becomes:

```json
{
	"matcher": { "type": "git", "repo": "acme/shop" },
	"services": {
		"api": { "command": "bun run dev", "cwd": "services/api", "ready": "publish" },
		"web": { "command": "bun run dev", "cwd": "apps/web", "ready": "publish" }
	},
	"presets": { "dev": ["api", "web"] }
}
```

Here the preset is renamed `dev` because `web` is now a service name.
