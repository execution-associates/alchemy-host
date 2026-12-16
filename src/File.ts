// Host.File: one file on a machine, its bytes from the stack (`content`) or
// from a file beside it (`source`, for a binary). Only its sha256 goes into
// state, never its bytes, so a file holding a secret leaves none behind.
import { readFileSync } from "node:fs"
import { Unowned } from "alchemy/AdoptPolicy"
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type { Providers } from "./Providers.ts"
import { exec, type Host, HostError, hostKey, observe, quote, sha256, write } from "./Ssh.ts"

export interface FileProps {
  readonly host: Host
  /** Absolute. */
  readonly path: string
  /** The bytes, written as they are. Give this or `source`. */
  readonly content?: string | Redacted.Redacted<string>
  /** A file on the machine running the deploy, copied as it is. Give this or `content`. */
  readonly source?: string
  /** Octal. @default "0644" */
  readonly mode?: string
  /** Written as root (`sudo -n`), and owned by `owner` (root when not given). @default true */
  readonly root?: boolean
  readonly owner?: string
  readonly group?: string
}

export interface FileAttributes {
  readonly host: string
  readonly path: string
  readonly sha256: string
  readonly mode: string
  readonly owner: string
  readonly group: string
}

export type File = Resource<"Host.File", FileProps, FileAttributes, never, Providers>
export const File = Resource<File>("Host.File")

const bytesOf = (props: FileProps): Uint8Array | string => {
  if (props.source !== undefined) return readFileSync(props.source)
  if (props.content === undefined) throw new Error(`${props.path}: give content or source`)
  return Redacted.isRedacted(props.content) ? Redacted.value(props.content) : props.content
}

const modeOf = (props: FileProps): string => (props.mode ?? "0644").padStart(4, "0")
const rootOf = (props: FileProps): boolean => props.root ?? true

/** The owner and group a file should have; undefined leaves what the write gives. */
const ownership = (props: FileProps) =>
  props.owner !== undefined
    ? { owner: props.owner, group: props.group ?? props.owner }
    : rootOf(props)
      ? { owner: "root", group: props.group ?? "root" }
      : undefined

/** Whether what is there is what `props` asks for. */
const matches = (
  props: FileProps,
  want: string,
  seen: { sha256: string; mode: string; owner: string; group: string },
): boolean => {
  const own = ownership(props)
  return (
    seen.sha256 === want &&
    seen.mode === modeOf(props) &&
    (own === undefined || (seen.owner === own.owner && seen.group === own.group))
  )
}

export const FileProvider = () =>
  Provider.succeed(
    File,
    File.Provider.of({
      stables: ["host", "path"],

      // Against the file as it is on the host, not only as state last saw it:
      // a file changed by hand is put back.
      diff: ({ news, olds, output }) =>
        Effect.gen(function* () {
          if (!isResolved(news) || output === undefined) return undefined
          if (hostKey(news.host) !== output.host || news.path !== output.path)
            return { action: "replace" } as const
          if (olds !== undefined && rootOf(news) !== rootOf(olds)) return { action: "update" } as const
          const seen = yield* observe(news.host, news.path, rootOf(news))
          return seen !== undefined && matches(news, sha256(bytesOf(news)), seen)
            ? ({ action: "noop" } as const)
            : ({ action: "update" } as const)
        }),

      // Without state (`output` undefined, `olds` the props asked for), a file
      // that already holds what is asked for is taken over as it is; one that
      // holds anything else belongs to whoever put it there, and taking it
      // over needs `--adopt`.
      read: ({ olds, output }) =>
        Effect.gen(function* () {
          const path = output?.path ?? olds.path
          const seen = yield* observe(olds.host, path, rootOf(olds))
          if (seen === undefined) return undefined
          const attrs = { host: hostKey(olds.host), path, ...seen }
          if (output !== undefined) return attrs
          return matches(olds, sha256(bytesOf(olds)), seen) ? attrs : Unowned(attrs)
        }),

      reconcile: ({ news }) =>
        Effect.gen(function* () {
          const bytes = bytesOf(news)
          const want = sha256(bytes)
          const root = rootOf(news)
          const seen = yield* observe(news.host, news.path, root)
          if (seen === undefined || !matches(news, want, seen)) {
            yield* write(news.host, news.path, bytes, {
              root,
              mode: modeOf(news),
              ...ownership(news),
            })
          }
          const now = yield* observe(news.host, news.path, root)
          if (now === undefined || now.sha256 !== want) {
            return yield* new HostError({
              host: hostKey(news.host),
              message: `${news.path} does not hold what was written`,
            })
          }
          return { host: hostKey(news.host), path: news.path, ...now }
        }),

      delete: ({ olds, output }) =>
        exec(olds.host, `rm -f ${quote(output.path)}`, {
          root: rootOf(olds),
          what: `removing ${output.path}`,
        }).pipe(Effect.asVoid),

      // Files have no index to list them from.
      list: () => Effect.succeed([]),
    }),
  )
