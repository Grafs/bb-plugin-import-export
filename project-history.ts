import { constants } from "node:buffer";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Archive } from "./archive.ts";
import { maxFiles } from "./backup-sources.ts";
import { projectTables, rowSchema, type Row, type Tables } from "./database.ts";
import { nativeSchema } from "./sessions.ts";

const partSize = 8 * 1024 * 1024;
const legacyBudget = constants.MAX_STRING_LENGTH - partSize;
const partSchema = z.array(rowSchema).min(1);
const indexSchema = z.strictObject({
  parts: z.record(z.enum(projectTables), z.int().min(0).max(maxFiles)),
  config: z.unknown().optional(),
  native: nativeSchema.optional(),
});

// Count a conservative upper bound without serializing the entire history. A
// string code unit can take up to six characters when escaped as JSON.
export function needsProjectParts(tables: Tables) {
  let remaining = legacyBudget;
  for (const rows of Object.values(tables)) {
    for (const row of rows) {
      remaining -= 3;
      for (const [key, value] of Object.entries(row)) {
        remaining -= key.length * 6 + 6 + (typeof value === "string" ? value.length * 6 : 32);
        if (remaining <= 0) return true;
      }
    }
  }
  return false;
}

export async function writeProjectParts(stage: string, tables: Tables) {
  const parts = {} as z.infer<typeof indexSchema>["parts"];
  for (const table of projectTables) {
    const rows = tables[table];
    let count = 0, size = 2;
    let records: string[] = [];
    if (rows.length) await mkdir(join(stage, "tables", table), { recursive: true });
    async function flush() {
      await writeFile(join(stage, "tables", table, `${count}.json`), `[${records.join(",")}]`, { mode: 0o600 });
      count++;
      records = [];
      size = 2;
    }
    for (const row of rows) {
      const record = JSON.stringify(row);
      const bytes = Buffer.byteLength(record) + 1;
      if (records.length && size + bytes > partSize) await flush();
      records.push(record);
      size += bytes;
    }
    if (records.length) await flush();
    parts[table] = count;
  }
  return parts;
}

export async function readProjectParts(archive: Archive) {
  const { parts, config, native } = indexSchema.parse(await archive.json("projects/data.json", partSize));
  const partCount = Object.values(parts).reduce((total, count) => total + count, 0);
  const actual = [...archive.filenames].filter((path) => path.startsWith("projects/tables/")).length;
  if (partCount !== actual) throw new Error("The archive has an incomplete project history index.");
  const tables: Tables = {};
  for (const table of projectTables) {
    const rows: Row[] = [];
    for (let index = 0; index < parts[table]; index++) {
      // Allow a single record larger than the chunk target, including UTF-8 expansion.
      const part = await archive.json(`projects/tables/${table}/${index}.json`, constants.MAX_STRING_LENGTH * 3);
      for (const row of partSchema.parse(part)) rows.push(row);
    }
    tables[table] = rows;
  }
  return { tables, config, native };
}
