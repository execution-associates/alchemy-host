// Alchemy resources for a machine you already run, reached over ssh: files,
// folders, systemd units (Linux), launchd jobs (macOS) and commands. Merge `providers()` into a stack's providers.
import * as Provider from "alchemy/Provider"
import * as Layer from "effect/Layer"
import { Command, CommandProvider } from "./Command.ts"
import { Directory, DirectoryProvider } from "./Directory.ts"
import { File, FileProvider } from "./File.ts"
import { LaunchdJob, LaunchdJobProvider } from "./LaunchdJob.ts"
import { Providers } from "./Providers.ts"
import { SystemdUnit, SystemdUnitProvider } from "./SystemdUnit.ts"

export { Command, type CommandAttributes, type CommandProps } from "./Command.ts"
export { Directory, type DirectoryAttributes, type DirectoryProps } from "./Directory.ts"
export { File, type FileAttributes, type FileProps } from "./File.ts"
export { LaunchdJob, type LaunchdJobAttributes, type LaunchdJobProps } from "./LaunchdJob.ts"
export { exec, type Host, HostError, hostKey, quote, run } from "./Ssh.ts"
export { SystemdUnit, type SystemdUnitAttributes, type SystemdUnitProps } from "./SystemdUnit.ts"
export { Providers }

export const providers = () =>
  Layer.effect(Providers, Provider.collection([File, Directory, SystemdUnit, LaunchdJob, Command])).pipe(
    Layer.provide(Layer.mergeAll(
      FileProvider(),
      DirectoryProvider(),
      SystemdUnitProvider(),
      LaunchdJobProvider(),
      CommandProvider(),
    )),
  )
