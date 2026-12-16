// Host.Directory: a folder on a machine made exactly like one on the machine
// running the deploy (`source`), files and executable bits, nothing more:
// what is there and not in the source goes. Compared by a tree hash computed
// the same way on both sides, and sent whole as a tarball when it differs.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { Unowned } from "alchemy/AdoptPolicy"
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import * as Effect from "effect/Effect"
import type { Providers } from "./Providers.ts"
import { exec, type Host, HostError, hostKey, quote, sha256 } from "./Ssh.ts"

export interface DirectoryProps {
  readonly host: Host
  /** Absolute, on the host. */
  readonly path: string
  /** A folder on the machine running the deploy. */
  readonly source: string
  /**
   * Paths left out, relative to the folder (`.claude-plugin/types`): never
   * sent, and on the host neither compared nor removed, so what the host
   * makes there itself is kept.
   */
  readonly exclude?: ReadonlyArray<string>
  /** Written as root (`sudo -n`), owned by `owner`. @default false */
  readonly root?: boolean
  readonly owner?: string
  readonly group?: string
}

export interface DirectoryAttributes {
  readonly host: string
  readonly path: string
  /** Of every file's path, content and executable bit. */
  readonly tree: string
}

export type Directory = Resource<"Host.Directory", DirectoryProps, DirectoryAttributes, never, Providers>
export const Directory = Resource<Directory>("Host.Directory")

/** The files to send, relative to `source`, sorted. Symlinks and other non-files are refused. */
const filesOf = (props: DirectoryProps): Array<string> => {
  const skip = (props.exclude ?? []).map((one) => one.replace(/\/+$/, ""))
  const out: Array<string> = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = relative(props.source, full)
      if (skip.some((one) => rel === one || rel.startsWith(`${one}/`))) continue
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out.push(rel)
      else throw new Error(`${full}: only files and folders are sent, not ${entry.isSymbolicLink() ? "a link" : "this"}`)
    }
  }
  walk(props.source)
  return out.sort()
}

/**
 * The tree hash: one line per file, `<sha256> <x|-> <path>`, sorted by path,
 * hashed. The host computes the same lines with sha256sum and test -x.
 */
const localTree = (props: DirectoryProps): string =>
  sha256(
    filesOf(props)
      .map((rel) => {
        const full = join(props.source, rel)
        const exe = (statSync(full).mode & 0o100) !== 0 ? "x" : "-"
        return `${sha256(readFileSync(full))} ${exe} ${rel}\n`
      })
      .join(""),
  )

/** find(1)'s arguments that skip the excluded paths. */
const pruned = (exclude: ReadonlyArray<string> | undefined): string =>
  (exclude ?? [])
    .map((one) => `-path ${quote(`./${one.replace(/\/+$/, "")}`)} -prune -o `)
    .join("")

const remoteTree = (host: Host, path: string, root: boolean, exclude?: ReadonlyArray<string>) =>
  Effect.map(
    exec(
      host,
      `[ -d ${quote(path)} ] || { echo missing; exit 0; }
cd ${quote(path)} && find . ${pruned(exclude)}-type f -print | LC_ALL=C sort | while IFS= read -r f; do
  p=\${f#./}; s=$(sha256sum "$f" | cut -d' ' -f1); if [ -x "$f" ]; then x=x; else x=-; fi
  printf '%s %s %s\\n' "$s" "$x" "$p"
done | sha256sum | cut -d' ' -f1`,
      { root, what: `reading ${path}` },
    ),
    (out) => (out.trim() === "missing" ? undefined : out.trim()),
  )

/** The tarball of the source's files, made with the system's tar. */
const tarball = (props: DirectoryProps): Uint8Array => {
  const child = Bun.spawnSync(
    ["tar", "-c", "-C", props.source, "--owner=0", "--group=0", "--numeric-owner", "-f", "-", "--", ...filesOf(props)],
    { stdout: "pipe", stderr: "pipe" },
  )
  if (child.exitCode !== 0) throw new Error(`tar: ${child.stderr.toString()}`)
  return child.stdout
}

export const DirectoryProvider = () =>
  Provider.succeed(
    Directory,
    Directory.Provider.of({
      stables: ["host", "path"],

      diff: ({ news, output }) =>
        Effect.gen(function* () {
          if (!isResolved(news) || output === undefined) return undefined
          if (hostKey(news.host) !== output.host || news.path !== output.path)
            return { action: "replace" } as const
          const there = yield* remoteTree(news.host, news.path, news.root ?? false, news.exclude)
          return there === localTree(news) ? ({ action: "noop" } as const) : ({ action: "update" } as const)
        }),

      read: ({ olds, output }) =>
        Effect.gen(function* () {
          const path = output?.path ?? olds.path
          const tree = yield* remoteTree(olds.host, path, olds.root ?? false, olds.exclude)
          if (tree === undefined) return undefined
          const attrs = { host: hostKey(olds.host), path, tree }
          if (output !== undefined) return attrs
          return tree === localTree(olds) ? attrs : Unowned(attrs)
        }),

      reconcile: ({ news }) =>
        Effect.gen(function* () {
          const root = news.root ?? false
          const want = localTree(news)
          if ((yield* remoteTree(news.host, news.path, root, news.exclude)) !== want) {
            const owner =
              news.owner === undefined
                ? ""
                : `chown -R ${quote(`${news.owner}${news.group ? `:${news.group}` : ""}`)} "$new" && `
            // The new tree beside the old, then two renames: the folder is never half written.
            yield* exec(
              news.host,
              `set -e; p=${quote(news.path)}; mkdir -p "$(dirname "$p")"
new=$(mktemp -d "$p.alchemy.XXXXXX"); trap 'rm -rf "$new"' EXIT
tar -x --no-same-owner -C "$new" -f -; chmod 755 "$new"; ${owner}true
for keep in ${(news.exclude ?? []).map((one) => quote(one.replace(/\/+$/, ""))).join(" ")}; do
  if [ -e "$p/$keep" ]; then mkdir -p "$(dirname "$new/$keep")"; cp -a "$p/$keep" "$new/$keep"; fi
done
if [ -e "$p" ]; then mv "$p" "$p.alchemy-old"; fi
mv "$new" "$p"; trap - EXIT; rm -rf "$p.alchemy-old"`,
              { root, stdin: tarball(news), what: `writing ${news.path}` },
            )
          }
          const tree = yield* remoteTree(news.host, news.path, root, news.exclude)
          if (tree !== want) {
            return yield* new HostError({
              host: hostKey(news.host),
              message: `${news.path} does not hold what was sent`,
            })
          }
          return { host: hostKey(news.host), path: news.path, tree: want }
        }),

      delete: ({ olds, output }) =>
        Effect.asVoid(
          exec(olds.host, `rm -rf ${quote(output.path)}`, {
            root: olds.root ?? false,
            what: `removing ${output.path}`,
          }),
        ),

      list: () => Effect.succeed([]),
    }),
  )
