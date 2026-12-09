import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, isAbsolute, join, resolve, win32 } from "node:path";
import type { Category, PathMapping } from "./model.ts";

export type Profile = { data: string; home: string; codex: string; claude: string; claudeConfig: string; hostId: string };
type Root = { source: string; id: string; category?: Category };
const variable = /\$\{bb-transfer:([a-z0-9_-]+)(?:\/([^}]+))?\}/gi;
const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/$/, "");
const windowsPath = (value: string) => /^[a-z]:[/\\]|^\\\\/i.test(value);

export function safeRelative(value: string) {
  return value.length > 0 && !/[\\<>:"|?*\u0000-\u001f]/.test(value) && value.split("/").every((part) =>
    part.length > 0 && part !== "." && part !== ".." && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}

function matchRoot(value: string, root: string) {
  const insensitive = windowsPath(root) || root.startsWith("//");
  const left = insensitive ? value.toLowerCase() : value;
  const right = insensitive ? root.toLowerCase() : root;
  return left === right || left.startsWith(`${right}/`);
}

export class ExportPaths {
  readonly mappings: PathMapping[] = [];
  private readonly roots: Root[];
  private rootsChanged = true;

  constructor(private readonly profile: Profile) {
    this.roots = [
      { source: normalize(profile.data), id: "data" },
      { source: normalize(profile.codex), id: "codex" },
      { source: normalize(profile.claude), id: "claude" },
      { source: normalize(profile.home), id: "home" },
    ];
  }

  plugin(source: string, id: string) {
    this.roots.push({ source: normalize(source), id: `plugin-${id}` });
    this.rootsChanged = true;
  }

  root(source: string, label: string, category: Category) {
    const path = normalize(source);
    if (!isAbsolute(source) && !windowsPath(source)) return;
    const id = `path-${createHash("sha256").update(`${category}:${path}`).digest("hex").slice(0, 22)}`;
    if (this.mappings.some((item) => item.id === id)) return;
    const home = normalize(this.profile.home);
    const preferHome = matchRoot(path, home) && path !== home;
    const tail = (preferHome ? path.slice(home.length + 1) : path.replace(/^[a-z]:/i, "")).split("/").filter(Boolean);
    if (!tail.length || !safeRelative(tail.join("/"))) return;
    this.mappings.push({ id, label, category, tail, preferHome });
    this.roots.push({ source: path, id, category });
    this.rootsChanged = true;
  }

  encode(value: string, category: Category): string {
    const flag = /^(--[^=]+=)(.+)$/.exec(value);
    const raw = flag?.[2] ?? value;
    if (raw.startsWith("~/") || raw.startsWith("~\\")) return `${flag?.[1] ?? ""}\${bb-transfer:home/${normalize(raw.slice(2))}}`;
    if (!isAbsolute(raw) && !windowsPath(raw)) return value;
    const normalized = normalize(raw);
    let root = this.find(normalized, category);
    if (!root) {
      this.root(raw, `Path for ${windowsPath(raw) ? win32.basename(raw) : basename(raw)}`, category);
      root = this.find(normalized, category);
    }
    if (!root) return value;
    return `${flag?.[1] ?? ""}\${bb-transfer:${root.id}${normalized.slice(root.source.length)}}`;
  }

  private find(value: string, category: Category) {
    if (this.rootsChanged) {
      this.roots.sort((a, b) => b.source.length - a.source.length || Number(!!b.category) - Number(!!a.category));
      this.rootsChanged = false;
    }
    return this.roots.find((root) => (!root.category || root.category === category) && matchRoot(value, root.source));
  }
}

export function importedPluginRoot(profile: Profile, id: string) {
  return join(profile.data, "plugins", id, "imported-source");
}

export function defaultPath(profile: Profile, entry: PathMapping) {
  if (!entry.tail.every((part) => safeRelative(part) && !part.includes("/"))) throw new Error("Invalid path mapping in archive.");
  const home = join(profile.home, ...entry.tail);
  return entry.preferHome || existsSync(home) ? home : join(profile.home, "BB Imports", ...entry.tail);
}

export function importPaths(profile: Profile, entries: PathMapping[], overrides: Record<string, string>, plugins: Map<string, string>) {
  const locations = new Map(entries.map((entry) => {
    const path = Object.hasOwn(overrides, entry.id) ? overrides[entry.id] : defaultPath(profile, entry);
    if (!isAbsolute(path)) throw new Error(`Enter an absolute destination path for ${entry.label}.`);
    return [entry.id, resolve(path)];
  }));
  for (const key of Object.keys(overrides)) if (!locations.has(key)) throw new Error("Unknown archive path mapping.");
  for (const key of ["data", "home", "codex", "claude"] as const) locations.set(key, profile[key]);
  for (const [id, location] of plugins) locations.set(`plugin-${id}`, location);
  return (value: string) => value.replace(variable, (_, id: string, tail: string | undefined) => {
    const root = locations.get(id) ?? (/^plugin-[a-z0-9][a-z0-9_-]{0,159}$/i.test(id) ? importedPluginRoot(profile, id.slice(7)) : undefined);
    if (!root) throw new Error(`No destination path was found for ${id}. Install the associated plugin or import its files.`);
    if (tail && !safeRelative(tail)) throw new Error("Invalid portable path in archive.");
    return tail ? join(root, ...tail.split("/")) : root;
  });
}

export function mapStrings(value: unknown, transform: (text: string) => string): unknown {
  if (typeof value === "string") return transform(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, transform));
  if (!value || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, transform)]));
}

export function portableMappings(value: unknown) {
  const ids = new Set<string>();
  mapStrings(value, (text) => {
    for (const [, id] of text.matchAll(variable)) if (id.startsWith("path-")) ids.add(id);
    return text;
  });
  return [...ids];
}
