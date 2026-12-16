import { Worker } from "node:worker_threads";
import type { Source } from "./backup-sources.ts";

export type ExtractItem = { output: string; offset: number; compressed: number; size: number; checksum: number; method: number; mode: number };
type Packed = { data: Uint8Array; checksum: number };

// The server is bundled and minified. Keep the worker program independent of the
// bundler's closure and helper names. File data travels only through worker messages.
const workerProgram = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { constants, openSync, closeSync, readSync, fstatSync, mkdirSync, writeFileSync } =
  process.getBuiltinModule("original-fs") ?? require("node:fs");
const { dirname } = require("node:path");
const { crc32, deflateRawSync, inflateRawSync } = require("node:zlib");
const directories = new Set();
const block = Buffer.allocUnsafe(512 * 1024);
let start = -block.length, end = start;
function slice(pos, size) {
  if (pos < start || pos + size > end) {
    start = pos;
    end = pos + readSync(workerData.fd, block, 0, block.length, pos);
  }
  if (pos + size > end) throw new Error("An archive entry ended unexpectedly.");
  return block.subarray(pos - start, pos - start + size);
}
function extract(item) {
  const header = slice(item.offset, 30);
  if (header.readUInt32LE() !== 0x04034b50) throw new Error("Invalid local archive header.");
  const position = item.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const bytes = slice(position, item.compressed);
  const data = item.method === 8 ? inflateRawSync(bytes, { maxOutputLength: Math.max(1, item.size) }) : bytes;
  if (data.length !== item.size || crc32(data) !== item.checksum) throw new Error("An archive entry is damaged.");
  const parent = dirname(item.output);
  if (!directories.has(parent)) { mkdirSync(parent, { recursive: true }); directories.add(parent); }
  writeFileSync(item.output, data, { flag: "wx", mode: item.mode });
}
function pack(item) {
  const fd = openSync(item.filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    function check() {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== item.dev || stat.ino !== item.ino || Number(stat.size) !== item.size ||
          stat.ctimeNs !== item.ctimeNs || stat.mtimeNs !== item.mtimeNs || Number(stat.mode) !== item.mode) {
        throw new Error("A file changed during backup. Start the export again.");
      }
    }
    check();
    const data = Buffer.allocUnsafe(item.size);
    for (let pos = 0; pos < data.length;) {
      const count = readSync(fd, data, pos, data.length - pos, pos);
      if (!count) throw new Error("A backup source ended unexpectedly.");
      pos += count;
    }
    check();
    return { data: deflateRawSync(data, { level: 1 }), checksum: crc32(data) };
  } finally { closeSync(fd); }
}
parentPort.on("message", (items) => {
  if (workerData.fd === undefined) {
    const packed = items.map(pack);
    const result = packed.map(({ data, checksum }) => ({ data: Uint8Array.from(data), checksum }));
    parentPort.postMessage(result, result.map(item => item.data.buffer));
  }
  else { for (const item of items) extract(item); parentPort.postMessage(null); }
});
`;

export class ArchiveWorkers {
  private readonly workers: Worker[];
  constructor(count: number, fd?: number) {
    this.workers = Array.from({ length: count }, () => new Worker(workerProgram, { eval: true, execArgv: [], workerData: { fd } }));
  }
  get count() { return this.workers.length; }
  run(index: number, items: Source[]): Promise<Packed[]>;
  run(index: number, items: ExtractItem[]): Promise<null>;
  run(index: number, items: Source[] | ExtractItem[]) {
    const worker = this.workers[index];
    return new Promise<Packed[] | null>((resolve, reject) => {
      const cleanup = () => {
        worker.off("error", failed);
        worker.off("exit", exited);
        worker.off("message", done);
      };
      const failed = (error: Error) => { cleanup(); reject(error); };
      const exited = (code: number) => failed(new Error("Archive worker stopped with code " + code));
      const done = (data: Packed[] | null) => { cleanup(); resolve(data); };
      worker.once("error", failed).once("exit", exited).once("message", done);
      worker.postMessage(items);
    });
  }
  async close() { await Promise.all(this.workers.map(worker => worker.terminate())); }
}
