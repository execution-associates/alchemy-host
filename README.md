# @execution-associates/alchemy-host

```sh
bun add @execution-associates/alchemy-host
```

[Alchemy](https://alchemy.run) resources for a machine you already run, reached over ssh (localhost too):

- `File`: a file's bytes (`content`, or `source` for a local file such as a binary), mode and owner. Only its sha256 is kept in state, so a secret file leaves nothing behind.
- `SystemdUnit`: a unit, its drop-ins, enabled and running. It restarts only when its files or `restartOn` (the sha256 of what it runs) change.
- `Directory`: a folder made exactly like a local one (files and executable bits; what is not in the source goes), sent as a tarball when its tree hash differs.
- `Command`: a script run once, and again when one of its `triggers` changes.

Each compares against the machine as it is, not only against state: a file changed by hand is put back. Without state, a file or unit that already holds exactly what is declared is taken over silently; one that holds anything else needs `alchemy deploy --adopt`.

```ts
import * as Host from "@execution-associates/alchemy-host"

const titan: Host.Host = { host: "titan" }

export default Alchemy.Stack("Titan", { providers: Host.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    yield* Host.SystemdUnit("Backup", {
      host: titan,
      name: "backup.timer",
      content: readFileSync("systemd/backup.timer", "utf8"),
    })
  }),
)
```

Root work runs as `sudo -n`, so a host that would ask for a password fails at once. One ssh connection per host is shared for the whole deploy.

## Tests

They run in the isb sandbox (`isb.yaml`) against its own sshd and systemd: `isb up -d`, then `isb exec dev -- test/sshd.sh` once, then `isb exec dev -- bunx alchemy-test --sequential`.
