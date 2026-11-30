---
"@devsess/cli": minor
---

Config: services now live at the project level, and a preset is a list of service names. `start`, `stop`, `restart`, `tail` and `attach` take service or preset names, there is one growable run per checkout, and a service's dev script can start another on demand with `awaitRunning`.

**Upgrading:** an old config fails to load until you move each preset's `services` up to the project, replace `awaitPublish: true` with `ready: "publish"` on the services that call `publishRunning`, and make each preset a list of those service names. Service `cwd` is now relative to the project root rather than the directory you ran `start` in, `--service`/`-s` is gone (pass the names instead), and a service and a preset can no longer share a name.

```json
// before
"presets": { "web": { "awaitPublish": true, "services": { "api": { "command": "bun run dev", "cwd": "services/api" } } } }

// after
"services": { "api": { "command": "bun run dev", "cwd": "services/api", "ready": "publish" } },
"presets": { "web": ["api"] }
```
