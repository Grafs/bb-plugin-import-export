import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import * as yauzl from "yauzl";
import { ZipFile } from "yazl";
import { categorySchema, manifestSchema, type Category, type Manifest } from "./model.ts";
import { safeRelative } from "./paths.ts";

const manifestFile = "manifest.json";
const maxManifestBytes = 8 * 1024 * 1024;
const maxFiles = 500_000;
const maxBytes = 256 * 1024 ** 3;
const readBlockSize = 256 * 1024;

// The ZIP reader requests each directory header and filename separately.
class BufferedZipReader extends yauzl.RandomAccessReader {
  private block: Buffer = Buffer.alloc(0);
  private blockStart = 0;

  constructor(private readonly file: FileHandle) { super(); }

  override read(buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | null, bytesRead?: number) => void) {
    const start = position - this.blockStart;
    if (start >= 0 && start + length <= this.block.length) {
      this.block.copy(buffer, offset, start, start + length);
      queueMicrotask(() => callback(null, length));
      return;
    }
    const block = Buffer.allocUnsafe(Math.max(length, readBlockSize));
    void this.file.read(block, 0, block.length, position).then(({ bytesRead }) => {
      this.block = block.subarray(0, bytesRead);
      this.blockStart = position;
      callback(null, this.block.copy(buffer, offset, 0, Math.min(length, bytesRead)));
    }, callback);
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

export async function writeZip(stage: string, output: string, manifest: Manifest) {
  const archive = new ZipFile();
  const stream = pipeline(archive.outputStream, createWriteStream(output, { flags: "wx", mode: 0o600 }));
  archive.on("error", (error) => (archive.outputStream as NodeJS.ReadableStream & { destroy(error: Error): void }).destroy(error));
  const finished = stream.then(() => null, (error: Error) => error);
  let count = 0;
  let size = 0;
  const add = async (relative: string) => {
    for (const entry of await readdir(join(stage, relative), { withFileTypes: true })) {
      const path = `${relative}/${entry.name}`;
      if (!safeRelative(path)) throw new Error("The selected data includes a filename that cannot be used across platforms.");
      if (entry.isDirectory()) await add(path);
      if (entry.isFile()) {
        const filename = join(stage, path);
        const stat = await lstat(filename);
        size += stat.size;
        if (++count > maxFiles || size > maxBytes) throw new Error("The selected data exceeds the archive size limit.");
        archive.addFile(filename, path);
      }
    }
  };
  try {
    const metadata = Buffer.from(JSON.stringify(manifestSchema.parse(manifest)));
    if (metadata.length > maxManifestBytes) throw new Error("The archive has too much metadata.");
    archive.addBuffer(metadata, manifestFile);
    for (const category of manifest.categories) await add(category);
    archive.end();
  } catch (error) {
    archive.emit("error", error);
    await finished;
    throw error;
  }
  const error = await finished;
  if (error) throw error;
}

export type Archive = {
  manifest: Manifest;
  fingerprint: string;
  filenames: Iterable<string>;
  json(path: string, maxBytes?: number): Promise<unknown>;
  extract(stage: string, selection: Category[], include?: (path: string) => boolean): Promise<void>;
};

export async function readZip<T>(file: string, action: (archive: Archive) => Promise<T>) {
  if (!(await lstat(file)).isFile()) throw new Error("Select a regular BB backup archive.");
  const handle = await open(file, "r");
  let zip: yauzl.ZipFile | undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Select a regular BB backup archive.");
    const archive = zip = await yauzl.fromRandomAccessReaderPromise(new BufferedZipReader(handle), stat.size, {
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

    return await action({ manifest, fingerprint, get filenames() { return entries.keys(); }, async json(path, maxBytes = Infinity) {
      const entry = entries.get(path);
      if (!entry) throw new Error("A category is missing its data file.");
      if (entry.uncompressedSize > maxBytes) throw new Error("An archive metadata file is too large.");
      return JSON.parse(await read(entry));
    }, async extract(stage, selection, include) {
      const directories = new Set<string>();
      for (const [path, entry] of entries) {
        if (!selection.some((category) => path.startsWith(`${category}/`))) continue;
        if (include && !include(path)) continue;
        const output = join(stage, ...path.split("/"));
        const parent = dirname(output);
        if (!directories.has(parent)) {
          await mkdir(parent, { recursive: true });
          directories.add(parent);
        }
        let sum = 0;
        const checked = new Transform({ transform(chunk: Buffer, _, done) {
          sum = crc32(chunk, sum);
          done(null, chunk);
        }, flush(done) { done(sum === entry.crc32 ? undefined : new Error("An archive entry is damaged.")); } });
        const mode = (entry.externalFileAttributes >>> 16) & 0o111;
        await pipeline(await archive.openReadStreamPromise(entry), checked, createWriteStream(output, { flags: "wx", mode: 0o600 | mode }));
      }
    } });
  } finally {
    zip?.close();
    await handle.close();
  }
}
