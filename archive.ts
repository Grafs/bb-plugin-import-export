import { createHash } from "node:crypto";
import { archiveFs } from "./archive-fs.ts";
import { lstat, mkdir, open, rm, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import * as yauzl from "yauzl";
import { BackupSources, maxBytes, maxFiles } from "./backup-sources.ts";
import { ArchiveWorkers, type ExtractItem } from "./archive-workers.ts";
import { writeArchive } from "./zip-writer.ts";
import { categorySchema, manifestSchema, type Category, type Manifest, type ReportProgress } from "./model.ts";
import { safeRelative } from "./paths.ts";

const { createWriteStream } = archiveFs;
const manifestFile = "manifest.json";
const maxManifestBytes = 8 * 1024 * 1024;
const readBlockSize = 256 * 1024;

// The ZIP reader requests each directory header and filename separately.
class BufferedZipReader extends yauzl.RandomAccessReader {
  private readonly blocks = new Map<number, Promise<Buffer>>();

  constructor(private readonly file: FileHandle) { super(); }

  async slice(position: number, length: number): Promise<Buffer> {
    if (!length) return Buffer.alloc(0);
    const start = Math.floor(position / readBlockSize) * readBlockSize;
    let block = this.blocks.get(start);
    if (!block) {
      const buffer = Buffer.allocUnsafe(readBlockSize);
      block = this.file.read(buffer, 0, buffer.length, start).then(({ bytesRead }) => buffer.subarray(0, bytesRead));
      this.blocks.set(start, block);
      if (this.blocks.size > 16) this.blocks.delete(this.blocks.keys().next().value!);
    }
    const bytes = await block;
    const part = bytes.subarray(position - start, position - start + length);
    if (part.length === length || bytes.length < readBlockSize) return part;
    return Buffer.concat([part, await this.slice(position + part.length, length - part.length)]);
  }

  override read(buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | null, bytesRead?: number) => void) {
    void this.slice(position, length).then(bytes => callback(null, bytes.copy(buffer, offset)), callback);
  }

  override _readStreamForRange(start: number, end: number) {
    return Readable.from(this.chunks(start, end), { objectMode: false });
  }

  private async *chunks(start: number, end: number) {
    for (let position = start; position < end;) {
      const block = Buffer.allocUnsafe(Math.min(readBlockSize, end - position));
      const { bytesRead } = await this.file.read(block, 0, block.length, position);
      if (!bytesRead) throw new Error("An archive entry ended unexpectedly.");
      position += bytesRead;
      yield block.subarray(0, bytesRead);
    }
  }
}

function counter(report: ReportProgress | undefined, phase: "Writing archive" | "Restoring files", totalFiles: number, totalBytes: number) {
  let files = 0, bytes = 0, next = 0;
  report?.({ phase, files, bytes, totalFiles, totalBytes });
  return (count: number, size: number) => {
    files += count;
    bytes += size;
    const now = Date.now();
    if (report && (now >= next || files === totalFiles)) {
      report({ phase, files, bytes, totalFiles, totalBytes });
      next = now + 200;
    }
  };
}

export async function writeZip(stage: string, output: string, manifest: Manifest, sources = new BackupSources(), report?: ReportProgress) {
  const metadata = Buffer.from(JSON.stringify(manifestSchema.parse(manifest)));
  if (metadata.length > maxManifestBytes) throw new Error("The archive has too much metadata.");
  for (const category of manifest.categories) await sources.collect(join(stage, category), category);
  for (const category of manifest.categories) if (!sources.files.has(category + "/data.json")) throw new Error("A category is missing its data file.");
  if (metadata.length + sources.bytes > maxBytes) throw new Error("The selected data exceeds the archive size limit.");
  const file = await open(output, "wx", 0o600);
  const progress = counter(report, "Writing archive", sources.files.size + 1, sources.bytes + metadata.length);
  try {
    try { await writeArchive(file, metadata, sources.files.values(), size => progress(1, size)); }
    finally { await file.close(); }
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  }
}

export type Archive = {
  manifest: Manifest;
  fingerprint: string;
  filenames: Iterable<string>;
  has(path: string): boolean;
  json(path: string, maxBytes?: number): Promise<unknown>;
  extract(stage: string, selection: Category[], include?: (path: string) => boolean, report?: ReportProgress): Promise<void>;
};

export async function readZip<T>(file: string, action: (archive: Archive) => Promise<T>) {
  if (!(await lstat(file)).isFile()) throw new Error("Select a regular BB backup archive.");
  const handle = await open(file, "r");
  let zip: yauzl.ZipFile | undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Select a regular BB backup archive.");
    const reader = new BufferedZipReader(handle);
    const archive = zip = await yauzl.fromRandomAccessReaderPromise(reader, stat.size, {
      lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true,
    });
    if (archive.entryCount > maxFiles + 1) throw new Error("The archive has too many files.");
    const entries = new Map<string, yauzl.Entry>();
    const used = new Set<string>();
    let total = 0;
    for await (const entry of archive.eachEntry()) {
      const path = entry.fileName;
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (!safeRelative(path) || entry.isEncrypted() || (kind !== 0 && kind !== 0o100000)) throw new Error("The archive contains an unsafe entry.");
      if (used.has(path.toLowerCase())) throw new Error("The archive contains duplicate paths.");
      used.add(path.toLowerCase());
      total += entry.uncompressedSize;
      if (!Number.isSafeInteger(total) || total > maxBytes) throw new Error("The archive exceeds the size limit.");
      entries.set(path, entry);
    }
    const record = entries.get(manifestFile);
    if (!record || record.uncompressedSize > maxManifestBytes) throw new Error("This is not a supported BB backup archive.");
    async function read(entry: yauzl.Entry) {
      const chunks: Buffer[] = [];
      let checksum = 0;
      for await (const item of await archive.openReadStreamPromise(entry)) {
        const chunk = item as Buffer;
        checksum = crc32(chunk, checksum);
        chunks.push(chunk);
      }
      if (checksum !== entry.crc32) throw new Error("An archive entry is damaged.");
      return Buffer.concat(chunks).toString("utf8");
    }
    const metadata = await read(record);
    const manifest = manifestSchema.parse(JSON.parse(metadata));
    if (new Set(manifest.mappings.map((item) => item.id)).size !== manifest.mappings.length) throw new Error("The archive contains duplicate path mappings.");
    const fingerprint = createHash("sha256").update(metadata).update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`).digest("hex");
    for (const [path, entry] of entries) {
      if (path === manifestFile) continue;
      const key = categorySchema.safeParse(path.split("/")[0]);
      if (!path.includes("/") || !key.success || !manifest.categories.includes(key.data)) throw new Error("The archive contains an unexpected category.");
      for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
        if (used.has(parent.toLowerCase())) throw new Error("The archive has a file and a folder with the same name.");
      }
      if (!entry.canDecodeFileData()) throw new Error("The archive uses an unsupported compression method.");
    }
    for (const category of manifest.categories) if (!entries.has(`${category}/data.json`)) throw new Error("A category is missing its data file.");

    return await action({ manifest, fingerprint, has: path => entries.has(path), get filenames() { return entries.keys(); }, async json(path, maxBytes = Infinity) {
      const entry = entries.get(path);
      if (!entry) throw new Error("A category is missing its data file.");
      if (entry.uncompressedSize > maxBytes) throw new Error("An archive metadata file is too large.");
      return JSON.parse(await read(entry));
    }, async extract(stage, selection, include, report) {
      const directories = new Map<string, Promise<unknown>>();
      const small: ExtractItem[] = [];
      const large: [string, yauzl.Entry][] = [];
      for (const [path, entry] of entries) {
        if (!selection.some(category => path.startsWith(category + "/")) || (include && !include(path))) continue;
        if (entry.uncompressedSize <= readBlockSize && entry.compressedSize <= readBlockSize) {
          small.push({ output: join(stage, path), offset: entry.relativeOffsetOfLocalHeader, compressed: entry.compressedSize,
            size: entry.uncompressedSize, checksum: entry.crc32, method: entry.compressionMethod, mode: 0o600 | ((entry.externalFileAttributes >>> 16) & 0o111) });
        } else large.push([path, entry]);
      }
      const progress = counter(report, "Restoring files", small.length + large.length, small.reduce((n, e) => n + e.size, 0) + large.reduce((n, [, e]) => n + e.uncompressedSize, 0));
      const workers = new ArchiveWorkers(Math.min(8, Math.ceil(small.length / 64)), handle.fd);
      const pending = large.values();
      let next = 0, stopped = false;
      async function extractSmall(index: number) {
        while (!stopped && next < small.length) {
          const batch = small.slice(next, next + 64);
          next += batch.length;
          await workers.run(index, batch);
          progress(batch.length, batch.reduce((n, item) => n + item.size, 0));
        }
      }
      async function worker() {
        for (const [path, entry] of pending) {
          if (stopped) return;
          const output = join(stage, path);
          const parent = dirname(output);
          let ready = directories.get(parent);
          if (!ready) directories.set(parent, ready = mkdir(parent, { recursive: true }));
          await ready;
          const mode = 0o600 | ((entry.externalFileAttributes >>> 16) & 0o111);
          let sum = 0;
          const checked = new Transform({ transform(chunk: Buffer, _, done) {
            sum = crc32(chunk, sum);
            done(null, chunk);
          }, flush(done) { done(sum === entry.crc32 ? undefined : new Error("An archive entry is damaged.")); } });
          await pipeline(await archive.openReadStreamPromise(entry), checked, createWriteStream(output, { flags: "wx", mode }));
          progress(1, entry.uncompressedSize);
        }
      }
      try {
        const jobs = [...Array.from({ length: workers.count }, (_, i) => extractSmall(i)), worker(), worker()];
        const results = await Promise.allSettled(jobs.map(job => job.catch(error => { stopped = true; throw error; })));
        for (const result of results) if (result.status === "rejected") throw result.reason;
      } finally { await workers.close(); }
    } });
  } finally {
    zip?.close();
    await handle.close();
  }
}
