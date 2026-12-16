// Host.LaunchdJob: a launchd job on a Mac, its plist and whether it is loaded.
// What SystemdUnit is on Linux: it restarts only when what it runs changed,
// by the host's record of what it was last started with, so a job taken
// over restarts once and is then left alone.
//
// `agent` jobs are the ssh user's own (~/Library/LaunchAgents, domain
// gui/<uid>, which needs that user logged in at the Mac); `daemon` jobs are the
// machine's (/Library/LaunchDaemons, domain system, as root with `sudo -n`).
import { Unowned } from "alchemy/AdoptPolicy"
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import * as Effect from "effect/Effect"
import type { Providers } from "./Providers.ts"
import { exec, type Host, HostError, hostKey, observe, quote, run, sha256, write } from "./Ssh.ts"

export interface LaunchdJobProps {
  readonly host: Host
  /** The job's Label, which its plist must carry: `com.example.backup`. */
  readonly label: string
  /** The plist, XML. */
  readonly plist: string
  /** @default "agent" */
  readonly scope?: "agent" | "daemon"
  /** Loaded into launchd. @default true */
  readonly loaded?: boolean
  /** Anything whose change restarts it: the sha256 of what it runs. */
  readonly restartOn?: ReadonlyArray<string>
  /**
   * A job found running when the stack first takes it over, with exactly the
   * declared files: `restart` it once (what it was started with is unknown),
   * or `trust` that it runs what is declared and only record that.
   * @default "restart"
   */
  readonly takeover?: "restart" | "trust"
}

export interface LaunchdJobAttributes {
  readonly host: string
  readonly label: string
  readonly scope: "agent" | "daemon"
  readonly sha256: string
  /** "" for a job found running, whose start nothing recorded. */
  readonly restartOn: string
  readonly loaded: boolean
}

export type LaunchdJob = Resource<"Host.LaunchdJob", LaunchdJobProps, LaunchdJobAttributes, never, Providers>
export const LaunchdJob = Resource<LaunchdJob>("Host.LaunchdJob")

const scopeOf = (props: LaunchdJobProps) => props.scope ?? "agent"
const rootOf = (props: LaunchdJobProps) => scopeOf(props) === "daemon"
const wantsLoaded = (props: LaunchdJobProps) => props.loaded ?? true
const restartKey = (props: LaunchdJobProps) => sha256(JSON.stringify(props.restartOn ?? []))
const startedWith = (props: LaunchdJobProps) => sha256(JSON.stringify([restartKey(props), props.plist]))

/** In shell: the plist's path, launchd's domain, and where the host records starts. */
const paths = (props: LaunchdJobProps) =>
  rootOf(props)
    ? {
        plist: quote(`/Library/LaunchDaemons/${props.label}.plist`),
        domain: "system",
        marker: quote(`/var/db/alchemy-host/launchd/${props.label}`),
      }
    : {
        plist: `"$HOME/Library/LaunchAgents/"${quote(`${props.label}.plist`)}`,
        domain: 'gui/$(id -u)',
        marker: `"$HOME/.local/state/alchemy-host/launchd/"${quote(props.label)}`,
      }

const plistPath = (props: LaunchdJobProps) =>
  rootOf(props)
    ? Effect.succeed(`/Library/LaunchDaemons/${props.label}.plist`)
    : Effect.map(exec(props.host, 'printf %s "$HOME"', { what: "finding the user's home" }), (home) =>
        `${home}/Library/LaunchAgents/${props.label}.plist`,
      )

const see = (props: LaunchdJobProps) =>
  Effect.gen(function* () {
    const p = paths(props)
    const file = yield* observe(props.host, yield* plistPath(props), rootOf(props))
    const state = yield* run(
      props.host,
      `if launchctl print ${p.domain}/${quote(props.label)} >/dev/null 2>&1; then echo loaded; else echo unloaded; fi; cat ${p.marker} 2>/dev/null; true`,
      { root: rootOf(props) },
    )
    const [loaded = "", marker = ""] = state.stdout.toString("utf8").split("\n")
    return { file, loaded: loaded.trim() === "loaded", marker: marker.trim() }
  })

const attributes = (props: LaunchdJobProps, loaded: boolean, restartOn = restartKey(props)) => ({
  host: hostKey(props.host),
  label: props.label,
  scope: scopeOf(props),
  sha256: sha256(props.plist),
  restartOn,
  loaded,
})

export const LaunchdJobProvider = () =>
  Provider.succeed(
    LaunchdJob,
    LaunchdJob.Provider.of({
      stables: ["host", "label", "scope"],

      // Against the job as it is on the Mac: a plist changed by hand, a job
      // unloaded by hand, or one with no record of how it was started.
      diff: ({ news, output }) =>
        Effect.gen(function* () {
          if (!isResolved(news) || output === undefined) return undefined
          if (hostKey(news.host) !== output.host || news.label !== output.label || scopeOf(news) !== output.scope)
            return { action: "replace", deleteFirst: true } as const
          if (sha256(news.plist) !== output.sha256 || restartKey(news) !== output.restartOn)
            return { action: "update" } as const
          const seen = yield* see(news)
          const ok =
            seen.file?.sha256 === sha256(news.plist) &&
            seen.loaded === wantsLoaded(news) &&
            (!wantsLoaded(news) || seen.marker === startedWith(news))
          return ok ? ({ action: "noop" } as const) : ({ action: "update" } as const)
        }),

      read: ({ olds, output }) =>
        Effect.gen(function* () {
          const seen = yield* see(olds)
          if (seen.file === undefined) return undefined
          if (output !== undefined) return { ...attributes(olds, seen.loaded), sha256: output.sha256, restartOn: output.restartOn }
          // What a job found loaded was started with is not known: "" says so.
          const found = attributes(olds, seen.loaded, olds.takeover === "trust" ? restartKey(olds) : "")
          return seen.file.sha256 === sha256(olds.plist) ? found : Unowned(found)
        }),

      reconcile: ({ news, output }) =>
        Effect.gen(function* () {
          const root = rootOf(news)
          const p = paths(news)
          const label = quote(news.label)
          const seen = yield* see(news)
          const path = yield* plistPath(news)

          const rewrite = seen.file?.sha256 !== sha256(news.plist)
          if (rewrite) {
            yield* write(news.host, path, news.plist, {
              root,
              mode: "0644",
              ...(root ? { owner: "root", group: "wheel" } : {}),
            })
            yield* exec(news.host, `plutil -lint ${p.plist} >/dev/null`, { root, what: `checking ${news.label}'s plist` })
          }

          if (!wantsLoaded(news)) {
            if (seen.loaded) yield* run(news.host, `launchctl bootout ${p.domain}/${label}`, { root })
          } else {
            // Whether what runs is what is declared: the host's record says, and
            // without one, state does; a job found loaded with neither restarts once.
            const current =
              seen.marker === ""
                ? !rewrite &&
                  (output === undefined
                    ? news.takeover === "trust"
                    : output.restartOn === restartKey(news))
                : seen.marker === startedWith(news)
            if (seen.loaded && rewrite) {
              // launchd keeps the plist it loaded: a new one is loaded again.
              yield* run(news.host, `launchctl bootout ${p.domain}/${label}`, { root })
              yield* exec(news.host, `launchctl bootstrap ${p.domain} ${p.plist}`, { root, what: `loading ${news.label}` })
            } else if (!seen.loaded) {
              yield* exec(news.host, `launchctl bootstrap ${p.domain} ${p.plist}`, { root, what: `loading ${news.label}` })
            } else if (!current) {
              yield* exec(news.host, `launchctl kickstart -k ${p.domain}/${label}`, { root, what: `restarting ${news.label}` })
            }
            yield* exec(
              news.host,
              `mkdir -p "$(dirname ${p.marker})" && printf '%s\\n' ${quote(startedWith(news))} >${p.marker}`,
              { root, what: `recording how ${news.label} was started` },
            )
          }

          const after = yield* see(news)
          if (after.file?.sha256 !== sha256(news.plist) || after.loaded !== wantsLoaded(news)) {
            return yield* new HostError({
              host: hostKey(news.host),
              message: `${news.label} is not as declared after the deploy (loaded: ${after.loaded})`,
            })
          }
          return attributes(news, after.loaded)
        }),

      delete: ({ olds }) =>
        Effect.gen(function* () {
          const p = paths(olds)
          yield* run(olds.host, `launchctl bootout ${p.domain}/${quote(olds.label)}`, { root: rootOf(olds) })
          yield* exec(olds.host, `rm -f ${p.plist} ${p.marker}`, { root: rootOf(olds), what: `removing ${olds.label}` })
        }),

      list: () => Effect.succeed([]),
    }),
  )
