import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "opencode-installer-"))
  const config = join(root, "opencode")
  const discovery = join(config, "plugins/openai-compatible-discovery")
  const audit = join(config, "plugins/compaction-audit")
  const install = (args: string[], path = process.env.PATH, extra: Record<string, string> = {}) => Bun.spawnSync(
    ["bash", join(import.meta.dir, "../install.sh"), ...args],
    { env: { ...process.env, XDG_CONFIG_HOME: root, PATH: path, ...extra } },
  )
  return { root, discovery, audit, install }
}

test("upgrades legacy directories and preserves filters and complete backups", () => {
  const { root, discovery, audit, install } = fixture()
  try {
    mkdirSync(discovery, { recursive: true })
    mkdirSync(join(audit, "src"), { recursive: true })
    writeFileSync(join(discovery, "index.ts"), "old discovery")
    writeFileSync(join(discovery, "filters.json"), '{"gateway":{"exclude":["old-model"]}}\n')
    writeFileSync(join(audit, "src/index.ts"), "old audit")
    writeFileSync(join(audit, "notes.txt"), "local notes")

    expect(install(["--all"]).exitCode).toBe(1)
    const result = install(["--upgrade", "--all"])
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
    const backup = result.stdout.toString().match(/^Backups: (.+)$/m)?.[1]
    if (!backup) throw new Error("Installer did not report the backup path")
    expect(backup).toStartWith(join(root, "opencode/.addon-install."))
    expect(readFileSync(join(backup, "openai-compatible-discovery/index.ts"), "utf8")).toBe("old discovery")
    expect(readFileSync(join(backup, "compaction-audit/src/index.ts"), "utf8")).toBe("old audit")
    expect(readFileSync(join(backup, "compaction-audit/notes.txt"), "utf8")).toBe("local notes")
    expect(readFileSync(join(discovery, "filters.json"), "utf8")).toBe('{"gateway":{"exclude":["old-model"]}}\n')
    expect(readFileSync(join(audit, "src/index.ts"), "utf8")).toBe(
      readFileSync(join(import.meta.dir, "../plugins/compaction-audit/src/index.ts"), "utf8"),
    )

    const rerun = install(["--upgrade", "--all"])
    expect(rerun.exitCode).toBe(0)
    expect(rerun.stdout.toString()).not.toContain("Backups:")
    expect(rerun.stdout.toString()).toContain(`Already installed: ${discovery}`)
    expect(rerun.stdout.toString()).toContain(`Already installed: ${audit}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("restores both old directories when publishing the second plugin fails", () => {
  const { root, discovery, audit, install } = fixture()
  try {
    expect(install(["--all"]).exitCode).toBe(0)
    writeFileSync(join(discovery, "index.ts"), "old discovery")
    writeFileSync(join(audit, "src/index.ts"), "old audit")

    const result = install(["--upgrade", "--all"], process.env.PATH, { TRUSS_INSTALL_FAIL_PUBLISH: "compaction-audit" })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("Injected publish failure")
    expect(result.stderr.toString()).not.toContain("Rollback was incomplete")
    expect(readFileSync(join(discovery, "index.ts"), "utf8")).toBe("old discovery")
    expect(readFileSync(join(audit, "src/index.ts"), "utf8")).toBe("old audit")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("refuses a symlinked plugin directory without installing the other plugin", () => {
  const { root, discovery, audit, install } = fixture()
  try {
    mkdirSync(join(root, "opencode/plugins"), { recursive: true })
    const external = join(root, "external")
    mkdirSync(external)
    writeFileSync(join(external, "package.json"), "do not replace")
    symlinkSync(external, audit)

    const result = install(["--upgrade", "--all"])
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("Refusing to replace a symlink or non-directory")
    expect(existsSync(discovery)).toBe(false)
    expect(readFileSync(join(audit, "package.json"), "utf8")).toBe("do not replace")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("installs and upgrades only the selected plugin IDs", () => {
  const { root, discovery, audit, install } = fixture()
  try {
    const plugins = join(root, "opencode/plugins")
    const diff = join(plugins, "context-diff")
    const usage = join(plugins, "usage-breakdown")
    expect(install(["context-diff", "usage-breakdown", "context-diff"]).exitCode).toBe(0)
    expect(existsSync(join(diff, "index.ts"))).toBe(true)
    expect(existsSync(join(usage, "index.ts"))).toBe(true)
    expect(existsSync(discovery)).toBe(false)
    expect(existsSync(audit)).toBe(false)
    writeFileSync(join(diff, "index.ts"), "local change")
    const result = install(["--upgrade", "usage-breakdown"])
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).not.toContain("Backups:")
    expect(readFileSync(join(diff, "index.ts"), "utf8")).toBe("local change")
    expect(install(["--all", "context-diff"]).exitCode).toBe(2)
    expect(install(["unknown-plugin"]).exitCode).toBe(2)
    expect(existsSync(audit)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function driveMenu(root: string, keys: string): Promise<{ exitCode: number; output: string }> {
  const chunks: Buffer[] = []
  let sent = false
  const proc = Bun.spawn(["bash", join(import.meta.dir, "../install.sh")], {
    env: { ...process.env, XDG_CONFIG_HOME: root, TERM: "xterm" },
    terminal: {
      cols: 80,
      rows: 24,
      data(terminal, data) {
        chunks.push(Buffer.from(data))
        if (!sent && Buffer.concat(chunks).includes("Space: toggle")) {
          sent = true
          terminal.write(keys)
        }
      },
    },
  })
  return new Promise((resolve) => {
    const timer = setTimeout(() => proc.kill(), 15_000)
    void proc.exited.then((exitCode) => {
      clearTimeout(timer)
      resolve({ exitCode: exitCode ?? 1, output: Buffer.concat(chunks).toString() })
    })
  })
}

test("the terminal menu toggles multiple plugins and Escape cancels", async () => {
  const { root } = fixture()
  try {
    const cancel = await driveMenu(root, " \x1b")
    if (cancel.exitCode !== 0) throw new Error(cancel.output)
    expect(existsSync(join(root, "opencode"))).toBe(false)

    const result = await driveMenu(root, " \x1bOA   \r")
    if (result.exitCode !== 0) throw new Error(result.output)
    expect(existsSync(join(root, "opencode/plugins/openai-compatible-discovery/index.ts"))).toBe(true)
    expect(existsSync(join(root, "opencode/plugins/usage-breakdown/index.ts"))).toBe(true)
    expect(existsSync(join(root, "opencode/plugins/context-diff"))).toBe(false)
    expect(existsSync(join(root, "opencode/plugins/compaction-audit"))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, { timeout: 20_000 })

test("refuses a held install lock and releases it after a successful run", () => {
  const { root, discovery, install } = fixture()
  try {
    const config = join(root, "opencode")
    const lock = join(config, ".truss-install.lock")
    mkdirSync(config, { recursive: true })
    mkdirSync(lock)
    const blocked = install(["openai-compatible-discovery"])
    expect(blocked.exitCode).toBe(1)
    expect(blocked.stderr.toString()).toContain(`Could not lock the OpenCode config directory (${lock})`)
    expect(existsSync(discovery)).toBe(false)
    expect(existsSync(lock)).toBe(true)
    rmSync(lock, { recursive: true })
    expect(install(["openai-compatible-discovery"]).exitCode).toBe(0)
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(join(discovery, "index.ts"))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("requires a bundled Audit copy to be upgraded before installing a duplicate command", () => {
  const { root, audit, install } = fixture()
  try {
    const diff = join(root, "opencode/plugins/context-diff")
    expect(install(["compaction-audit"]).exitCode).toBe(0)
    writeFileSync(join(audit, "src/tui.ts"), 'const command = { slash: { name: "context-diff" } }\n')
    const result = install(["context-diff"])
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("Compaction Audit already defines /context-diff")
    expect(existsSync(diff)).toBe(false)
    expect(install(["--upgrade", "compaction-audit", "context-diff"]).exitCode).toBe(0)
    expect(existsSync(join(diff, "index.ts"))).toBe(true)
    expect(readFileSync(join(audit, "src/tui.ts"), "utf8")).not.toContain('name: "context-diff"')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
