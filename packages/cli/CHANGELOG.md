# @devsess/cli

## 0.2.2

### Patch Changes

- b574907: `devsess status` now prints a colored service table with a dependency tree, per-service uptime, memory, PID and URL, and `-v`/`--verbose` adds each service's command and working directory.
- de919b9: `devsess status` shows a separate memory and PID for shared-host children instead of counting them toward the service that spawned them.

## 0.2.1

### Patch Changes

- 2edca8e: A request that a running daemon of another release rejects or answers undecodably now says to run `devsess daemon restart` instead of showing a raw schema error.

## 0.2.0

### Minor Changes

- b31553a: Config: services now live at the project level, and a preset is a list of service names. `start`, `stop`, `restart`, `tail` and `attach` take service or preset names, there is one growable run per checkout, and a service's dev script can start another on demand with `awaitRunning`.

  **Upgrading:** an old config fails to load until you move each preset's `services` up to the project, replace `awaitPublish: true` with `ready: "publish"` on the services that call `publishRunning`, and make each preset a list of those service names. Service `cwd` is now relative to the project root rather than the directory you ran `start` in, `--service`/`-s` is gone (pass the names instead), and a service and a preset can no longer share a name.

  ```json
  // before
  "presets": { "web": { "awaitPublish": true, "services": { "api": { "command": "bun run dev", "cwd": "services/api" } } } }

  // after
  "services": { "api": { "command": "bun run dev", "cwd": "services/api", "ready": "publish" } },
  "presets": { "web": ["api"] }
  ```

## 0.1.0

### Minor Changes

- 781f5b7: The CLI now installs with `brew install fdarian/tap/devsess` as a standalone binary (no Node required) instead of from npm.

  **Upgrading from the CLI bundled in `devsess` 0.6:** install with Homebrew, then run `devsess daemon restart`, since on macOS the launchd job points at the old install path.

### Patch Changes

- 781f5b7: Status requests no longer wait on a slow `ps`, so the menu bar and `devsess stop` stay responsive under machine load.
- 781f5b7: Stopping a run now always replies within the client's timeout when `ps` is slow.

Releases up to 0.6.0 shipped inside the `devsess` package; see its [changelog](/changelog).
