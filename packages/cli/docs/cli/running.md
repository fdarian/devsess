# Run your services

Read this when you want to start, inspect, restart, or stop services in a checkout.

Expanded `status` and the menu bar show ready in-process `Service.make`/`Service.container` services indented beneath their owning process, with ports such as `postgres :5432`. Child rows have no actions; stop/restart still control the parent. Children are transient and are not persisted. Protocol-v1 `listRuns`/`getRun` responses optionally include `children: [{ name, ports?: Record<string, number> }]` on each service, omitted when empty.

In-process reporters use `reportService { runId, service, name, ports?, instanceId? }` and `retractService { runId, service, name, instanceId? }`, both acknowledged with `{}`. The daemon supplies `DEVSESS_INSTANCE_ID` alongside `DEVSESS_SOCKET`, `DEVSESS_RUN_ID`, and `DEVSESS_SERVICE`; reports must match that live process instance. Missing, stale, or exited instances are silently ignored. Re-reporting a name replaces its ports without changing row order. Library reports use a 250ms timeout, no retries, and silently tolerate older or unreachable daemons.

Readiness `publish` and `unpublish` also accept optional `instanceId`, sent by the library when available. A mismatched instance is rejected so an old process cannot change its replacement's readiness. Requests without the field remain supported for older reporters.

Expanded `status` output includes compact resident memory next to live service PIDs when available. Memory sums RSS across the service's process group and descendants that left it, counting each PID once. It is sampled on demand and cached for two seconds, never persisted, and omitted when unavailable; a sampling failure does not prevent status reporting. Displayed KB/MB/GB use powers of 1024.

For protocol-v1 clients, `stopServices` accepts `{ runId, serviceNames: string[], force?: boolean }` and returns the updated run record, just like `stopRun`. Names must be non-empty, distinct, and exist in the run. `listRuns` and `getRun` may include `memoryBytes: number` on each live service (RSS in bytes); finished services and unavailable samples omit the field. Clients must tolerate its absence, including responses from older daemons.

```text
devsess list [--names] [--config path] [--project name]
devsess start [options] [names..]
devsess status [-a|--all] [--project name]
devsess restart [options] [--all-services] [names..|run-id]
devsess stop [options] [--force] [names..|run-id]
```

Each name is a service or a preset, as `name` or `project/name`. A preset stands for the services it lists. With no names, `start` offers the preset picker; `stop` stops the whole run, and `restart` and `tail` ask which services.

`list` reads the config and reports the services and presets matched by the current directory, each service's command and resolved working directory, which services are `ready: "publish"`, and which are running. It does not start the daemon. If the daemon is reachable, it marks running services and presets with `[running]`. Its bare-start summary explains whether `start` would choose one preset, offer a picker, or fail without a terminal.

`list --names` prints only selectors accepted by `start`, one per line: bare service and preset names for one matched project, or `project/name` for multiple projects. It honours `--project` and `--config` and never contacts or starts the daemon. Shell completion uses this mode; see `devsess docs read completions`.

`start` captures the current environment and starts the named services through the detached daemon. It waits for a daemon handshake and acknowledgment, then observes the run for about two seconds and prints readiness publications as they arrive. If a service exits during that window, it prints the exit status, recent output, and an exact `tail` command; if every service fails, `start` exits nonzero. Otherwise it prints the run ID and returns to the shell while services continue.

A checkout has one run per project, and it grows. The first `start` creates it; later ones add their services to it and skip any that are already running, so `devsess start web` and then `devsess start api` leave both in one run with the same run ID. A service that stopped or exited is started again. The run records the invocation directory.

If a service's dev script calls `awaitRunning` on the directory of another configured service, the daemon starts that service into the same run and hands the script its published value. You don't need to name it in `start`. The service must be `ready: "publish"` and its dev script must call `publishRunning` once it is serving; `awaitRunning` on a configured service without `ready: "publish"` fails immediately, naming the service. If the provider exits before publishing, the waiting `awaitRunning` fails too. Two services that wait on each other fail with an error listing the cycle. Directories that no configured service owns fall back to waiting on the running-signal file. `status` marks a service started this way as `<name> (started by <service>)`.

When any requested service is `ready: "publish"`, `start` waits for each of those to publish readiness, with no default timeout. After 15 seconds it prints pending services and a `tail` command for each. If one exits without publishing, `start` reports its exit status and recent output and exits nonzero **without stopping the other services**. `Ctrl-C` stops waiting, not the services; check their progress with `devsess status`.

`status` reports active runs across projects with short run IDs. Runs under the current directory (or named with `--project`) show start time, uptime, and each service's state, PID, exit code, command, and working directory; other projects get a summary line. Published services show `ready` and their URL or named URLs; other published values appear as compact, truncated JSON. Readiness is persisted with the run and cleared when a service unpublishes or exits. `status` does not start the daemon; if it is down, it says so. When nothing is running, it shows the latest finished run from this directory (or latest overall) with exit codes and a `tail` command. One finished run per project and checkout is retained. `-a`/`--all` expands every active run; finished runs are never listed. `--project <name>` narrows results. For the daemon process itself, see `devsess docs read daemon`.

`restart` replaces one or more services in an active run without changing the run ID or interrupting other services. Name the services or presets to restart, or pass `--all-services`; with no names, a terminal offers a picker and non-interactive use lists exact selection commands. It stops selected processes and descendants, appends a restart marker to their logs, and respawns them with the original command, working directory, and environment held in daemon memory. After a daemon restart, stop the run and start again before using `restart`: the environment is not saved in the registry. Readiness is cleared before respawn. For a `ready: "publish"` service, `restart` waits for fresh readiness; an exit without publication prints recent output and a `tail` command and returns nonzero. Otherwise it reports that the service does not publish readiness and returns once spawned. Restarting a service does not restart the services that depend on it: a script that already received its dependency's old value keeps it.

`stop` with no names terminates the whole run. With names, it stops only those services and the others keep running; stopping a service does not stop the on-demand dependencies it pulled in, so `devsess stop web` leaves a started-on-demand `api` running until you stop it too. Stopping an already finished service is a no-op, and stopping the last live service finishes the run. A stopped service in a still-active run can be started again with `start <name>` or `restart <name>`. For how to choose a run or service, see `devsess docs read selecting`; for an orphaned group that needs `--force`, see `devsess docs read troubleshooting`.
