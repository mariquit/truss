// Copyright (c) 2026 John Anthony Mariquit <john@mariquit.com>
// SPDX-License-Identifier: Apache-2.0

import {
  chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import type { Stats } from "node:fs";

const ROOT = import.meta.dirname;
const CATALOG = ["openai-compatible-discovery", "compaction-audit", "context-diff", "usage-breakdown"] as const;
type Plugin = (typeof CATALOG)[number];
const DISCOVERY: Plugin = "openai-compatible-discovery";
const AUDIT: Plugin = "compaction-audit";
const FILES: Record<Plugin, readonly string[]> = {
  "openai-compatible-discovery": ["package.json", "index.ts"],
  "compaction-audit": ["package.json", "src/index.ts", "src/audit.ts", "src/export.ts", "src/rpc.ts", "src/tui.ts"],
  "context-diff": ["package.json", "index.ts", "rpc.ts", "tui.ts", "src/context-diff.ts"],
  "usage-breakdown": ["package.json", "index.ts", "tui.ts", "src/usage.ts"],
};

const usage = [
  "Usage: ./install.sh [--upgrade] [--all | PLUGIN_ID ...]",
  "Without plugin IDs, opens the installer menu. Available plugins:",
  ...CATALOG.map((name) => `  ${name}`),
].join("\n");

class Exit extends Error {
  status: number;
  constructor(status: number, message = "") {
    super(message);
    this.status = status;
  }
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function info(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

function isPlugin(name: string): name is Plugin {
  return (CATALOG as readonly string[]).includes(name);
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return false;
    throw error;
  }
}

function writeMode(path: string, data: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  chmodSync(path, 0o644);
}

function sameBytes(source: string, target: string): boolean {
  const listed = info(target);
  if (!listed || listed.isSymbolicLink() || !listed.isFile()) return false;
  return readFileSync(source).equals(readFileSync(target));
}

function packaged(name: Plugin): { file: string; source: string }[] {
  return [
    ...FILES[name].map((file) => ({ file, source: join(ROOT, "plugins", name, file) })),
    { file: "LICENSE", source: join(ROOT, "LICENSE") },
    { file: "NOTICE", source: join(ROOT, "NOTICE") },
  ];
}

function copyFilters(from: string, to: string): void {
  const item = lstatSync(from);
  mkdirSync(dirname(to), { recursive: true });
  if (item.isSymbolicLink()) {
    symlinkSync(readlinkSync(from), to);
    return;
  }
  if (!item.isFile()) throw new Exit(1, `Expected a file or symlink: ${from}`);
  copyFileSync(from, to);
  chmodSync(to, item.mode & 0o777);
}

type Key = { name?: string; ctrl?: boolean };

async function choose(): Promise<Plugin[] | null> {
  const { stdin, stdout } = process;
  const selected = new Set<number>();
  let cursor = 0;
  const help = "Up/Down: move  Space: toggle  Enter: install  Esc: cancel";
  function render(): void {
    const width = stdout.columns ?? 80;
    const height = stdout.rows ?? 24;
    const options = CATALOG.map((name, index) =>
      `${index === cursor ? ">" : " "} [${selected.has(index) ? "x" : " "}] ${name}`);
    let lines = ["Truss plugin installer", ...options, help];
    if (height < lines.length || width < 32) lines = ["Resize terminal or press Esc."];
    stdout.write(`\x1b[2J\x1b[H${lines.join("\r\n")}`);
  }
  emitKeypressEvents(stdin);
  const wasRaw = Boolean(stdin.isRaw);
  let raw = false;
  try {
    stdin.setRawMode(true);
    raw = true;
    stdout.write("\x1b[?1049h\x1b[?25l");
    return await new Promise((done) => {
      function finish(names: Plugin[] | null): void {
        stdin.off("keypress", keypress);
        stdout.off("resize", render);
        done(names);
      }
      function keypress(_text: string | undefined, key: Key | undefined): void {
        if (!key?.name) return;
        if (key.ctrl && key.name === "c") return finish(null);
        if (key.name === "escape") return finish([]);
        if ((key.name === "return" || key.name === "enter") && selected.size) {
          return finish(CATALOG.filter((_, index) => selected.has(index)));
        }
        if (key.name === "up") cursor = (cursor - 1 + CATALOG.length) % CATALOG.length;
        if (key.name === "down") cursor = (cursor + 1) % CATALOG.length;
        if (key.name === "space") {
          if (!selected.delete(cursor)) selected.add(cursor);
        }
        render();
      }
      stdin.on("keypress", keypress);
      stdout.on("resize", render);
      stdin.resume();
      render();
    });
  } finally {
    if (raw) {
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdout.write("\x1b[?25h\x1b[?1049l");
    }
  }
}

function request(argv: string[]): { upgrade: boolean; names: Plugin[] } | "help" {
  let upgrade = false;
  let all = false;
  const names: Plugin[] = [];
  for (const arg of argv) {
    if (arg === "--upgrade") upgrade = true;
    else if (arg === "--all") all = true;
    else if (arg === "--help" || arg === "-h") return "help";
    else if (isPlugin(arg)) {
      if (!names.includes(arg)) names.push(arg);
    } else {
      throw new Exit(2, `Unknown argument: ${arg}\n${usage}`);
    }
  }
  if (all) {
    if (names.length) throw new Exit(2, "Use --all or plugin IDs, not both.");
    return { upgrade, names: [...CATALOG] };
  }
  return { upgrade, names };
}

function install(names: Plugin[], upgrade: boolean): void {
  const configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  const pluginsDir = join(configDir, "plugins");
  mkdirSync(configDir, { recursive: true });
  const lock = join(configDir, ".truss-install.lock");
  let locked = false;
  try {
    mkdirSync(lock, { mode: 0o700 });
    locked = true;
    chmodSync(lock, 0o700);
    if (info(pluginsDir)?.isSymbolicLink()) {
      throw new Exit(1, `Refusing to install through a symlink: ${pluginsDir}`);
    }
    mkdirSync(pluginsDir, { recursive: true });
    for (const name of names) {
      const target = join(pluginsDir, name);
      const existing = info(target);
      if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
        throw new Exit(1, `Refusing to replace a symlink or non-directory: ${target}`);
      }
    }
    if (!names.includes(AUDIT) && isRegularFile(join(pluginsDir, AUDIT, "src/tui.ts"))) {
      const text = readFileSync(join(pluginsDir, AUDIT, "src/tui.ts"), "utf8");
      for (const name of names) {
        if ((name === "context-diff" || name === "usage-breakdown") && text.includes(`name: "${name}"`)) {
          throw new Exit(1, `Compaction Audit already defines /${name}. Run ./install.sh --upgrade compaction-audit ${name} to avoid duplicate commands.`);
        }
      }
    }

    const work = mkdtempSync(join(configDir, ".addon-install."));
    const staged = join(work, "staged");
    const previous = join(work, "previous");
    const attempted: Plugin[] = [];
    let addedFilters: string | undefined;
    let committed = false;
    const finish = (keepBackups: boolean): void => {
      rmSync(staged, { recursive: true, force: true });
      let kept = false;
      try {
        rmdirSync(previous);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) kept = true;
      }
      if (kept) {
        if (keepBackups) console.log(`Backups: ${previous}`);
        return;
      }
      try {
        rmdirSync(work);
      } catch (error) {
        if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTEMPTY")) throw error;
      }
    };
    try {
      mkdirSync(staged);
      mkdirSync(previous);
      const device = lstatSync(work).dev;
      if (lstatSync(pluginsDir).dev !== device) {
        throw new Exit(1, "The plugin and staging directories must be on the same filesystem.");
      }
      const changes: Plugin[] = [];
      const unchanged: Plugin[] = [];
      let restoreMissingFilters = false;
      for (const name of names) {
        const target = join(pluginsDir, name);
        const files = packaged(name);
        const different = !info(target)?.isDirectory()
          || Boolean(info(join(target, "src"))?.isSymbolicLink())
          || files.some(({ file, source }) => !sameBytes(source, join(target, file)));
        if (!different) {
          unchanged.push(name);
          if (name === DISCOVERY && !info(join(target, "filters.json"))) restoreMissingFilters = true;
          continue;
        }
        if (info(target)) {
          if (!upgrade) {
            throw new Exit(1, `Different or incomplete installation: ${target}. Run with --upgrade to replace it with a backup.`);
          }
          if (lstatSync(target).dev !== device) {
            throw new Exit(1, `Cannot back up a plugin on another filesystem: ${target}`);
          }
        }
        const stagedPlugin = join(staged, name);
        for (const { file, source } of files) writeMode(join(stagedPlugin, file), readFileSync(source));
        if (name === DISCOVERY) {
          const current = join(target, "filters.json");
          if (info(current)) copyFilters(current, join(stagedPlugin, "filters.json"));
          else writeMode(join(stagedPlugin, "filters.json"), readFileSync(join(ROOT, "plugins", DISCOVERY, "filters.example.json")));
        }
        changes.push(name);
      }
      for (const name of changes) {
        const target = join(pluginsDir, name);
        const stagedPlugin = join(staged, name);
        const backup = join(previous, name);
        attempted.push(name);
        if (info(target)) renameSync(target, backup);
        // Test hook. Unset during normal installs. The live directory is already set aside.
        if (process.env.TRUSS_INSTALL_FAIL_PUBLISH === name) throw new Error("Injected publish failure");
        renameSync(stagedPlugin, target);
      }
      // Identity ignores filters.json. Write a missing file only after every rename has succeeded.
      if (restoreMissingFilters) {
        addedFilters = join(pluginsDir, DISCOVERY, "filters.json");
        writeMode(addedFilters, readFileSync(join(ROOT, "plugins", DISCOVERY, "filters.example.json")));
      }
      committed = true;
      for (const name of unchanged) console.log(`Already installed: ${join(pluginsDir, name)}`);
      for (const name of changes) {
        const target = join(pluginsDir, name);
        console.log(`${info(join(previous, name)) ? "Upgraded" : "Installed"}: ${target}`);
      }
    } catch (error) {
      if (addedFilters) rmSync(addedFilters, { force: true });
      for (let index = attempted.length - 1; index >= 0; index -= 1) {
        const name = attempted[index];
        const target = join(pluginsDir, name);
        const stagedPlugin = join(staged, name);
        const backup = join(previous, name);
        if (!info(stagedPlugin) && info(target)) {
          try {
            renameSync(target, stagedPlugin);
          } catch {
            continue;
          }
        }
        if (info(backup) && !info(target)) {
          try {
            renameSync(backup, target);
          } catch {
            // A later check reports the leftover backup.
          }
        }
      }
      const incomplete = attempted.some((name) => info(join(previous, name)) || !info(join(staged, name)));
      if (incomplete) {
        throw new Exit(1, `${detail(error)}\nRollback was incomplete. Recovery files: ${work}`);
      }
      finish(false);
      throw error;
    }
    finish(committed);
  } catch (error) {
    if (!locked && hasCode(error, "EEXIST")) {
      throw new Exit(1, `Could not lock the OpenCode config directory (${lock}). Another installer may be running, or the lock is stale. See WORKFLOW.md for recovery.`);
    }
    throw error;
  } finally {
    if (locked) rmdirSync(lock);
  }
}

async function main(): Promise<number> {
  const parsed = request(process.argv.slice(2));
  if (parsed === "help") {
    console.log(usage);
    return 0;
  }
  let names = parsed.names;
  if (!names.length) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      throw new Exit(1, "The installer menu requires a controlling terminal. Pass plugin IDs or --all for unattended installs.");
    }
    let selection: Plugin[] | null;
    try {
      selection = await choose();
    } catch (error) {
      throw new Exit(1, `Could not open the installer menu: ${detail(error)}. Pass plugin IDs or --all instead.`);
    }
    if (selection === null) return 130;
    names = selection;
  }
  if (names.length) install(names, parsed.upgrade);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof Exit) {
    if (error.message) console.error(error.message);
    process.exitCode = error.status;
  } else {
    console.error(detail(error));
    process.exitCode = 1;
  }
}
