import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { z } from "zod";
import { type Category, type ItemOptions, type ItemSelection } from "./model.ts";
import { type ExportPaths, type Profile, mapStrings, portableMappings } from "./paths.ts";

const record = z.record(z.string(), z.unknown());
type Config = z.infer<typeof record>;
const connectionMap = z.record(z.string(), record);
const mcpConfig = z.object({ codex: connectionMap, claude: connectionMap }).strict();
const providerLabels = { codex: "Codex", claude: "Claude Code" } as const;
const providers = ["codex", "claude"] as const;
const skillRootsSchema = z.object({ sharedSkillRoots: z.object({ user: z.array(z.string()), project: z.array(z.string()) }) });
const sharedSkillRootsId = "shared-roots";

export async function readOptional(path: string) {
  try { return await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; }
}

const configPath = (profile: Profile) => join(profile.data, "config.json");
const codexConfig = (profile: Profile) => join(profile.codex, "config.toml");
const claudeConfig = (profile: Profile) => profile.claudeConfig;

export async function loadSettings(profile: Profile) {
  const raw = await readOptional(configPath(profile));
  return raw ? record.parse(JSON.parse(raw)) : {};
}

function bbSettings(config: Config) {
  const options = record.safeParse(config.config).data ?? {};
  return { customModels: config.customModels ?? [], config: Object.hasOwn(options, "BB_LOG_LEVEL") ? { BB_LOG_LEVEL: options.BB_LOG_LEVEL } : {} };
}

const sensitive = /(?:authorization|cookie|password|secret|credential|token|api[-_]?key|(?:^|_)key(?:$|_))/i;
const envReference = /^(?:Bearer )?\$\{[A-Z_][A-Z0-9_]*\}$/i;
const sensitiveValue = /^(?:Bearer\s|Basic\s|sk-(?:proj-)?[a-z0-9_-]{12}|gh[pousr]_[a-z0-9]{12})/i;
const privateMaps = ["env", "headers", "http_headers"];

function portableConnection(connection: Config) {
  const safe: Config = {};
  for (const [key, value] of Object.entries(connection)) {
    if (privateMaps.includes(key)) {
      const fields = record.safeParse(value).data ?? {};
      safe[key] = Object.fromEntries(Object.entries(fields).filter(([name, v]) => typeof v === "string" &&
        (envReference.test(v) || (key === "env" && !sensitive.test(name) && !sensitiveValue.test(v)))));
    } else if (key === "url" && typeof value === "string") {
      const url = new URL(value);
      url.username = "";
      url.password = "";
      for (const name of Array.from(url.searchParams.keys())) if (sensitive.test(name)) url.searchParams.delete(name);
      safe[key] = url.toString();
    } else if (key === "args" && Array.isArray(value)) {
      const args: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const arg = value[i];
        const flag = typeof arg === "string" ? /^--?([^=]+)(?:=.*)?$/.exec(arg) : null;
        const next = value[i + 1];
        if (flag && sensitive.test(flag[1])) { if (!(arg as string).includes("=") && typeof next === "string" && !next.startsWith("-")) i++; continue; }
        args.push(arg);
      }
      safe[key] = args;
    } else if (!sensitive.test(key) || key.endsWith("_env_var") || key.endsWith("_env_vars")) {
      safe[key] = value;
    }
  }
  return safe;
}

function connectionSettings(value: unknown) {
  const serverMap = value === undefined ? {} : connectionMap.parse(value);
  return Object.fromEntries(Object.entries(serverMap).map(([name, data]) => [name, portableConnection(data)]));
}

export async function readTransferConfig(profile: Profile, selection: Category[]) {
  const result = new Map<Category, unknown>();
  if (selection.includes("settings") || selection.includes("skills")) {
    const config = await loadSettings(profile);
    if (selection.includes("settings")) result.set("settings", bbSettings(config));
    if (selection.includes("skills")) result.set("skills", { sharedSkillRoots: config.sharedSkillRoots ?? { user: [], project: [] } });
  }
  if (selection.includes("mcp")) {
    const [codex, claude] = await Promise.all([readOptional(codexConfig(profile)), readOptional(claudeConfig(profile))]);
    result.set("mcp", {
      codex: parse(codex ?? "").mcp_servers ?? {},
      claude: (claude === undefined ? undefined : record.parse(JSON.parse(claude)).mcpServers) ?? {},
    });
  }
  return result;
}

export function configItems(configs: Map<Category, unknown>): ItemOptions {
  const roots = configs.has("skills") ? skillRootsSchema.parse(configs.get("skills")).sharedSkillRoots : undefined;
  const connections = configs.has("mcp") ? mcpConfig.parse(configs.get("mcp")) : undefined;
  return {
    projects: [],
    skills: roots && (roots.user.length || roots.project.length) ? [{
      id: sharedSkillRootsId, name: "Shared skill folders", source: "BB settings", mappings: portableMappings(roots),
    }] : [],
    mcp: connections ? providers.flatMap((provider) => Object.entries(connections[provider]).map(([name, config]) => ({
      id: `${provider}:${name}`, name, source: providerLabels[provider], mappings: portableMappings(config),
    }))).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)) : [],
  };
}

export function filterConfigItems(configs: Map<Category, unknown>, items?: ItemSelection) {
  if (!items) return configs;
  const result = new Map(configs);
  if (!items.skills.includes(sharedSkillRootsId)) result.delete("skills");
  if (result.has("mcp")) {
    const connections = mcpConfig.parse(result.get("mcp"));
    const selected = new Set(items.mcp);
    result.set("mcp", Object.fromEntries(providers.map((provider) => [provider, Object.fromEntries(
      Object.entries(connections[provider]).filter(([name]) => selected.has(`${provider}:${name}`)),
    )])));
  }
  return result;
}

export function exportConfig(configs: Map<Category, unknown>, paths: ExportPaths, selection: Category[]) {
  const result = new Map([...configs].filter(([category]) => selection.includes(category)));
  if (result.has("mcp")) {
    const connections = mcpConfig.parse(result.get("mcp"));
    result.set("mcp", { codex: connectionSettings(connections.codex), claude: connectionSettings(connections.claude) });
  }
  for (const [category, data] of result) result.set(category, mapStrings(data, (value) => paths.encode(value, category)));
  return result;
}

function restoreConnections(incoming: unknown, current: unknown, selective: boolean) {
  const destination = current === undefined ? {} : connectionMap.parse(current);
  const servers = connectionSettings(incoming);
  for (const [name, config] of Object.entries(servers)) {
    if (!Object.hasOwn(destination, name)) continue;
    const target = destination[name];
    for (const key of privateMaps) {
      if (Object.hasOwn(target, key) || Object.hasOwn(config, key)) {
        const saved = Object.entries(record.safeParse(target[key]).data ?? {}).filter(([field, value]) =>
          key !== "env" || sensitive.test(field) || (typeof value === "string" && sensitiveValue.test(value)));
        config[key] = { ...Object.fromEntries(saved), ...record.safeParse(config[key]).data };
      }
    }
  }
  return selective ? { ...destination, ...servers } : servers;
}

export async function prepareConfig(profile: Profile, configs: Map<Category, unknown>, decode: (value: string) => string, stage: (destination: string, body: string) => Promise<void>, selective = false) {
  if (configs.has("settings") || configs.has("skills")) {
    const current = await loadSettings(profile);
    const original = JSON.stringify(current);
    if (configs.has("settings")) {
      const input = record.parse(mapStrings(configs.get("settings"), decode));
      const managed = bbSettings(input);
      const options = { ...record.safeParse(current.config).data };
      delete options.BB_LOG_LEVEL;
      current.config = { ...options, ...managed.config };
      current.customModels = managed.customModels;
    }
    if (configs.has("skills")) {
      const incoming = skillRootsSchema.parse(mapStrings(configs.get("skills"), decode)).sharedSkillRoots;
      const existing = skillRootsSchema.safeParse(current).data?.sharedSkillRoots;
      current.sharedSkillRoots = selective && existing ? {
        user: [...new Set([...existing.user, ...incoming.user])],
        project: [...new Set([...existing.project, ...incoming.project])],
      } : incoming;
    }
    if (JSON.stringify(current) !== original) await stage(configPath(profile), JSON.stringify(current, null, 2) + "\n");
  }
  if (configs.has("mcp")) {
    const incoming = mcpConfig.parse(mapStrings(configs.get("mcp"), decode));
    const [codexText, claudeText] = await Promise.all([readOptional(codexConfig(profile)), readOptional(claudeConfig(profile))]);
    const codex = codexText ? parse(codexText) : {};
    const claude = claudeText ? record.parse(JSON.parse(claudeText)) : {};
    const codexServers = restoreConnections(incoming.codex, codex.mcp_servers, selective);
    const claudeServers = restoreConnections(incoming.claude, claude.mcpServers, selective);
    if (JSON.stringify(codexServers) !== JSON.stringify(codex.mcp_servers ?? {})) {
      codex.mcp_servers = codexServers as typeof codex.mcp_servers;
      await stage(codexConfig(profile), stringify(codex));
    }
    if (JSON.stringify(claudeServers) !== JSON.stringify(claude.mcpServers ?? {})) {
      claude.mcpServers = claudeServers;
      await stage(claudeConfig(profile), JSON.stringify(claude, null, 2) + "\n");
    }
  }
}
