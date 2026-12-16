// Against a Mac over ssh (test/mac.sh): files, folders and a launchd agent in
// the ssh user's own space. Skipped unless ALCHEMY_HOST_MAC names the Mac.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect } from "@alchemy.run/test"
import * as Test from "@alchemy.run/test/Alchemy"
import { inMemoryState } from "alchemy/State"
import * as Effect from "effect/Effect"
import { Directory, File, type Host, LaunchdJob, providers } from "../src/index.ts"
import { exec, run } from "../src/Ssh.ts"

const mac = process.env.ALCHEMY_HOST_MAC
const host: Host = { host: mac ?? "none" }
const sh = (script: string) => exec(host, script)
const { test } = Test.make({ providers: providers(), state: inMemoryState() })
const scratch = `alchemy-host-test-${process.pid}`

describe("on a Mac", { tags: ["mac"] }, () => {
  test.provider.skipIf(!mac)("files and folders, as the ssh user", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const home = (yield* sh('printf %s "$HOME"')).trim()
      const path = `${home}/.cache/${scratch}/a.conf`
      yield* stack.deploy(File("A", { host, path, content: "one\n", mode: "0640", root: false }))
      expect(yield* sh(`cat ${path}; stat -f '%Lp' ${path}`)).toBe("one\n640\n")
      yield* sh(`echo tampered > ${path}`)
      yield* stack.deploy(File("A", { host, path, content: "one\n", mode: "0640", root: false }))
      expect(yield* sh(`cat ${path}`)).toBe("one\n")

      const source = mkdtempSync(join(tmpdir(), "mac-src-"))
      mkdirSync(join(source, "bin"))
      writeFileSync(join(source, "bin/run"), "#!/bin/sh\n", { mode: 0o755 })
      writeFileSync(join(source, "b.txt"), "b\n")
      const dir = `${home}/.cache/${scratch}/dir`
      const first = yield* stack.deploy(Directory("Dir", { host, path: dir, source }))
      expect(yield* sh(`cd ${dir} && find . -type f | sort; test -x bin/run && echo exe`)).toBe("./b.txt\n./bin/run\nexe\n")
      expect((yield* stack.deploy(Directory("Dir", { host, path: dir, source }))).tree).toBe(first.tree)

      yield* stack.destroy()
      rmSync(source, { recursive: true })
      yield* sh(`rm -rf ${home}/.cache/${scratch}`)
    }),
  )

  test.provider.skipIf(!mac)("a launchd agent: loaded, restarted only when what it runs changes, removed", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const label = `com.execution-associates.alchemy-host-test.${process.pid}`
      const log = `/tmp/${label}.log`
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>echo started &gt;&gt; ${log}; exec sleep 100000</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`
      const job = (v: string) => LaunchdJob("Job", { host, label, plist, restartOn: [v] })
      const starts = () => sh(`sleep 1; grep -c started ${log}`)

      const loaded = yield* stack.deploy(job("v1"))
      expect(loaded.loaded).toBe(true)
      expect(yield* starts()).toBe("1\n")
      yield* stack.deploy(job("v1"))
      expect(yield* starts()).toBe("1\n")
      yield* stack.deploy(job("v2"))
      expect(yield* starts()).toBe("2\n")

      yield* stack.destroy()
      expect((yield* run(host, `launchctl print gui/$(id -u)/${label}`)).code).not.toBe(0)
      expect((yield* run(host, `test -e "$HOME/Library/LaunchAgents/${label}.plist"`)).code).toBe(1)
      yield* sh(`rm -f ${log}`)
    }),
  )
})
