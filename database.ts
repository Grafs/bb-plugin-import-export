import { projectScope } from "./projects.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { type Category, type PluginSelection, releasePluginId, slugSchema } from "./model.ts";
import { type ExportPaths, type Profile, importedPluginRoot, mapStrings } from "./paths.ts";

const cell = z.union([z.string(), z.number(), z.null()]);
export type Row = Record<string, z.infer<typeof cell>>;
export const rowSchema = z.record(z.string(), cell);
export const tablesSchema = z.record(z.string(), z.array(rowSchema));
export type Tables = z.infer<typeof tablesSchema>;
type Connection = Database.Database;

const devicePlugins = ["import-export", releasePluginId, "bb-account", "connect", "bb--connect-next", "push-notifications", "account-pool"];
const excludedPlugins = new Set([...devicePlugins, "bb--mcp"]);
const excludedSql = [...excludedPlugins].map((id) => `'${id}'`).join(",");
const providerPrefix = "pluginProviders:";
const general = "key NOT LIKE 'pluginProviders:%' AND key NOT IN ('machineServerUrl')";
const mcpOnly = "plugin_id = 'bb--mcp'";
const portablePlugins = `plugin_id NOT IN (${excludedSql})`;
const safeKv = "key NOT LIKE '%credential%' AND key NOT LIKE '%secret%' AND key NOT LIKE '%token%' AND key NOT LIKE '%cursor:%'";
const portablePluginRows = `id NOT IN (${excludedSql})`;
export const projectTables = ["projects", "project_sources", "environments", "project_execution_defaults", "thread_sections", "threads",
  "events", "thread_plugin_metadata", "thread_search_segments", "thread_tabs", "prompt_history_entries",
  "project_attachments", "project_attachment_threads", "retained_event_outputs"] as const;

const rules: Record<Category, Record<string, string>> = {
  settings: { app_settings: "1", app_settings_values: general, app_theme: "1", ui_preferences: "1", ui_preference_defaults: "1", system_experiments: "1", plugin_marketplaces: "1" },
  plugins: { plugins: portablePluginRows },
  pluginSettings: { app_settings_values: "key LIKE 'pluginProviders:%'", plugin_settings: portablePlugins, plugin_kv: `${portablePlugins} AND ${safeKv}` },
  skills: {},
  mcp: { plugins: "id = 'bb--mcp'", plugin_settings: mcpOnly, plugin_kv: `${mcpOnly} AND ${safeKv}` },
  projects: Object.fromEntries(projectTables.map((table) => [table, "1"])),
};

const pluginFields = ["id", "version", "enabled", "installed_at", "updated_at", "source_kind"];
const importedPluginFields = [...pluginFields, "root_dir", "source", "source_path", "active_artifact_id"];
const secretKey = /(?:secret|password|auth(?:orization)?|credential|api[-_]?key|access[-_]?token|refresh[-_]?token)/i;
const inProgress = new Set(["active", "pending", "starting", "stopping"]);
const projectAppearancePlugin = "projects-as-codex";
const projectAppearancePrefix = "project-appearance:";

// Match the file image and appearance contract of Projects & Chats.
export const projectAppearancesSchema = z.array(z.strictObject({
  projectId: slugSchema,
  appearance: z.strictObject({
    icon: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("catalog"), name: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/).max(80) }),
      z.strictObject({ kind: z.literal("image"), url: z.string().max(26 + 240 * 1024)
        .regex(/^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/) }),
    ]).nullable(),
    color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable(),
  }),
}));
export type ProjectAppearances = z.infer<typeof projectAppearancesSchema>;

export function exportProjectAppearances(db: Connection, ids?: string[]): ProjectAppearances {
  const rows = db.prepare(`SELECT p.id AS projectId, kv.value FROM projects p
    JOIN plugin_kv kv ON kv.key = ? || p.id AND kv.plugin_id = ?
    WHERE (? IS NULL OR p.id IN (SELECT value FROM json_each(?))) ORDER BY p.id`)
    .all(projectAppearancePrefix, projectAppearancePlugin, ids ? 1 : null, JSON.stringify(ids ?? [])) as { projectId: string; value: string }[];
  return projectAppearancesSchema.parse(rows.map(({ projectId, value }) => ({ projectId, appearance: JSON.parse(value) })));
}

export function applyProjectAppearances(db: Connection, projects: Row[], appearances: ProjectAppearances) {
  const ids = new Set(projects.map(({ id }) => id));
  const updated_at = Date.now();
  const rows = appearances.map(({ projectId, appearance }) => {
    if (!ids.delete(projectId)) throw new Error("An archived appearance has no matching project or appears more than once.");
    return { plugin_id: projectAppearancePlugin, key: projectAppearancePrefix + projectId,
      value: JSON.stringify(appearance), updated_at };
  });
  insertRows(db, "plugin_kv", rows);
}

export function safeSettings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(safeSettings);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !secretKey.test(key)).map(([key, child]) => [key, safeSettings(child)]));
}

function jsonValue(value: string, transform: (value: unknown) => unknown) {
  let decoded: unknown;
  try { decoded = JSON.parse(value); } catch { return transform(value) as string; }
  return JSON.stringify(transform(decoded));
}

export function dbPath(profile: Profile) { return join(profile.data, "bb.db"); }
export function database(path: string, readonly = false) {
  return new Database(path, { readonly, fileMustExist: true, timeout: 5000 });
}

export function schemaVersion(db: Connection) {
  const hashes = db.prepare("SELECT hash FROM __drizzle_migrations ORDER BY id").pluck().all();
  return createHash("sha256").update(JSON.stringify(hashes)).digest("hex");
}

function pluginColumns(db: Connection) {
  return new Set((db.pragma("table_info(plugins)") as { name: string }[]).map(({ name }) => name));
}

function activePlugins(db: Connection, where: string) {
  return pluginColumns(db).has("removed_at") ? `${where} AND removed_at IS NULL` : where;
}

export function pluginRoots(db: Connection) {
  return new Map((db.prepare(`SELECT id, root_dir FROM plugins WHERE ${activePlugins(db, portablePluginRows)} AND source_kind <> 'builtin'`).all() as Row[])
    .map((row) => [slugSchema.parse(row.id), String(row.root_dir)]));
}

export function isPortablePlugin(id: unknown): id is string {
  return typeof id === "string" && id === id.toLowerCase() && slugSchema.safeParse(id).success &&
    !excludedPlugins.has(id) && !["runtime", "cache"].includes(id);
}

export function pluginRegistrations(db: Connection) {
  return (db.prepare(`SELECT id, root_dir, source_kind FROM plugins WHERE ${activePlugins(db, portablePluginRows)}`).all() as {
    id: string; root_dir: string; source_kind: string | null;
  }[])
    .filter(({ id }) => isPortablePlugin(id));
}

export function pluginSettingsIds(tables: Tables) {
  return [
    ...(tables.plugin_settings ?? []).map((row) => row.plugin_id),
    ...(tables.plugin_kv ?? []).map((row) => row.plugin_id),
    ...(tables.app_settings_values ?? []).map((row) => settingOwner("app_settings_values", row)),
  ].filter(isPortablePlugin);
}

export function storedPluginIds(db: Connection) {
  return (db.prepare(`SELECT plugin_id FROM plugin_settings WHERE ${portablePlugins}
    UNION SELECT plugin_id FROM plugin_kv WHERE ${portablePlugins} AND ${safeKv}
    UNION SELECT substr(key, ${providerPrefix.length + 1}) FROM app_settings_values WHERE key LIKE 'pluginProviders:%'`).pluck().all())
    .filter(isPortablePlugin);
}

function settingOwner(table: string, row: Row) {
  if (table !== "app_settings_values") return row.plugin_id;
  return typeof row.key === "string" && row.key.startsWith(providerPrefix) ? row.key.slice(providerPrefix.length) : null;
}

function appearanceOwner(table: string, row: Row) {
  return table === "plugin_kv" && row.plugin_id === projectAppearancePlugin && typeof row.key === "string"
    && row.key.startsWith(projectAppearancePrefix) ? row.key.slice(projectAppearancePrefix.length) : undefined;
}

export function exportTables(db: Connection, selection: Category[], paths: ExportPaths, plugins: PluginSelection, projectIds?: string[]) {
  const tables = new Map<Category, Tables>();
  const files = new Set(plugins.files);
  const settings = new Set(plugins.settings);
  const ids = projectIds && new Set(projectIds);
  const scope = projectIds && selection.includes("projects") ? projectScope(projectIds,
    db.prepare("SELECT id, project_id, section_id FROM threads").all() as Row[],
    db.prepare("SELECT id, project_id FROM environments").all() as Row[],
    db.prepare("SELECT id, project_id FROM project_attachments").all() as Row[]) : undefined;
  if (selection.includes("projects")) {
    const roots = db.prepare("SELECT s.path, p.name, p.id FROM project_sources s JOIN projects p ON s.project_id = p.id WHERE s.path IS NOT NULL").all() as Row[];
    for (const row of roots) if (!ids || ids.has(String(row.id))) paths.root(String(row.path), String(row.name), "projects");
  }
  for (const category of selection) {
    const data: Tables = {};
    for (const [table, where] of Object.entries(rules[category])) {
      if (scope && category === "projects") {
        // Avoid loading other projects' conversation bodies into memory.
        const threadIds = "SELECT id FROM threads WHERE project_id IN (SELECT value FROM json_each(?))";
        const byThread = ["events", "thread_search_segments", "thread_tabs", "thread_plugin_metadata"].includes(table);
        const filter = byThread ? `thread_id IN (${threadIds})` : table === "retained_event_outputs"
          ? `event_id IN (SELECT id FROM events WHERE thread_id IN (${threadIds}))` : undefined;
        const query = db.prepare(`SELECT * FROM ${table} WHERE ${filter ?? where}`);
        const rows = query.iterate(...(filter ? [JSON.stringify(projectIds)] : [])) as Iterable<Row>;
        data[table] = [];
        for (const row of rows) if (scope.select(table, row)) {
          data[table].push(transformRow(scope.detachExternalReferences(table, row), table, category, (text) => paths.encode(text, category), true));
        }
        continue;
      }
      const filter = table === "plugins" ? activePlugins(db, where) : where;
      let rows = db.prepare(`SELECT * FROM ${table} WHERE ${filter}`).all() as Row[];
      if (category === "plugins") rows = rows.filter((row) => typeof row.id === "string" && files.has(row.id));
      if (category === "pluginSettings") rows = rows.filter((row) => {
        const id = settingOwner(table, row);
        const project = appearanceOwner(table, row);
        return typeof id === "string" && settings.has(id) && (!ids || project === undefined || ids.has(project));
      });
      if (table === "plugins") rows = rows.map((row) => ({
        ...Object.fromEntries(pluginFields.map((key) => [key, row[key]])),
        enabled_follows_default: row.enabled_follows_default ?? 0,
      }));
      data[table] = rows.map((row) => transformRow(row, table, category, (text) => paths.encode(text, category), true));
    }
    tables.set(category, data);
  }
  return tables;
}

function transformRow(row: Row, table: string, category: Category, transform: (value: string) => string, exporting: boolean) {
  const output = { ...row };
  const structured = (field: string) => {
    const value = output[field];
    if (typeof value === "string") output[field] = jsonValue(value, (data) => mapStrings(
      exporting && category !== "projects" ? safeSettings(data) : data, transform));
  };
  if (["app_settings_values", "plugin_settings", "plugin_kv"].includes(table)) structured("value");
  if (["ui_preferences", "ui_preference_defaults"].includes(table)) structured("value_json");
  if (table === "thread_tabs") structured("tabs_json");
  if (table === "thread_plugin_metadata") structured("metadata_json");
  if (table === "environments") {
    structured("resource");
    structured("environment_provider_selection");
    output.claim_path = null;
  }
  for (const field of ["path", "stored_path", "output_path"]) {
    if (typeof output[field] === "string") output[field] = transform(output[field]);
  }
  return output;
}

function insertRows(db: Connection, table: string, rows: Row[]) {
  const columns = db.pragma(`table_info(${table})`) as { name: string; pk: number }[];
  const known = new Set(columns.map((column) => column.name));
  const primary = columns.filter((column) => column.pk).map((column) => column.name);
  if (!primary.length && table === "project_execution_defaults") primary.push("project_id");
  const keys = rows.length ? Object.keys(rows[0]).sort() : [];
  if (!rows.length) return;
  if (!keys.length || keys.some((key) => !known.has(key)) || primary.some((column) => !keys.includes(column))) throw new Error(`Invalid archived columns for ${table}.`);
  const quoted = (key: string) => `"${key}"`;
  const updates = keys.filter((key) => !primary.includes(key)).map((key) => `${quoted(key)}=excluded.${quoted(key)}`);
  const conflict = updates.length ? `DO UPDATE SET ${updates.join(",")}` : "DO NOTHING";
  const stmt = db.prepare(`INSERT INTO ${table} (${keys.map(quoted).join(",")}) VALUES (${keys.map(() => "?").join(",")}) ON CONFLICT (${primary.map(quoted).join(",")}) ${conflict}`);
  for (const row of rows) {
    if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) throw new Error(`Inconsistent archived columns for ${table}.`);
    stmt.run(...keys.map((key) => row[key]));
  }
}

function pluginRows(db: Connection, rows: Row[], profile: Profile, category: Category, hasSource: (id: string) => boolean) {
  const columns = pluginColumns(db);
  const followsDefault = columns.has("enabled_follows_default");
  const builtIn = db.prepare(`UPDATE plugins SET enabled=?${followsDefault ? ", enabled_follows_default=?" : ""} WHERE id=? AND source_kind='builtin'`);
  const result: Row[] = [];
  for (const row of rows) {
    const id = slugSchema.parse(row.id);
    if (category === "mcp" ? id !== "bb--mcp" : !isPortablePlugin(id)) throw new Error("Unexpected plugin registration in archive.");
    if ((row.enabled !== 0 && row.enabled !== 1) || (row.enabled_follows_default !== 0 && row.enabled_follows_default !== 1)) throw new Error("Invalid plugin state in archive.");
    if (row.source_kind === "builtin") {
      builtIn.run(...(followsDefault ? [row.enabled, row.enabled_follows_default, id] : [row.enabled, id]));
      continue;
    }
    if (id.startsWith("bb--") || !hasSource(id) || category === "mcp") throw new Error(`Missing or invalid plugin files for ${id}.`);
    const registered = db.prepare("SELECT source_kind FROM plugins WHERE id=?").get(id) as Row | undefined;
    if (registered?.source_kind === "builtin") throw new Error(`Cannot replace bundled plugin ${id}.`);
    const root = importedPluginRoot(profile, id);
    const registration: Row = { ...row, source_kind: "path", source: `path:${root}`, root_dir: root, source_path: root, active_artifact_id: null };
    const record = Object.fromEntries(importedPluginFields.map((key) => [key, registration[key]]));
    if (followsDefault) record.enabled_follows_default = row.enabled_follows_default;
    if (columns.has("removed_at")) record.removed_at = null;
    result.push(record);
  }
  insertRows(db, "plugins", result);
}

export function applyTables(db: Connection, data: Map<Category, Tables>, profile: Profile, transform: (value: string) => string, hasSource: (id: string) => boolean, plugins: PluginSelection, projectIds?: string[]) {
  const ids = projectIds && new Set(projectIds);
  db.pragma("defer_foreign_keys = ON");
  const files = new Set(plugins.files);
  const settings = new Set(plugins.settings);
  for (const [category, tables] of data) {
    const expected = rules[category];
    if (Object.keys(expected).length !== Object.keys(tables).length || Object.keys(expected).some((table) => !Object.hasOwn(tables, table))) throw new Error(`Invalid tables in ${category}.`);
    for (const [table, where] of Object.entries(expected)) {
      let sourceRows = tables[table];
      if (category === "plugins") sourceRows = sourceRows.filter((row) => typeof row.id === "string" && files.has(row.id));
      if (category === "pluginSettings") sourceRows = sourceRows.filter((row) => {
        const id = settingOwner(table, row);
        const project = appearanceOwner(table, row);
        return typeof id === "string" && settings.has(id) && (!ids || project === undefined || ids.has(project));
      });
      const rows = sourceRows.map((row) => transformRow(row, table, category, transform, false));
      if (table === "plugins") { pluginRows(db, rows, profile, category, hasSource); continue; }
      if (category === "pluginSettings") {
        const key = table === "app_settings_values" ? "key" : "plugin_id";
        const remove = db.prepare(`DELETE FROM ${table} WHERE (${where}) AND ${key}=?`);
        for (const id of settings) {
          if (ids && table === "plugin_kv" && id === projectAppearancePlugin) {
            db.prepare(`DELETE FROM plugin_kv WHERE (${where}) AND plugin_id=? AND
              (substr(key, 1, ?) <> ? OR substr(key, ?) IN (SELECT value FROM json_each(?)))`)
              .run(id, projectAppearancePrefix.length, projectAppearancePrefix, projectAppearancePrefix.length + 1, JSON.stringify(projectIds));
          } else remove.run(key === "key" ? providerPrefix + id : id);
        }
      } else if (category !== "projects") db.prepare(`DELETE FROM ${table} WHERE ${where}`).run();
      if (table === "threads") {
        const existing = db.prepare("SELECT project_id, status FROM threads WHERE id=?");
        for (const row of rows) {
          const old = existing.get(row.id) as Row | undefined;
          if (old && ids && !ids.has(String(old.project_id))) {
            throw new Error("An archived chat now belongs to an unselected project on this computer. Its history was preserved.");
          }
          if (inProgress.has(String(old?.status))) throw new Error("An archived thread is running or pending in this BB. Stop it before importing its history.");
          if (inProgress.has(String(row.status))) row.status = "idle";
        }
      }
      if (table === "project_sources" || table === "environments") {
        if (rows.some((row) => row.host_id !== null) && !profile.hostId) throw new Error("Start the target BB host before importing projects.");
        for (const row of rows) if (row.host_id !== null) row.host_id = profile.hostId;
      }
      if (table === "events" || table === "thread_search_segments") {
        const remove = db.prepare(`DELETE FROM ${table} WHERE thread_id=?`);
        for (const thread of tables.threads) remove.run(thread.id);
      }
      if (table === "project_sources") {
        const unset = db.prepare("UPDATE project_sources SET is_default=0 WHERE project_id=?");
        for (const project of tables.projects) unset.run(project.id);
      }
      insertRows(db, table, rows);
      if (category !== "projects" && rows.length && (table === "app_settings_values" || table === "plugin_kv" || table === "plugin_settings")) {
        const check = db.prepare(`SELECT 1 FROM ${table} WHERE ${where} AND key=?${table === "app_settings_values" ? "" : " AND plugin_id=?"}`);
        for (const row of rows) {
          if (!check.get(...(table === "app_settings_values" ? [row.key] : [row.key, row.plugin_id]))) throw new Error(`Unexpected setting in ${category}.`);
        }
      }
    }
  }
}
