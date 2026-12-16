import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readZip, writeZip } from "../archive.ts";
import { archiveFs } from "../archive-fs.ts";
import { BackupSources, maxBytes } from "../backup-sources.ts";
import type { Manifest } from "../model.ts";

const manifest: Manifest = { format: "bb-import-export", version: 1, createdAt: new Date(0).toISOString(),
  platform: "win32", arch: "x64", schema: "0".repeat(64), categories: ["skills"], mappings: [], warnings: [] };

test("preserves physical Electron archives in direct, parallel and streamed transfers", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-physical-files-"));
  const fs = archiveFs.promises;
  try {
    const stage = join(root, "input"), category = join(stage, "skills");
    await mkdir(category, { recursive: true });
    await writeFile(join(category, "data.json"), "{}");
    const sample = process.env.BB_TEST_ASAR ? await fs.readFile(process.env.BB_TEST_ASAR) : Buffer.from("opaque");
    for (const [name, bytes, count] of [
      ["direct", sample, 0], ["parallel", sample, 40], ["streamed", Buffer.concat([sample, Buffer.alloc(300000)]), 0],
    ] as const) {
      const sources = new BackupSources();
      const file = join(root, name + ".asar");
      await fs.writeFile(file, bytes);
      await sources.collect(file, "skills/app.asar");
      assert.deepEqual([...sources.files.keys()], ["skills/app.asar"]);
      for (let i = 0; i < count; i++) await sources.collect(file, "skills/" + i + ".asar");
      const zip = join(root, name + ".zip");
      await writeZip(stage, zip, manifest, sources);
      await readZip(zip, archive => archive.extract(join(root, name), ["skills"]));
      assert.deepEqual(await fs.readFile(join(root, name, "skills/app.asar")), bytes);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("round trips parallel and streamed records; checks their content before a restore", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-archive-check-"));
  try {
    const stage = join(root, "input"), category = join(stage, "skills");
    await mkdir(category, { recursive: true });
    await writeFile(join(category, "data.json"), "{}");
    const large = randomBytes(5 * 1024 * 1024 + 1);
    await writeFile(join(category, "большой.bin"), large);
    for (let i = 0; i < 65; i++) await writeFile(join(category, i + ".txt"), String(i));
    const zip = join(root, "backup.zip");
    await writeZip(stage, zip, manifest);
    await readZip(zip, async archive => {
      assert.equal([...archive.filenames][0], "manifest.json");
      await archive.extract(join(root, "restored"), ["skills"]);
    });
    assert.deepEqual(await readFile(join(root, "restored", "skills", "большой.bin")), large);
    for (let i = 0; i < 65; i++) assert.equal(await readFile(join(root, "restored", "skills", i + ".txt"), "utf8"), String(i));

    const damaged = await readFile(zip);
    // Change only the recorded checksum of a small file, leaving compressed data valid.
    for (let offset = damaged.indexOf(Buffer.from("PK\x01\x02", "binary")); offset >= 0; offset = damaged.indexOf(Buffer.from("PK\x01\x02", "binary"), offset + 1)) {
      if (damaged.subarray(offset + 46, offset + 46 + damaged.readUInt16LE(offset + 28)).toString() === "skills/0.txt") {
        damaged[offset + 16] ^= 1;
        break;
      }
    }
    const invalid = join(root, "damaged.zip");
    await writeFile(invalid, damaged);
    await assert.rejects(readZip(invalid, archive => archive.extract(join(root, "failed"), ["skills"])), /damaged/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a changed or oversized source cannot publish a backup or replace an existing file", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-archive-source-"));
  try {
    const stage = join(root, "input");
    await mkdir(join(stage, "skills"), { recursive: true });
    await writeFile(join(stage, "skills", "data.json"), "{}");
    const input = join(root, "source.txt");
    await writeFile(input, "initial");
    const sources = new BackupSources();
    await sources.collect(input, "skills/example.txt");
    await writeFile(input, "changed source");
    const output = join(root, "result.zip");
    await assert.rejects(writeZip(stage, output, manifest, sources), /changed during backup/);
    await assert.rejects(stat(output), { code: "ENOENT" });
    await writeFile(output, "existing");
    await assert.rejects(writeZip(stage, output, manifest), { code: "EEXIST" });
    assert.equal(await readFile(output, "utf8"), "existing");
    const oversized = new BackupSources();
    oversized.bytes = maxBytes;
    await assert.rejects(writeZip(stage, join(root, "large.zip"), manifest, oversized), /size limit/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
