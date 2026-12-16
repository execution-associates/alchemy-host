// Host.SystemdUnit: a systemd unit, its drop-ins, and whether it is enabled
// and running. A unit restarts when its own files change, or when something
// it runs changes (`restartOn`: a binary's sha256, a config's), and never
// otherwise, so a deploy restarts only what it changed.
import { Unowned } from "alchemy/AdoptPolicy"
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import * as Effect from "effect/Effect"
import type { Providers } from "./Providers.ts"
import { exec, type Host, HostError, hostKey, observe, quote, run, sha256, write } from "./Ssh.ts"

export interface SystemdUnitProps {
  readonly host: Host
  /** With its suffix: `lasso.service`, `backup.timer`, `home-cold.mount`. */
  readonly name: string
  /**
   * `system`: /etc/systemd/system, as root. `user`: the ssh user's own
   * (~/.config/systemd/user, `systemctl --user`). @default "system"
   */
  readonly scope?: "system" | "user"
  /** The unit file. Leave it out to manage only the drop-ins of a unit installed by something else. */
  readonly content?: string
  /** Drop-ins by name (`10-cpu.conf`), in `<name>.d/`. */
  readonly dropIns?: Readonly<Record<string, string>>
  /** @default true when the unit has content */
  readonly enabled?: boolean
  /** Running (or, for a timer, waiting). @default true when the unit has content */
  readonly active?: boolean
  /** Anything whose change restarts it: the sha256 of what it runs. */
  readonly restartOn?: ReadonlyArray<string>
  /**
   * A unit found running when the stack first takes it over, with exactly the
   * declared files: `restart` it once (what it was started with is unknown),
   * or `trust` that it runs what is declared and only record that.
   * @default "restart"
   */
  readonly takeover?: "restart" | "trust"
}

export interface SystemdUnitAttributes {
  readonly host: string
  readonly name: string
  readonly scope: "system" | "user"
  /** Of the unit file and its drop-ins together. */
  readonly sha256: string
  readonly restartOn: string
  readonly enabled: boolean
  readonly active: boolean
}

export type SystemdUnit = Resource<
  "Host.SystemdUnit",
  SystemdUnitProps,
  SystemdUnitAttributes,
  never,
  Providers
>
export const SystemdUnit = Resource<SystemdUnit>("Host.SystemdUnit")

const scopeOf = (props: SystemdUnitProps) => props.scope ?? "system"
const wantsEnabled = (props: SystemdUnitProps) => props.enabled ?? props.content !== undefined
const wantsActive = (props: SystemdUnitProps) => props.active ?? props.content !== undefined
const restartKey = (props: SystemdUnitProps) => sha256(JSON.stringify(props.restartOn ?? []))

/** The files the unit is made of, by path relative to its unit directory. */
const filesOf = (props: SystemdUnitProps): Array<[string, string]> => [
  ...(props.content === undefined ? [] : [[props.name, props.content] as [string, string]]),
  ...Object.entries(props.dropIns ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, text]) => [`${props.name}.d/${file}`, text] as [string, string]),
]
const filesKey = (props: SystemdUnitProps) => sha256(JSON.stringify(filesOf(props)))

/** A unit file as systemd reads it: no comments, no blank lines. */
const meaning = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "" && !/^\s*[#;]/.test(line))
    .join("\n")

/** `systemctl` for the unit's scope; a user's needs the user manager's address over ssh. */
const systemctl = (scope: "system" | "user") =>
  scope === "user" ? 'XDG_RUNTIME_DIR="/run/user/$(id -u)" systemctl --user' : "systemctl"

/**
 * Where the host keeps what each unit was last started with (its restartOn and
 * files), so a restart is decided by what runs there, not by state: a unit
 * taken over runs whatever it was started with, which no state knows.
 */
const markerDir = (scope: "system" | "user") =>
  scope === "system" ? "/var/lib/alchemy-host/units" : '"$HOME/.local/state/alchemy-host/units"'

const startedWith = (props: SystemdUnitProps) =>
  sha256(JSON.stringify([restartKey(props), filesOf(props).map(([file, text]) => [file, meaning(text)])]))

const readMarker = (props: SystemdUnitProps) =>
  Effect.map(
    run(props.host, `cat ${markerDir(scopeOf(props))}/${quote(props.name)} 2>/dev/null; true`, {
      root: scopeOf(props) === "system",
    }),
    (ran) => ran.stdout.toString("utf8").trim(),
  )

const writeMarker = (props: SystemdUnitProps) =>
  exec(
    props.host,
    `mkdir -p ${markerDir(scopeOf(props))} && printf '%s\\n' ${quote(startedWith(props))} >${markerDir(scopeOf(props))}/${quote(props.name)}`,
    { root: scopeOf(props) === "system", what: `recording how ${props.name} was started` },
  )

const unitDir = (host: Host, scope: "system" | "user") =>
  scope === "system"
    ? Effect.succeed("/etc/systemd/system")
    : Effect.map(exec(host, 'printf %s "$HOME"', { what: "finding the user's home" }), (home) =>
        `${home}/.config/systemd/user`,
      )

interface Seen {
  /** The sha256 of each file there, by relative path; missing ones are left out. */
  readonly files: ReadonlyMap<string, string>
  readonly enabled: boolean
  readonly active: boolean
}

const see = (props: SystemdUnitProps) =>
  Effect.gen(function* () {
    const scope = scopeOf(props)
    const root = scope === "system"
    const dir = yield* unitDir(props.host, scope)
    const files = new Map<string, string>()
    for (const [file] of filesOf(props)) {
      const seen = yield* observe(props.host, `${dir}/${file}`, root)
      if (seen) files.set(file, seen.sha256)
    }
    const ctl = systemctl(scope)
    const state = yield* run(
      props.host,
      `${ctl} is-enabled ${quote(props.name)} 2>/dev/null; echo ";"; ${ctl} is-active ${quote(props.name)} 2>/dev/null; true`,
      { root },
    )
    const [enabledText = "", activeText = ""] = state.stdout.toString("utf8").split(";")
    return {
      dir,
      seen: {
        files,
        enabled: ["enabled", "enabled-runtime", "static", "alias"].includes(enabledText.trim()),
        active: ["active", "activating", "reloading"].includes(activeText.trim()),
      } satisfies Seen,
    }
  })

const filesMatch = (props: SystemdUnitProps, seen: Seen) =>
  filesOf(props).every(([file, text]) => seen.files.get(file) === sha256(text))

const attributes = (props: SystemdUnitProps, seen: Seen): SystemdUnitAttributes => ({
  host: hostKey(props.host),
  name: props.name,
  scope: scopeOf(props),
  sha256: filesKey(props),
  restartOn: restartKey(props),
  enabled: seen.enabled,
  active: seen.active,
})

export const SystemdUnitProvider = () =>
  Provider.succeed(
    SystemdUnit,
    SystemdUnit.Provider.of({
      stables: ["host", "name", "scope"],

      // Against the unit as it is on the host: files changed by hand, or a
      // unit stopped or disabled by hand, are put back.
      diff: ({ news, output }) =>
        Effect.gen(function* () {
          if (!isResolved(news) || output === undefined) return undefined
          if (
            hostKey(news.host) !== output.host ||
            news.name !== output.name ||
            scopeOf(news) !== output.scope
          )
            return { action: "replace", deleteFirst: true } as const
          if (filesKey(news) !== output.sha256 || restartKey(news) !== output.restartOn)
            return { action: "update" } as const
          const { seen } = yield* see(news)
          const stateOk =
            (news.enabled === undefined && news.content === undefined) ||
            wantsEnabled(news) === seen.enabled
          const runningOk =
            (news.active === undefined && news.content === undefined) ||
            wantsActive(news) === seen.active
          // A unit that runs with no record of how it was started gets one.
          const recorded = !wantsActive(news) || (yield* readMarker(news)) === startedWith(news)
          return filesMatch(news, seen) && stateOk && runningOk && recorded
            ? ({ action: "noop" } as const)
            : ({ action: "update" } as const)
        }),

      // Without state: a unit already made of exactly these files is taken
      // over as it is; any other needs `--adopt`.
      read: ({ olds, output }) =>
        Effect.gen(function* () {
          const { seen } = yield* see(olds)
          if (seen.files.size === 0) return undefined
          const attrs = attributes(olds, seen)
          if (output !== undefined) return { ...attrs, sha256: output.sha256, restartOn: output.restartOn }
          // What a unit found running was started with is not known: "" says so,
          // and reconcile restarts it once unless the host recorded it.
          const found = { ...attrs, restartOn: olds.takeover === "trust" ? restartKey(olds) : "" }
          return filesMatch(olds, seen) ? found : Unowned(found)
        }),

      reconcile: ({ news, olds, output }) =>
        Effect.gen(function* () {
          const scope = scopeOf(news)
          const root = scope === "system"
          const ctl = systemctl(scope)
          const name = quote(news.name)
          const { dir, seen } = yield* see(news)

          // A file whose comments alone changed is rewritten and reloaded, but
          // restarts nothing: what systemd runs is the same.
          let wrote = false
          let meant = false
          for (const [file, text] of filesOf(news)) {
            if (seen.files.get(file) === sha256(text)) continue
            if (!seen.files.has(file)) meant = true
            else {
              const there = yield* exec(news.host, `cat ${quote(`${dir}/${file}`)}`, {
                root,
                what: `reading ${file}`,
              })
              if (meaning(there) !== meaning(text)) meant = true
            }
            yield* write(news.host, `${dir}/${file}`, text, {
              root,
              mode: "0644",
              ...(root ? { owner: "root", group: "root" } : {}),
            })
            wrote = true
          }
          // Files it wrote before that are no longer asked for (a drop-in taken out).
          const keep = new Set(filesOf(news).map(([file]) => file))
          const gone = (olds ? filesOf(olds) : [])
            .map(([file]) => file)
            .filter((file) => !keep.has(file))
          if (gone.length > 0) {
            yield* exec(news.host, `rm -f ${gone.map((file) => quote(`${dir}/${file}`)).join(" ")}`, {
              root,
              what: `removing ${gone.join(", ")}`,
            })
            wrote = true
            meant = true
          }
          if (wrote) yield* exec(news.host, `${ctl} daemon-reload`, { root, what: "daemon-reload" })

          if (wantsEnabled(news) && !seen.enabled)
            yield* exec(news.host, `${ctl} enable ${name}`, { root, what: `enabling ${news.name}` })
          if (!wantsEnabled(news) && seen.enabled && news.content !== undefined)
            yield* exec(news.host, `${ctl} disable ${name}`, { root, what: `disabling ${news.name}` })

          // Whether what runs is what is declared: the host's record says, and
          // without one, state does (it recorded what this deploy last started);
          // a unit taken over with neither restarts once.
          const marker = yield* readMarker(news)
          const changed =
            meant ||
            (marker === ""
              ? output === undefined
                ? news.takeover !== "trust"
                : output.restartOn !== restartKey(news)
              : marker !== startedWith(news))
          if (wantsActive(news)) {
            if (!seen.active)
              yield* exec(news.host, `${ctl} start ${name}`, { root, what: `starting ${news.name}` })
            else if (changed)
              yield* exec(news.host, `${ctl} restart ${name}`, { root, what: `restarting ${news.name}` })
            yield* writeMarker(news)
          } else if (seen.active && news.active === false) {
            yield* exec(news.host, `${ctl} stop ${name}`, { root, what: `stopping ${news.name}` })
          }

          const after = yield* see(news)
          if (!filesMatch(news, after.seen)) {
            return yield* new HostError({
              host: hostKey(news.host),
              message: `${news.name}'s files do not hold what was written`,
            })
          }
          return attributes(news, after.seen)
        }),

      // Stops and disables a unit it wrote, and removes its files; a unit it
      // only added drop-ins to keeps running, without them.
      delete: ({ olds }) =>
        Effect.gen(function* () {
          const scope = scopeOf(olds)
          const root = scope === "system"
          const ctl = systemctl(scope)
          const dir = yield* unitDir(olds.host, scope)
          if (olds.content !== undefined)
            yield* run(olds.host, `${ctl} disable --now ${quote(olds.name)}`, { root })
          const paths = filesOf(olds).map(([file]) => quote(`${dir}/${file}`))
          yield* exec(
            olds.host,
            `rm -f ${paths.join(" ")} ${markerDir(scope)}/${quote(olds.name)}; rmdir ${quote(`${dir}/${olds.name}.d`)} 2>/dev/null; ${ctl} daemon-reload`,
            { root, what: `removing ${olds.name}` },
          )
        }),

      list: () => Effect.succeed([]),
    }),
  )
