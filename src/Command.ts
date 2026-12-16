// Host.Command: a script run on a machine once, and again whenever one of its
// `triggers` changes. For what has no resource of its own: `netplan generate`
// after its file changed, `sysctl --system`, a one-time migration.
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import * as Effect from "effect/Effect"
import type { Providers } from "./Providers.ts"
import { exec, type Host, hostKey, sha256 } from "./Ssh.ts"

export interface CommandProps {
  readonly host: Host
  /** A POSIX shell script. */
  readonly run: string
  /** As root (`sudo -n`). @default false */
  readonly root?: boolean
  /** Anything whose change runs it again: a file's sha256, a version. */
  readonly triggers?: ReadonlyArray<string>
  /** Run when the resource is removed. */
  readonly onDelete?: string
}

export interface CommandAttributes {
  readonly host: string
  /** Of the script and its triggers: what it last ran for. */
  readonly sha256: string
  readonly output: string
}

export type Command = Resource<"Host.Command", CommandProps, CommandAttributes, never, Providers>
export const Command = Resource<Command>("Host.Command")

const keyOf = (props: CommandProps) =>
  sha256(JSON.stringify([props.run, props.root ?? false, props.triggers ?? []]))

export const CommandProvider = () =>
  Provider.succeed(
    Command,
    Command.Provider.of({
      diff: ({ news, output }) =>
        Effect.sync(() => {
          if (!isResolved(news) || output === undefined) return undefined
          if (hostKey(news.host) !== output.host) return { action: "replace" } as const
          return keyOf(news) === output.sha256
            ? ({ action: "noop" } as const)
            : ({ action: "update" } as const)
        }),

      // Nothing on the host says a script ran: only state does.
      read: ({ output }) => Effect.succeed(output),

      reconcile: ({ news }) =>
        Effect.map(
          exec(news.host, news.run, { root: news.root ?? false, what: "the command" }),
          (output) => ({ host: hostKey(news.host), sha256: keyOf(news), output: output.slice(-4000) }),
        ),

      delete: ({ olds }) =>
        olds.onDelete === undefined
          ? Effect.void
          : Effect.asVoid(exec(olds.host, olds.onDelete, { root: olds.root ?? false, what: "onDelete" })),

      list: () => Effect.succeed([]),
    }),
  )
