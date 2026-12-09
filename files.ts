import { constants, lstatSync, renameSync, rmSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { database } from "./database.ts";
import { safeRelative } from "./paths.ts";

export async function statOptional(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; }
}

export async function entries(path: string) {
  const stat = await statOptional(path);
  return stat?.isDirectory() ? readdir(path, { withFileTypes: true }) : [];
}

export async function copyTree(source: string, destination: string, options: {
  skip?: (name: string, path: string) => boolean;
  skipped?: (path: string) => void;
  followLinks?: boolean;
  ancestors?: string[];
} = {}) {
  let stat = await statOptional(source);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    if (!options.followLinks) { options.skipped?.(source); return; }
    try { source = await realpath(source); } catch { options.skipped?.(source); return; }
    stat = await lstat(source);
  }
  if (stat.isDirectory()) {
    const actual = await realpath(source);
    const ancestors = options.ancestors ?? [];
    if (ancestors.includes(actual) || ancestors.length > 120) { options.skipped?.(source); return; }
    await mkdir(destination, { recursive: true });
    for (const item of await readdir(source, { withFileTypes: true })) {
      const path = join(source, item.name);
      if (options.skip?.(item.name, path)) continue;
      if (!safeRelative(item.name)) { options.skipped?.(path); continue; }
      await copyTree(path, join(destination, item.name), { ...options, ancestors: [...ancestors, actual] });
    }
  } else if (stat.isFile()) {
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    await chmod(destination, 0o600 | (stat.mode & 0o111));
  } else options.skipped?.(source);
}

export function excludePrivateFiles(name: string) {
  return /^(?:\.git|\.npmrc|\.env(?:\..*)?|auth(?:-secret|\.json)|credentials(?:\.json)?|secrets(?:\.json)?|logs|cache|.*\.lock\.lock|.*\.pem|.*\.pfx|.*\.key)$/i.test(name);
}

export async function snapshot(source: string, target: string) {
  const db = database(source, true);
  try { await db.backup(target); } finally { db.close(); }
}

type Swap = { destination: string; ready?: string; backup: string; hadOriginal: boolean; installed: boolean };
type DatabaseSwap = { destination: string; source: string; backup?: string; modified: boolean };

export class FileChanges {
  private readonly changes: Swap[] = [];
  private readonly databases: DatabaseSwap[] = [];
  private readonly temps: string[] = [];
  private readonly tracked = new Set<string>();
  private keepBackups = false;

  constructor(private readonly roots: string[]) {}

  private async temp(destination: string) {
    if (this.tracked.has(destination)) throw new Error("Two archive entries target the same file.");
    this.tracked.add(destination);
    const parent = dirname(destination);
    const root = this.roots.map((path) => resolve(path)).sort((a, b) => b.length - a.length).find((path) => {
      const tail = relative(path, parent);
      return tail === "" || (!tail.startsWith(`..${sep}`) && tail !== ".." && !isAbsolute(tail));
    });
    if (!root) throw new Error("Unexpected destination outside the BB and provider profiles.");
    const rootStat = await statOptional(root);
    if (rootStat && !rootStat.isDirectory()) throw new Error("A profile directory is a link or is not a directory.");
    if (!rootStat) await mkdir(root, { recursive: true });
    let path = root;
    for (const part of relative(root, parent).split(sep).filter(Boolean)) {
      path = join(path, part);
      const stat = await statOptional(path);
      if (stat && !stat.isDirectory()) throw new Error("An import destination contains a link or a non-directory path.");
      if (!stat) await mkdir(path);
    }
    const directory = await mkdtemp(join(parent, ".bb-import-"));
    this.temps.push(directory);
    return directory;
  }

  async stage(destination: string, source?: string, options: { moveSource?: boolean } = {}) {
    if (!source && !await statOptional(destination)) return;
    const dir = await this.temp(destination);
    const ready = source ? join(dir, "incoming") : undefined;
    if (source && ready) {
      if (options.moveSource) {
        try { await rename(source, ready); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
          await copyTree(source, ready);
        }
      } else await copyTree(source, ready);
    }
    this.changes.push({ destination, ready, backup: join(dir, "previous"), hadOriginal: false, installed: false });
  }

  async text(destination: string, text: string) {
    const dir = await this.temp(destination);
    const ready = join(dir, "incoming");
    await writeFile(ready, text, { mode: 0o600, flag: "wx" });
    this.changes.push({ destination, ready, backup: join(dir, "previous"), hadOriginal: false, installed: false });
  }

  async sqlite(destination: string, source: string) {
    const probe = database(source, true);
    try {
      if (probe.pragma("quick_check", { simple: true }) !== "ok") throw new Error("A plugin database in the archive is damaged.");
    } finally { probe.close(); }
    const stat = await statOptional(destination);
    if (!stat) { await this.stage(destination, source, { moveSource: true }); return; }
    if (!stat.isFile()) throw new Error("A plugin database destination is not a regular file.");
    const dir = await this.temp(destination);
    const backup = join(dir, "previous.db");
    await snapshot(destination, backup);
    this.databases.push({ destination, source, backup, modified: false });
  }

  async applyDatabases() {
    for (const change of this.databases) {
      change.modified = true;
      await snapshot(change.source, change.destination);
    }
  }

  applyFiles() {
    for (const swap of this.changes) {
      let exists = true;
      try { lstatSync(swap.destination); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; exists = false; }
      if (exists) { renameSync(swap.destination, swap.backup); swap.hadOriginal = true; }
      if (swap.ready) { renameSync(swap.ready, swap.destination); swap.installed = true; }
    }
  }

  async rollback() {
    const errors: unknown[] = [];
    for (const swap of [...this.changes].reverse()) {
      try {
        if (swap.installed) rmSync(swap.destination, { recursive: true, force: true });
        if (swap.hadOriginal) renameSync(swap.backup, swap.destination);
      } catch (error) { errors.push(error); }
    }
    for (const change of [...this.databases].reverse()) {
      try { if (change.modified && change.backup) await snapshot(change.backup, change.destination); }
      catch (error) { errors.push(error); }
    }
    this.keepBackups = errors.length > 0;
    if (this.keepBackups) throw new Error("The import failed and rollback needs attention. Recovery copies are in .bb-import-* folders beside the affected files.", { cause: errors });
  }

  async cleanup() {
    if (!this.keepBackups) await Promise.allSettled(this.temps.map((path) => rm(path, { recursive: true, force: true })));
  }
}
