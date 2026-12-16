// How every resource here reaches its machine: the system's `ssh`, one
// multiplexed connection per host for the whole deploy (ControlMaster), and
// `sudo -n` for what needs root. Localhost goes the same way, so a stack that
// manages this machine works unchanged on any other.
import { createHash } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"

/** A machine, as ssh reaches it. */
export interface Host {
  /** A hostname, an address, or an alias from ~/.ssh/config. */
  readonly host: string
  /** The login; ssh's default (your config, else your user) when not given. */
  readonly user?: string
  readonly port?: number
  /** A key file; ssh's default (your agent, your config) when not given. */
  readonly identityFile?: string
}

export class HostError extends Data.TaggedError("HostError")<{
  readonly host: string
  readonly message: string
}> {}

/** What identifies a host in state: a different one means a different resource. */
export const hostKey = (host: Host): string =>
  `${host.user ? `${host.user}@` : ""}${host.host}${host.port ? `:${host.port}` : ""}`

/** POSIX single-quoting, for one argument of a remote shell command. */
export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

let controlDir: string | undefined
const control = (): string => (controlDir ??= mkdtempSync(join(tmpdir(), "alchemy-host-")))

export interface Ran {
  readonly code: number
  readonly stdout: Buffer
  readonly stderr: string
}

/**
 * Runs `script` with `sh` on the host, as root when `root` (`sudo -n`, so a
 * host that would ask for a password fails at once rather than hanging).
 */
export const run = (
  host: Host,
  script: string,
  options: { readonly root?: boolean; readonly stdin?: Uint8Array | string } = {},
): Effect.Effect<Ran, HostError> =>
  Effect.tryPromise({
    try: async () => {
      const remote = `${options.root ? "sudo -n " : ""}sh -c ${quote(script)}`
      const argv = [
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        "ControlMaster=auto",
        "-o",
        `ControlPath=${join(control(), "%C")}`,
        "-o",
        "ControlPersist=60",
        ...(host.port ? ["-p", String(host.port)] : []),
        ...(host.identityFile ? ["-i", host.identityFile] : []),
        ...(host.user ? ["-l", host.user] : []),
        host.host,
        "--",
        remote,
      ]
      const child = Bun.spawn(argv, {
        stdin:
          options.stdin === undefined
            ? "ignore"
            : new Blob([typeof options.stdin === "string" ? options.stdin : new Uint8Array(options.stdin)]),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { code, stdout: Buffer.from(stdout), stderr }
    },
    catch: (error) =>
      new HostError({ host: hostKey(host), message: `ssh did not run: ${String(error)}` }),
  })

/** `run`, failing unless the script exits 0; its stdout as text. */
export const exec = (
  host: Host,
  script: string,
  options: { readonly root?: boolean; readonly stdin?: Uint8Array | string; readonly what?: string } = {},
): Effect.Effect<string, HostError> =>
  Effect.flatMap(run(host, script, options), (ran) =>
    ran.code === 0
      ? Effect.succeed(ran.stdout.toString("utf8"))
      : Effect.fail(
          new HostError({
            host: hostKey(host),
            message: `${options.what ?? "a command"} failed (exit ${ran.code}): ${ran.stderr.trim()}`,
          }),
        ),
  )

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex")

/** A file on the host as it is now, or undefined when there is none. */
export interface Observed {
  readonly sha256: string
  /** Octal, four digits: "0644". */
  readonly mode: string
  readonly owner: string
  readonly group: string
}

export const observe = (
  host: Host,
  path: string,
  root: boolean,
): Effect.Effect<Observed | undefined, HostError> =>
  Effect.map(
    exec(
      host,
      `if [ -f ${quote(path)} ]; then stat -c '%a %U %G' ${quote(path)}; sha256sum ${quote(path)}; else echo missing; fi`,
      { root, what: `reading ${path}` },
    ),
    (out) => {
      const [first, second] = out.trim().split("\n")
      if (!first || first === "missing" || !second) return undefined
      const [mode = "", owner = "", group = ""] = first.split(" ")
      return {
        mode: mode.padStart(4, "0"),
        owner,
        group,
        sha256: second.split(" ")[0] ?? "",
      }
    },
  )

/**
 * Writes `bytes` to `path` whole: a temporary file beside it, its mode and
 * owner set, then renamed over it, so nothing ever reads half a file.
 */
export const write = (
  host: Host,
  path: string,
  bytes: Uint8Array | string,
  options: { readonly root: boolean; readonly mode: string; readonly owner?: string; readonly group?: string },
): Effect.Effect<void, HostError> => {
  const owner =
    options.owner === undefined
      ? ""
      : `chown ${quote(`${options.owner}${options.group ? `:${options.group}` : ""}`)} "$tmp" && `
  const dir = path.slice(0, path.lastIndexOf("/")) || "/"
  return Effect.asVoid(
    exec(
      host,
      `set -e; mkdir -p ${quote(dir)}; tmp=$(mktemp ${quote(`${path}.alchemy.XXXXXX`)}); trap 'rm -f "$tmp"' EXIT; cat >"$tmp"; chmod ${quote(options.mode)} "$tmp"; ${owner}mv -f "$tmp" ${quote(path)}; trap - EXIT`,
      { root: options.root, stdin: bytes, what: `writing ${path}` },
    ),
  )
}
