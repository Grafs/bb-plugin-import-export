import type { BigIntStats } from "node:fs";
import { archiveFs } from "./archive-fs.ts";
import { join, resolve } from "node:path";
import { safeRelative } from "./paths.ts";

const { lstat, readdir, realpath } = archiveFs.promises;

export type Source = { filename: string; path: string; size: number; mode: number; dev: bigint; ino: bigint; mtimeMs: number; mtimeNs: bigint; ctimeNs: bigint };
export type WalkOptions = { skip?: (name: string, path: string) => boolean; skipped?: (path: string) => void; followLinks?: boolean };
export const maxFiles = 500_000;
export const maxBytes = 256 * 1024 ** 3;

export class BackupSources {
  readonly files = new Map<string, Source>();
  private readonly names = new Set<string>();
  bytes = 0;

  private nextReport = 0;

  constructor(private readonly temporaryRoot?: string, private readonly report?: (files: number, bytes: number) => void) {}

  async collect(filename: string, path: string, options: WalkOptions = {}) {
    type Pending = { filename: string; path: string; ancestors: string[] };
    let pending: Pending[] = [{ filename, path, ancestors: [] }];
    for (let cursor = 0; cursor < pending.length;) {
      const batch = pending.slice(cursor, cursor + 64);
      cursor += batch.length;
      const results = await Promise.allSettled(batch.map(async (item): Promise<Pending[]> => {
        let { filename, path, ancestors } = item;
        if (filename === this.temporaryRoot) return [];
        let stat: BigIntStats;
        try { stat = await lstat(filename, { bigint: true }); }
        catch (error) {
          if (!ancestors.length && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
        if (stat.isSymbolicLink()) {
          if (!options.followLinks) { options.skipped?.(filename); return []; }
          try { filename = await realpath(filename); } catch { options.skipped?.(filename); return []; }
          if (filename === this.temporaryRoot) return [];
          stat = await lstat(filename, { bigint: true });
        }
        if (stat.isDirectory()) {
          const actual = resolve(filename);
          if (ancestors.includes(actual) || ancestors.length > 120) { options.skipped?.(filename); return []; }
          const parents = [...ancestors, actual];
          const children: Pending[] = [];
          for (const entry of await readdir(filename, { withFileTypes: true })) {
            const child = join(filename, entry.name);
            if (options.skip?.(entry.name, child)) continue;
            if (!safeRelative(entry.name)) { options.skipped?.(child); continue; }
            children.push({ filename: child, path: path + "/" + entry.name, ancestors: parents });
          }
          return children;
        }
        if (stat.isFile()) {
          const name = path.toLowerCase();
          if (!safeRelative(path) || this.names.has(name)) throw new Error("The selected data contains an invalid or duplicate archive path.");
          this.names.add(name);
          const size = Number(stat.size);
          this.bytes += size;
          if (this.names.size > maxFiles || this.bytes > maxBytes) throw new Error("The selected data exceeds the archive size limit.");
          this.files.set(path, { filename, path, size, mode: Number(stat.mode), dev: stat.dev, ino: stat.ino,
            mtimeMs: Number(stat.mtimeMs), mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs });
        } else options.skipped?.(filename);
        return [];
      }));
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        for (const child of result.value) pending.push(child);
      }
      if (this.report && Date.now() >= this.nextReport) {
        this.report(this.files.size, this.bytes);
        this.nextReport = Date.now() + 200;
      }
      if (cursor >= 4096) { pending = pending.slice(cursor); cursor = 0; }
    }
  }
}

export function verifySource(source: Source, stat: BigIntStats) {
  if (!stat.isFile() || source.size !== Number(stat.size) || source.dev !== stat.dev || source.ino !== stat.ino ||
      source.mode !== Number(stat.mode) || source.mtimeNs !== stat.mtimeNs || source.ctimeNs !== stat.ctimeNs) {
    throw new Error("A file changed during backup. Start the export again.");
  }
}
