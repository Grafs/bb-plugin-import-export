import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { absolute } from "./transfer.ts";

export async function browse(path: string, kind: "folder" | "archive") {
  const current = await realpath(absolute(path));
  const items = await readdir(current, { withFileTypes: true });
  const rows = items.filter((item) => item.isDirectory() || (kind === "archive" && item.isFile() && item.name.toLowerCase().endsWith(".zip")))
    .map((item) => ({ label: item.name, path: join(current, item.name), directory: item.isDirectory() }))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.label.localeCompare(b.label));
  if (current === parse(current).root && process.platform === "win32") {
    const drives = await Promise.all(Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", async (letter) => {
      const root = `${letter}:\\`;
      return root !== current && await stat(root).then((s) => s.isDirectory(), () => false) ? { label: root, path: root, directory: true } : null;
    }));
    rows.unshift(...drives.filter((drive) => drive !== null));
  }
  return { path: current, parent: dirname(current), items: rows.slice(0, 2000) };
}
