// Against the sandbox itself over ssh (test/sshd.sh): real files, real units.
import { describe, expect } from "@alchemy.run/test"
import * as Test from "@alchemy.run/test/Alchemy"
import { inMemoryState } from "alchemy/State"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Command, Directory, File, type Host, providers, SystemdUnit } from "../src/index.ts"
import { exec, run } from "../src/Ssh.ts"

const host: Host = {
  host: "127.0.0.1",
  user: process.env.USER ?? "dev",
  identityFile: `${process.env.HOME}/.ssh/test_ed25519`,
}
const sh = (script: string, root = true) => exec(host, script, { root })
const dir = `/opt/alchemy-host-test-${process.pid}`

const { test } = Test.make({ providers: providers(), state: inMemoryState() })

describe("Host.File", { tags: ["local"] }, () => {
  test.provider("writes, leaves alone, rewrites, keeps secrets out of state, removes", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const path = `${dir}/a.conf`
      const one = yield* stack.deploy(File("A", { host, path, content: "one\n", mode: "0640" }))
      expect(yield* sh(`cat ${path}; stat -c '%a %U' ${path}`)).toBe("one\n640 root\n")
      expect(one.mode).toBe("0640")

      // Unchanged: nothing is written (the file's change time stays).
      const before = yield* sh(`stat -c %Z ${path}`)
      yield* Effect.sleep("1100 millis")
      yield* stack.deploy(File("A", { host, path, content: "one\n", mode: "0640" }))
      expect(yield* sh(`stat -c %Z ${path}`)).toBe(before)

      // Changed outside the stack: put back.
      yield* sh(`echo tampered > ${path}`)
      yield* stack.deploy(File("A", { host, path, content: "one\n", mode: "0640" }))
      expect(yield* sh(`cat ${path}`)).toBe("one\n")

      const secret = yield* stack.deploy(
        File("A", { host, path, content: Redacted.make("hunter2\n"), mode: "0600" }),
      )
      expect(yield* sh(`cat ${path}`)).toBe("hunter2\n")
      expect(JSON.stringify(secret)).not.toContain("hunter2")

      yield* stack.destroy()
      expect((yield* run(host, `test -e ${path}`, { root: true })).code).toBe(1)
    }),
  )

  test.provider("takes over a file already holding its bytes; refuses one holding others", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const same = `${dir}/same.conf`
      const other = `${dir}/other.conf`
      yield* sh(`mkdir -p ${dir}; printf 'x\\n' > ${same}; chmod 644 ${same}; printf 'mine\\n' > ${other}`)
      yield* stack.deploy(File("Same", { host, path: same, content: "x\n" }))
      const refused = yield* Effect.exit(
        stack.deploy(File("Other", { host, path: other, content: "theirs\n" })),
      )
      expect(refused._tag).toBe("Failure")
      expect(yield* sh(`cat ${other}`)).toBe("mine\n")
      yield* stack.destroy()
      yield* sh(`rm -rf ${dir}`)
    }),
  )
})

describe("Host.SystemdUnit", { tags: ["local"] }, () => {
  test.provider("starts, restarts only on its files or restartOn, drops a drop-in, removes", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const name = `alchemy-host-test-${process.pid}.service`
      const content = `[Service]\nExecStart=/bin/sh -c 'echo started >> /tmp/${name}.log; exec sleep infinity'\n\n[Install]\nWantedBy=multi-user.target\n`
      const unit = (props: { restartOn?: string[]; dropIns?: Record<string, string> } = {}) =>
        SystemdUnit("Unit", { host, name, content, ...props })
      const starts = () => sh(`sleep 0.5; grep -c started /tmp/${name}.log`)

      const first = yield* stack.deploy(unit({ restartOn: ["v1"] }))
      expect(first.active).toBe(true)
      expect(first.enabled).toBe(true)
      expect(yield* starts()).toBe("1\n")

      yield* stack.deploy(unit({ restartOn: ["v1"] }))
      expect(yield* starts()).toBe("1\n")

      yield* stack.deploy(unit({ restartOn: ["v2"] }))
      expect(yield* starts()).toBe("2\n")

      yield* stack.deploy(unit({ restartOn: ["v2"], dropIns: { "10-env.conf": "[Service]\nEnvironment=A=1\n" } }))
      expect(yield* starts()).toBe("3\n")
      expect(yield* sh(`systemctl show -p Environment --value ${name}`)).toBe("A=1\n")

      yield* stack.deploy(unit({ restartOn: ["v2"] }))
      expect(yield* sh(`systemctl show -p Environment --value ${name}`)).toBe("\n")
      const restarts = yield* starts()

      // A change to its comments alone rewrites the file and restarts nothing.
      yield* stack.deploy(
        SystemdUnit("Unit", { host, name, content: `# a note\n${content}`, restartOn: ["v2"] }),
      )
      expect(yield* sh(`head -1 /etc/systemd/system/${name}`)).toBe("# a note\n")
      expect(yield* starts()).toBe(restarts)
      expect((yield* run(host, `test -e /etc/systemd/system/${name}.d/10-env.conf`)).code).toBe(1)

      yield* stack.destroy()
      expect((yield* run(host, `systemctl is-active ${name}`)).code).not.toBe(0)
      expect((yield* run(host, `test -e /etc/systemd/system/${name}`)).code).toBe(1)
      yield* sh(`rm -f /tmp/${name}.log`)
    }),
  )
})

describe("Host.SystemdUnit takeover", { tags: ["local"] }, () => {
  test.provider("a running unit taken over with no state restarts once, so it runs what is declared", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const name = `alchemy-host-takeover-${process.pid}.service`
      const content = `[Service]\nExecStart=/bin/sh -c 'echo started >> /tmp/${name}.log; exec sleep infinity'\n`
      yield* sh(`printf '%b' ${JSON.stringify(content)} > /etc/systemd/system/${name} && systemctl daemon-reload && systemctl start ${name}`)
      const unit = () => SystemdUnit("Taken", { host, name, content, enabled: false, active: true, restartOn: ["v1"] })
      yield* stack.deploy(unit())
      expect(yield* sh(`sleep 0.5; grep -c started /tmp/${name}.log`)).toBe("2\n")
      yield* stack.deploy(unit())
      expect(yield* sh(`sleep 0.5; grep -c started /tmp/${name}.log`)).toBe("2\n")

      // A lost record is written again from state, with no restart.
      yield* sh(`rm /var/lib/alchemy-host/units/${name}`)
      yield* stack.deploy(unit())
      expect(yield* sh(`sleep 0.5; grep -c started /tmp/${name}.log`)).toBe("2\n")
      expect((yield* run(host, `test -s /var/lib/alchemy-host/units/${name}`, { root: true })).code).toBe(0)

      yield* stack.destroy()
      expect((yield* run(host, `test -e /var/lib/alchemy-host/units/${name}`, { root: true })).code).toBe(1)
      yield* sh(`rm -f /tmp/${name}.log`)
    }),
  )
})

describe("Host.SystemdUnit takeover, trusted", { tags: ["local"] }, () => {
  test.provider("a running unit taken over with takeover: trust is recorded, not restarted", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const name = `alchemy-host-trusted-${process.pid}.service`
      const content = `[Service]\nExecStart=/bin/sh -c 'echo started >> /tmp/${name}.log; exec sleep infinity'\n`
      yield* sh(`printf '%b' ${JSON.stringify(content)} > /etc/systemd/system/${name} && systemctl daemon-reload && systemctl start ${name}`)
      const unit = (v: string) =>
        SystemdUnit("Trusted", { host, name, content, enabled: false, active: true, restartOn: [v], takeover: "trust" })
      yield* stack.deploy(unit("v1"))
      expect(yield* sh(`sleep 0.5; grep -c started /tmp/${name}.log`)).toBe("1\n")
      // Trusted once taken over; a change to what it runs still restarts it.
      yield* stack.deploy(unit("v2"))
      expect(yield* sh(`sleep 0.5; grep -c started /tmp/${name}.log`)).toBe("2\n")
      yield* stack.destroy()
      yield* sh(`rm -f /tmp/${name}.log`)
    }),
  )
})

describe("Host.Command", { tags: ["local"] }, () => {
  test.provider("runs once, and again only when a trigger changes", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const log = `/tmp/alchemy-host-command-${process.pid}`
      const cmd = (v: string) => Command("Cmd", { host, run: `echo ran >> ${log}`, triggers: [v] })
      yield* stack.deploy(cmd("a"))
      yield* stack.deploy(cmd("a"))
      expect(yield* sh(`grep -c ran ${log}`, false)).toBe("1\n")
      yield* stack.deploy(cmd("b"))
      expect(yield* sh(`grep -c ran ${log}`, false)).toBe("2\n")
      yield* stack.destroy()
      yield* sh(`rm -f ${log}`, false)
    }),
  )
})

describe("Host.Directory", { tags: ["local"] }, () => {
  test.provider("makes a folder like the source: files, executable bits, nothing else", (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy()
      const source = mkdtempSync(join(tmpdir(), "dir-src-"))
      mkdirSync(join(source, "bin"))
      mkdirSync(join(source, "types"))
      writeFileSync(join(source, "a.txt"), "a\n")
      writeFileSync(join(source, "bin/run"), "#!/bin/sh\n", { mode: 0o755 })
      writeFileSync(join(source, "types/skip.d.ts"), "x")
      const path = `/tmp/alchemy-host-dir-${process.pid}`
      const dir = () => Directory("Dir", { host, path, source, exclude: ["types"] })

      const first = yield* stack.deploy(dir())
      expect(yield* sh(`cd ${path} && find . -type f | sort; test -x bin/run && echo exe`, false)).toBe(
        "./a.txt\n./bin/run\nexe\n",
      )

      // Unchanged: the same tree, nothing sent.
      const again = yield* stack.deploy(dir())
      expect(again.tree).toBe(first.tree)

      // What the host makes in an excluded path is neither compared nor removed.
      yield* sh(`mkdir -p ${path}/types && echo host > ${path}/types/made.d.ts`, false)
      expect((yield* stack.deploy(dir())).tree).toBe(first.tree)

      // A stray file on the host goes; a changed source file arrives.
      yield* sh(`touch ${path}/stray`, false)
      writeFileSync(join(source, "a.txt"), "b\n")
      yield* stack.deploy(dir())
      expect(yield* sh(`cd ${path} && find . -type f | sort; cat a.txt`, false)).toBe(
        "./a.txt\n./bin/run\n./types/made.d.ts\nb\n",
      )

      yield* stack.destroy()
      expect((yield* run(host, `test -e ${path}`)).code).toBe(1)
      rmSync(source, { recursive: true })
    }),
  )
})
