import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Tables } from "./database.ts";
import { copyTree, entries, type FileChanges } from "./files.ts";
import { safeRelative, type Profile } from "./paths.ts";

const sessionId = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const exactSession = new RegExp(`^${sessionId}$`, "i");
const codexFile = new RegExp(`(${sessionId})\\.jsonl$`, "i");
const claudeFile = new RegExp(`^(${sessionId})\\.jsonl$`, "i");
export const nativeSchema = z.array(z.object({ kind: z.enum(["codex", "claude"]), file: z.string(), workspace: z.string().optional() }).strict());
type Native = z.infer<typeof nativeSchema>;

function wantedSessions(tables: Tables) {
  const wanted = new Map<"codex" | "claude", Map<string, string | undefined>>([["codex", new Map()], ["claude", new Map()]]);
  const threads = new Map(tables.threads.map((thread) => [thread.id, thread]));
  const envs = new Map(tables.environments.map((item) => [item.id, item.path]));
  const sources = new Map(tables.project_sources.filter((item) => item.is_default === 1).map((item) => [item.project_id, item.path]));
  for (const event of tables.events) {
    if (typeof event.provider_thread_id !== "string" || !exactSession.test(event.provider_thread_id)) continue;
    const thread = threads.get(event.thread_id);
    const kind = thread?.provider_id === "codex" ? "codex" : thread?.provider_id === "claude-code" ? "claude" : undefined;
    if (!kind || !thread) continue;
    const cwd = envs.get(thread.environment_id) ?? sources.get(thread.project_id);
    wanted.get(kind)!.set(event.provider_thread_id.toLowerCase(), typeof cwd === "string" ? cwd : undefined);
  }
  return wanted;
}

export function selectSessions(native: Native, tables: Tables) {
  const wanted = wantedSessions(tables);
  return native.filter(({ kind, file }) => {
    const id = (kind === "codex" ? codexFile : claudeFile).exec(file.split("/").at(-1)!)?.[1];
    return id && wanted.get(kind)!.has(id.toLowerCase());
  });
}

export async function exportSessions(profile: Profile, stage: string, tables: Tables, warn: (message: string) => void) {
  const wanted = wantedSessions(tables);
  const output: Native = [];
  const collect = async (kind: "codex" | "claude", source: string, subdirectory: string, depth: number) => {
    const targets = wanted.get(kind)!;
    if (!targets.size) return;
    for (const child of await entries(join(source, subdirectory))) {
      if (!safeRelative(child.name)) continue;
      const file = subdirectory ? `${subdirectory}/${child.name}` : child.name;
      if (child.isDirectory() && depth < (kind === "codex" ? 3 : 1)) await collect(kind, source, file, depth + 1);
      const id = child.isFile() ? (kind === "codex" ? codexFile : claudeFile).exec(child.name)?.[1].toLowerCase() : undefined;
      if (!id || !targets.has(id)) continue;
      const workspace = targets.get(id);
      await copyTree(join(source, file), join(stage, "native", kind, file));
      if (kind === "claude") await copyTree(join(source, subdirectory, id), join(stage, "native", kind, subdirectory, id));
      output.push({ kind, file, workspace });
      targets.delete(id);
    }
  };
  await collect("codex", join(profile.codex, "sessions"), "", 0);
  await collect("claude", join(profile.claude, "projects"), "", 0);
  const missing = Array.from(wanted.values()).reduce((sum, result) => sum + result.size, 0);
  if (missing) warn(`${missing} provider sessions were unavailable locally. Their chat history is included; continuing those provider sessions may require a new thread.`);
  return output;
}

export async function importSessions(profile: Profile, stage: string, native: Native, decode: (value: string) => string, changes: FileChanges) {
  for (const { kind, file, workspace } of native) {
    if (!safeRelative(file)) throw new Error("Invalid provider session path in archive.");
    const parts = file.split("/");
    const filename = parts.at(-1)!;
    const id = (kind === "codex" ? codexFile : claudeFile).exec(filename)?.[1];
    if (!id || (kind === "codex" && (parts.length !== 4 || !parts.slice(0, 3).every((part) => /^\d{2,4}$/.test(part)))) || (kind === "claude" && parts.length !== 2)) throw new Error("Invalid provider session entry in archive.");
    const source = join(stage, "native", kind, ...parts);
    if (kind === "codex") {
      await changes.stage(join(profile.codex, "sessions", ...parts), source, { moveSource: true });
      continue;
    }
    const cwd = workspace ? decode(workspace) : undefined;
    const folder = cwd && isAbsolute(cwd) ? cwd.replace(/[^a-z0-9]/gi, "-") : parts[0];
    const target = join(profile.claude, "projects", folder);
    await changes.stage(join(target, filename), source, { moveSource: true });
    const children = join(stage, "native", kind, parts[0], id);
    if ((await entries(children)).length) await changes.stage(join(target, id), children, { moveSource: true });
  }
}
