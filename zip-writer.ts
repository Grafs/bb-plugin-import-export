import { ArchiveWorkers } from "./archive-workers.ts";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { archiveFs } from "./archive-fs.ts";
import { promisify } from "node:util";
import { constants as zlibConstants, crc32, deflateRaw } from "node:zlib";
import { type Source, verifySource } from "./backup-sources.ts";

const { open } = archiveFs.promises;
const compress = promisify(deflateRaw);
const smallLimit = 256 * 1024;
const u32 = 0xffffffff;

type RecordInfo = { path: string; mode: number; size: number; compressed: number; checksum: number; offset: number; streaming: boolean; mtimeMs: number };

function header(info: RecordInfo, central: boolean) {
  const name = Buffer.from(info.path);
  if (name.length > 65535) throw new Error("An archive filename is too long.");
  // Reserve both size fields for streamed entries whose compressed size could overflow.
  const wideSize = info.size >= u32 || info.compressed >= u32 || (info.streaming && info.size >= 0xff000000);
  const wideOffset = central && info.offset >= u32;
  const wide = wideSize || wideOffset;
  const extra = Buffer.alloc(wide ? 4 + (wideSize ? 16 : 0) + (wideOffset ? 8 : 0) : 0);
  if (wide) {
    extra.writeUInt16LE(1);
    extra.writeUInt16LE(extra.length - 4, 2);
    if (wideSize) {
      extra.writeBigUInt64LE(BigInt(info.size), 4);
      extra.writeBigUInt64LE(BigInt(info.compressed), 12);
    }
    if (wideOffset) extra.writeBigUInt64LE(BigInt(info.offset), wideSize ? 20 : 4);
  }
  const date = new Date(info.mtimeMs);
  const dosDate = ((Math.max(1980, Math.min(2107, date.getFullYear())) - 1980) << 9) | ((date.getMonth()+1) << 5) | date.getDate();
  const fixed = Buffer.alloc(central ? 46 : 30);
  fixed.writeUInt32LE(central ? 0x02014b50 : 0x04034b50);
  if (central) fixed.writeUInt16LE(0x032d, 4);
  const at = central ? 6 : 4;
  fixed.writeUInt16LE(wide ? 45 : 20, at);
  fixed.writeUInt16LE(info.streaming ? 0x808 : 0x800, at + 2);
  fixed.writeUInt16LE(8, at + 4);
  fixed.writeUInt16LE((date.getHours()<<11) | (date.getMinutes()<<5) | (date.getSeconds()>>1), at + 6);
  fixed.writeUInt16LE(dosDate, at + 8);
  fixed.writeUInt32LE(info.checksum, at + 10);
  fixed.writeUInt32LE(wideSize ? u32 : info.compressed, at + 14);
  fixed.writeUInt32LE(wideSize ? u32 : info.size, at + 18);
  fixed.writeUInt16LE(name.length, at + 22);
  fixed.writeUInt16LE(extra.length, at + 24);
  if (central) {
    fixed.writeUInt32LE(((0o100600 | (info.mode & 0o111)) * 65536) >>> 0, 38);
    fixed.writeUInt32LE(wideOffset ? u32 : info.offset, 42);
  }
  return Buffer.concat([fixed, name, extra]);
}

async function readSmall(source: Source) {
  const file = await open(source.filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    verifySource(source, await file.stat({ bigint: true }));
    const data = Buffer.allocUnsafe(source.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error("A backup source ended unexpectedly.");
      offset += bytesRead;
    }
    verifySource(source, await file.stat({ bigint: true }));
    return data;
  } finally { await file.close(); }
}

function endRecords(count: number, start: number, size: number) {
  const wide = count >= 65535 || start >= u32 || size >= u32;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Math.min(count, 65535), 8);
  end.writeUInt16LE(Math.min(count, 65535), 10);
  end.writeUInt32LE(Math.min(size, u32), 12);
  end.writeUInt32LE(Math.min(start, u32), 16);
  if (!wide) return end;
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50);
  record.writeBigUInt64LE(44n, 4);
  record.writeUInt16LE(45, 12);
  record.writeUInt16LE(45, 14);
  record.writeBigUInt64LE(BigInt(count), 24);
  record.writeBigUInt64LE(BigInt(count), 32);
  record.writeBigUInt64LE(BigInt(size), 40);
  record.writeBigUInt64LE(BigInt(start), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  locator.writeBigUInt64LE(BigInt(start + size), 8);
  locator.writeUInt32LE(1, 16);
  return Buffer.concat([record, locator, end]);
}

export async function writeArchive(file: FileHandle, metadata: Buffer, sources: Iterable<Source>, progress?: (bytes: number) => void) {
  const directory: Buffer[] = [];
  let offset = 0;
  async function write(data: Buffer) {
    let position = 0;
    while (position < data.length) {
      const { bytesWritten } = await file.write(data, position, data.length - position);
      if (!bytesWritten) throw new Error("Archive write made no progress.");
      position += bytesWritten;
    }
    offset += data.length;
  }
  async function prepare(path: string, mode: number, mtimeMs: number, data: Buffer) {
    const packed = await compress(data, { level: 1 });
    return { info: { path, mode, mtimeMs, size: data.length, compressed: packed.length, checksum: crc32(data), offset: 0, streaming: false }, packed };
  }
  type Prepared = { info: RecordInfo; packed: Uint8Array };
  async function flush(group: Prepared[]) {
    let next = offset;
    const chunks: Uint8Array[] = [];
    for (const { info, packed } of group) {
      info.offset = next;
      const local = header(info, false);
      chunks.push(local, packed);
      next += local.length + packed.length;
      directory.push(header(info, true));
    }
    await write(Buffer.concat(chunks));
    for (const { info } of group) progress?.(info.size);
  }
  await flush([await prepare("manifest.json", 0o600, Date.now(), metadata)]);
  let batch: Source[] = [];
  let batchBytes = 0;
  let pool: ArchiveWorkers | undefined;
  async function flushSmall() {
    if (!batch.length) return;
    batchBytes = 0;
    if (batch.length >= 32 || pool) {
      pool ??= new ArchiveWorkers(8);
      const width = Math.ceil(batch.length / pool.count);
      const chunks = Array.from({ length: Math.ceil(batch.length / width) }, (_, i) => batch.slice(i * width, (i + 1) * width));
      const results = await Promise.allSettled(chunks.map((chunk, i) => pool!.run(i, chunk)));
      const group: Prepared[] = [];
      for (const [i, result] of results.entries()) {
        if (result.status === "rejected") throw result.reason;
        result.value.forEach(({ data, checksum }, j) => {
          const source = chunks[i][j];
          group.push({ info: { ...source, compressed: data.length, checksum, offset: 0, streaming: false }, packed: data });
        });
      }
      await flush(group);
      batch = [];
      return;
    }
    const results = await Promise.allSettled(batch.map(async s => prepare(s.path, s.mode, s.mtimeMs, await readSmall(s))));
    const group: Prepared[] = [];
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      group.push(result.value);
    }
    await flush(group);
    batch = [];
  }
  try {
    for (const source of sources) {
      if (source.size <= smallLimit) {
        batch.push(source);
        batchBytes += source.size;
        if (batch.length >= 512 || batchBytes >= 8 * 1024 * 1024) await flushSmall();
        continue;
      }
      await flushSmall();
      const input = await open(source.filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        verifySource(source, await input.stat({ bigint: true }));
        const info = { ...source, offset, checksum: 0, compressed: 0, streaming: true };
        await write(header(info, false));
        const start = offset;
        // A sync flush ends on a byte boundary without setting the final-block bit.
        // Independent chunks can therefore be compressed in parallel in one DEFLATE entry.
        const chunkSize = 1024 * 1024;
        for (let position = 0; position < source.size;) {
          const group: Buffer[] = [];
          for (let index = 0; index < 4 && position < source.size; index++) {
            const data = Buffer.allocUnsafe(Math.min(chunkSize, source.size - position));
            let received = 0;
            while (received < data.length) {
              const { bytesRead } = await input.read(data, received, data.length - received, position + received);
              if (!bytesRead) throw new Error("A backup source ended unexpectedly.");
              received += bytesRead;
            }
            position += received;
            info.checksum = crc32(data, info.checksum);
            group.push(data);
          }
          const results = await Promise.allSettled(group.map((data, i) => compress(data, {
            level: 1, finishFlush: position === source.size && i === group.length - 1 ? zlibConstants.Z_FINISH : zlibConstants.Z_SYNC_FLUSH,
          })));
          for (const result of results) {
            if (result.status === "rejected") throw result.reason;
            await write(result.value);
          }
        }
        verifySource(source, await input.stat({ bigint: true }));
        const size = source.size;
        info.compressed = offset - start;
        const wide = info.size >= 0xff000000 || info.compressed >= u32;
        const descriptor = Buffer.alloc(wide ? 24 : 16);
        descriptor.writeUInt32LE(0x08074b50);
        descriptor.writeUInt32LE(info.checksum, 4);
        if (wide) { descriptor.writeBigUInt64LE(BigInt(info.compressed), 8); descriptor.writeBigUInt64LE(BigInt(size), 16); }
        else { descriptor.writeUInt32LE(info.compressed, 8); descriptor.writeUInt32LE(size, 12); }
        await write(descriptor);
        directory.push(header(info, true));
        progress?.(size);
      } finally { await input.close(); }
    }
    await flushSmall();
  } finally { await (pool as ArchiveWorkers | undefined)?.close(); }
  const start = offset;
  for (let index = 0; index < directory.length; index += 1024) await write(Buffer.concat(directory.slice(index, index + 1024)));
  await write(endRecords(directory.length, start, offset - start));
}
