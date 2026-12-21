import { archivedProjectOptions, projectOptions, selectProjectTables } from "./projects.ts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, link, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { BackupSources } from "./backup-sources.ts";
import { readZip, writeZip, type Archive } from "./archive.ts";
import { configItems, exportConfig, filterConfigItems, prepareConfig, readOptional, readTransferConfig } from "./config.ts";
import { applyProjectAppearances, applyTables, database, dbPath, exportProjectAppearances, exportTables, isPortablePlugin, pluginRegistrations, pluginRoots, pluginSettingsIds, projectAppearancesSchema, schemaVersion, storedPluginIds, tablesSchema, type ProjectAppearances, type Row, type Tables } from "./database.ts";
import { copyTree, entries, excludePrivateFiles, FileChanges, snapshot, statOptional } from "./files.ts";
import { standaloneProjectId, standaloneChatsLabel, categories, isItemCategory, itemOptionsSchema, pluginOriginSchema, slugSchema, unavailableTransferMessage, type ReportProgress, type Category, type Inspection, type ItemOptions, type ItemSelection, type Manifest, type PluginOption, type PluginOrigin, type PluginSelection } from "./model.ts";
import { defaultPath, ExportPaths, importedPluginRoot, importPaths, safeRelative, type Profile } from "./paths.ts";
import { needsProjectParts, readProjectParts, writeProjectParts } from "./project-history.ts";
import { exportSessions, importSessions, nativeSchema, selectSessions } from "./sessions.ts";
import { restorePortableChats, type ImportProviders } from "./portable-chats.ts";

const payload = z.object({ tables: tablesSchema, config: z.unknown().optional(), native: nativeSchema.optional() }).strict();
const excludedState = /^(?:dist|imported-source|preserved-source|host-data|bridge-data|runtime|http-token|.*-wal|.*-shm|.*-journal)$/i;
const fileRoots = ["attachments", "thread-storage"];
const displayName = z.object({ bb: z.object({ name: z.string().trim().min(1).max(500) }) });
const originFile = "plugin-origins.json";
const projectAppearancesFile = "appearances.json";
const archivedOrigins = z.record(slugSchema, pluginOriginSchema);

async function readProjectData(archive: Archive) {
  return archive.manifest.version === 4 ? readProjectParts(archive) : payload.parse(await archive.json("projects/data.json"));
}

function pluginOrigin(sourceKind: unknown): PluginOrigin | undefined {
  if (typeof sourceKind !== "string" || !sourceKind) return undefined;
  return sourceKind === "builtin" ? "bundled" : "custom";
}

function originField(origin: PluginOrigin | undefined) {
  return origin ? { origin } : {};
}

function pluginName(manifest: unknown, fallback: string) {
  const parsed = displayName.safeParse(manifest);
  return parsed.success ? parsed.data.bb.name : fallback;
}

async function readPluginName(dir: string | undefined, id: string) {
  if (!dir) return id;
  try { return pluginName(JSON.parse(await readFile(join(dir, "package.json"), "utf8")), id); }
  catch { return id; }
}

function sortOptions<T extends { id: string; name: string }>(options: T[]) {
  return options.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

async function namePlugins(plugins: Omit<PluginOption, "name">[], roots: Map<string, string>) {
  return sortOptions(await Promise.all(plugins.map(async (plugin) => ({
    ...plugin, name: await readPluginName(roots.get(plugin.id), plugin.id),
  }))));
}

function availablePlugins(db: ReturnType<typeof database>) {
  const registrations = pluginRegistrations(db);
  const roots = new Map(registrations.map(({ id, root_dir }) => [id, root_dir]));
  const origins = new Map(registrations.map(({ id, source_kind }) => [id, pluginOrigin(source_kind)]));
  const ids = new Set([...roots.keys(), ...storedPluginIds(db)]);
  const plugins = [...ids].map((id) => ({ id, files: roots.has(id), settings: true, ...originField(origins.get(id)) }));
  return { plugins, roots };
}

export async function listPlugins(profile: Profile) {
  const db = database(dbPath(profile), true);
  try {
    const { plugins, roots } = availablePlugins(db);
    return namePlugins(plugins, roots);
  } finally { db.close(); }
}

const skillOption = (folder: string) => ({ id: `skill:${folder}`, name: folder });
const portableSkillFolder = (folder: string) => safeRelative(folder) && !excludePrivateFiles(folder);

async function installedSkills(profile: Profile): Promise<ItemOptions["skills"]> {
  const path = join(profile.data, "skills");
  if (!await statOptional(path)) return [];
  const root = await realpath(path);
  const options = await Promise.all((await entries(root)).map(async (entry) => {
    if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !portableSkillFolder(entry.name)) return [];
    const skill = await stat(join(root, entry.name, "SKILL.md")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    return skill?.isFile() ? [skillOption(entry.name)] : [];
  }));
  return options.flat();
}

function itemsWithSkills(configs: Map<Category, unknown>, skills: ItemOptions["skills"]): ItemOptions {
  const items = configItems(configs);
  return { ...items, skills: sortOptions([...items.skills, ...skills]) };
}

function localProjects(db: ReturnType<typeof database>) {
  return sortOptions(projectOptions(db.prepare("SELECT id, name FROM projects").all() as Row[]));
}

export async function listTransferItems(profile: Profile, available: Category[] = categories) {
  const [configs, skills] = await Promise.all([
    readTransferConfig(profile, available.filter(isItemCategory)),
    available.includes("skills") ? installedSkills(profile) : [],
  ]);
  const items = itemsWithSkills(configs, skills);
  if (available.includes("projects")) {
    const db = database(dbPath(profile), true);
    try { items.projects = localProjects(db); } finally { db.close(); }
  }
  return items;
}

async function archiveItems(archive: Archive, selection: Category[], projectRows?: Row[]) {
  const configs = new Map<Category, unknown>();
  const skills: ItemOptions["skills"] = [];
  for (const category of selection.filter(isItemCategory)) {
    if (category === "projects") continue;
    const { config } = payload.parse(await archive.json(`${category}/data.json`));
    if (config !== undefined) configs.set(category, config);
  }
  if (selection.includes("skills")) {
    for (const filename of archive.filenames) {
      const [category, part, folder, file, ...rest] = filename.split("/");
      if (category === "skills" && part === "skills" && file?.toUpperCase() === "SKILL.MD" && !rest.length && portableSkillFolder(folder)) {
        skills.push(skillOption(folder));
      }
    }
  }
  const items = itemsWithSkills(configs, skills);
  if (selection.includes("projects")) {
    const index = "projects/project-list.json";
    if (projectRows) items.projects = projectOptions(projectRows);
    else if (archive.has(index)) {
      items.projects = itemOptionsSchema.shape.projects.parse(await archive.json(index));
    } else {
      const { tables } = await readProjectData(archive);
      items.projects = archivedProjectOptions(tables);
    }
    items.projects = sortOptions(items.projects.map((item) => item.id === standaloneProjectId ? { ...item, name: standaloneChatsLabel } : item));
  }
  return items;
}

function selectedItems(options: ItemOptions, requested?: ItemSelection): Required<ItemSelection> {
  const ids = requested?.projects && new Set(requested.projects);
  return {
    projects: options.projects.filter(({ id }) => !ids || ids.has(id)).map(({ id }) => id),
    skills: options.skills.filter(({ id }) => !requested || requested.skills.includes(id)).map(({ id }) => id),
    mcp: options.mcp.filter(({ id }) => !requested || requested.mcp.includes(id)).map(({ id }) => id),
  };
}

function selectedPlugins(plugins: Omit<PluginOption, "name">[], selection: Category[], requested?: PluginSelection): PluginSelection {
  const files = requested && new Set(requested.files);
  const settings = requested && new Set(requested.settings);
  return {
    files: selection.includes("plugins") ? plugins.filter((plugin) => plugin.files && (!files || files.has(plugin.id))).map(({ id }) => id) : [],
    settings: selection.includes("pluginSettings") ? plugins.filter((plugin) => plugin.settings && (!settings || settings.has(plugin.id))).map(({ id }) => id) : [],
  };
}

function selectedCategories(selection: Category[], plugins: PluginSelection, items?: Required<ItemSelection>) {
  const result = selection.filter((key) =>
    (key !== "plugins" || plugins.files.length > 0) && (key !== "pluginSettings" || plugins.settings.length > 0)
    && (!items || !isItemCategory(key) || items[key].length > 0));
  if (!result.length) throw new Error("Choose at least one item to transfer.");
  return result;
}

export async function profileFor(dataDir: string): Promise<Profile> {
  const home = homedir();
  const data = await realpath(dataDir);
  const codex = resolve(process.env.CODEX_HOME || join(home, ".codex"));
  const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const claudeConfig = process.env.CLAUDE_CONFIG_DIR ? join(claude, ".claude.json") : join(home, ".claude.json");
  const hostId = (await readOptional(join(data, "host-id")))?.trim() || "";
  return { data, home, codex, claude, claudeConfig, hostId };
}

export function absolute(value: string) {
  if (!isAbsolute(value) || value.includes("\0")) throw new Error("Enter an absolute path on the BB computer.");
  return resolve(value);
}

export async function exportFolder(value: string) {
  const path = absolute(value);
  if (!(await stat(path)).isDirectory()) throw new Error("Choose an existing export folder.");
  await access(path, constants.W_OK);
  return path;
}

async function expectedCopy(source: string, destination: string, options: Parameters<typeof copyTree>[2] = {}) {
  if (!await statOptional(source)) return;
  await copyTree(source, destination, options);
}

export async function exportProfile(profile: Profile, folder: string, requested: Category[], pluginSelection?: PluginSelection, itemSelection?: ItemSelection, report?: ReportProgress) {
  report?.({ phase: "Preparing", files: 0, bytes: 0 });
  const target = await exportFolder(folder);
  const time = new Date().toISOString();
  const tmp = await mkdtemp(join(profile.data, ".bb-export-"));
  let tempFile: string | undefined;
  const sources = new BackupSources(tmp, report && ((files, bytes) => report({ phase: "Preparing", files, bytes })));
  const warnings = new Set<string>();
  const warn = (message: string) => warnings.add(message);
  const paths = new ExportPaths(profile);
  try {
    const configs = await readTransferConfig(profile, requested);
    const skills = itemSelection && requested.includes("skills") ? await installedSkills(profile) : [];
    let items: Required<ItemSelection> | undefined;
    const db = database(dbPath(profile), true);
    let data: ReturnType<typeof exportTables>;
    let schema: string;
    let roots: Map<string, string>;
    let inventory: ReturnType<typeof availablePlugins>;
    let plugins: PluginSelection;
    let selection: Category[];
    let projectAppearances: ProjectAppearances;
    try {
      ({ schema, roots, data, inventory, plugins, selection, projectAppearances } = db.transaction(() => {
        const roots = pluginRoots(db);
        for (const [id, directory] of roots) paths.plugin(directory, id);
        const inventory = availablePlugins(db);
        const plugins = selectedPlugins(inventory.plugins, requested, pluginSelection);
        if (itemSelection) {
          const options = itemsWithSkills(configs, skills);
          if (requested.includes("projects")) options.projects = localProjects(db);
          items = selectedItems(options, itemSelection);
        }
        const selection = selectedCategories(requested, plugins, items);
        const tableSelection = items ? selection.filter((category) => category !== "mcp") : selection;
        return { schema: schemaVersion(db), roots, inventory, plugins, selection, data: exportTables(db, tableSelection, paths, plugins, requested.includes("projects") ? items?.projects : undefined),
          projectAppearances: selection.includes("projects") ? exportProjectAppearances(db, items?.projects) : [] };
      })());
    } finally { db.close(); }
    const skillIds = new Set(items?.skills);
    const config = exportConfig(filterConfigItems(configs, items), paths, selection);
    const archivedFiles = new Set(plugins.files);
    const archivedSettings = new Set(plugins.settings);
    const options = await namePlugins(inventory.plugins.map(({ id }) => ({
      id, files: archivedFiles.has(id), settings: archivedSettings.has(id),
    })).filter(({ files, settings }) => files || settings), inventory.roots);
    const projectData = data.get("projects");
    const multipartProjects = projectData !== undefined && needsProjectParts(projectData);
    for (const category of selection) {
      const stage = join(tmp, category);
      await mkdir(stage);
      const tables = data.get(category) ?? {};
      let native: z.infer<typeof nativeSchema> | undefined;
      const skipped = () => warn(`Some special files or links were omitted from ${category}.`);
      switch (category) {
        case "settings":
          await expectedCopy(join(profile.data, "AGENTS.md"), join(stage, "AGENTS.md"), { followLinks: true, skipped });
          await expectedCopy(join(profile.data, "theme"), join(stage, "theme"), { skipped, skip: excludePrivateFiles });
          break;
        case "plugins":
          for (const [id, root] of roots) {
            if (!archivedFiles.has(id)) continue;
            const source = await realpath(root).catch(() => { throw new Error(`Installed plugin ${id} could not be read.`); });
            const prefix = `plugins/sources/${id}`;
            await sources.collect(source, prefix, { skip: excludePrivateFiles, skipped });
            await validatePluginSource(id, source, path => sources.files.has(prefix + "/" + path));
          }
          break;
        case "pluginSettings": {
          for (const id of plugins.settings) {
            const source = join(profile.data, "plugins", id), dest = join(stage, "state", id);
            for (const entry of await entries(source)) {
              if (excludedState.test(entry.name) || excludePrivateFiles(entry.name) || !safeRelative(entry.name)) continue;
              if (entry.name === "data.db" && entry.isFile()) { await mkdir(dest, { recursive: true }); await snapshot(join(source, entry.name), join(dest, entry.name)); }
              else await sources.collect(join(source, entry.name), `pluginSettings/state/${id}/${entry.name}`, { skip: excludePrivateFiles, skipped });
            }
          }
          break;
        }
        case "skills": {
          const source = join(profile.data, "skills");
          const options = { followLinks: true, skip: excludePrivateFiles, skipped };
          if (!items) await sources.collect(source, "skills/skills", options);
          else for (const skill of skills.filter(({ id }) => skillIds.has(id))) {
            await sources.collect(join(source, skill.name), `skills/skills/${skill.name}`, options);
            if (!sources.files.has(`skills/skills/${skill.name}/SKILL.md`)) throw new Error(`Installed skill ${skill.name} could not be read.`);
          }
          break;
        }
        case "projects":
          await writeFile(join(stage, "project-list.json"), JSON.stringify(archivedProjectOptions(tables)), { mode: 0o600 });
          if (projectAppearances.length) {
            await writeFile(join(stage, projectAppearancesFile), JSON.stringify(projectAppearances), { mode: 0o600 });
          }
          for (const [root, items] of [["attachments", tables.projects], ["thread-storage", tables.threads]] as const) {
            for (const { id } of items) {
              const key = slugSchema.parse(id);
              await sources.collect(join(profile.data, root, key), `projects/${root}/${key}`, { skip: excludePrivateFiles });
            }
          }
          native = await exportSessions(profile, stage, tables, warn);
          break;
      }
      report?.({ phase: "Preparing", files: sources.files.size, bytes: sources.bytes });
      const content = category === "projects" && multipartProjects ? { parts: await writeProjectParts(stage, tables) } : { tables };
      await writeFile(join(stage, "data.json"), JSON.stringify({ ...content, config: config.get(category), native }), { mode: 0o600 });
    }
    const manifestFields = { format: "bb-import-export" as const, createdAt: time, platform: process.platform,
      arch: process.arch, schema, categories: selection, mappings: paths.mappings, warnings: [...warnings] };
    const origins = Object.fromEntries(inventory.plugins
      .filter(({ id, origin }) => origin && (archivedFiles.has(id) || archivedSettings.has(id)))
      .map(({ id, origin }) => [id, origin]));
    if (Object.keys(origins).length) {
      // Older readers ignore additional files within an existing category.
      const category = selection.includes("pluginSettings") ? "pluginSettings" : "plugins";
      await writeFile(join(tmp, category, originFile), JSON.stringify(origins), { mode: 0o600 });
    }
    // Older versions restore whole sections, so they must reject item-selective backups.
    const itemSelectionEnabled = items !== undefined && selection.some(isItemCategory);
    const manifest: Manifest = multipartProjects ? { ...manifestFields, version: 4, plugins: options, itemSelection: itemSelectionEnabled }
      : itemSelectionEnabled ? { ...manifestFields, version: 3, plugins: options }
      : options.length ? { ...manifestFields, version: 2, plugins: options } : { ...manifestFields, version: 1 };
    const name = `BB-backup-${time.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const result = join(target, `${name}.zip`);
    const partial = join(target, `.${name}.partial`);
    await writeZip(tmp, partial, manifest, sources, report);
    tempFile = partial;
    report?.({ phase: "Publishing", files: sources.files.size, bytes: sources.bytes });
    await link(tempFile, result).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOSYS" && error.code !== "ENOTSUP" && error.code !== "EPERM") throw error;
      const destination = await open(result, "wx", 0o600);
      try {
        const input = await open(partial, "r");
        try {
          for await (const chunk of input.createReadStream()) await destination.writeFile(chunk);
        } finally { await input.close(); }
      } catch (failure) {
        await destination.close();
        await rm(result, { force: true });
        throw failure;
      } finally { await destination.close(); }
    });
    return { path: result, warnings: [...warnings] };
  } finally {
    report?.({ phase: "Cleaning up", files: sources.files.size, bytes: sources.bytes });
    if (tempFile) await rm(tempFile, { force: true }).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

function compatible(profile: Profile, manifest: Manifest) {
  const db = database(dbPath(profile), true);
  try {
    if (schemaVersion(db) !== manifest.schema) throw new Error("Install the same BB version used to create this backup before importing it.");
  } finally { db.close(); }
}

async function archivePlugins(profile: Profile, archive: Archive): Promise<PluginOption[]> {
  const { manifest } = archive;
  if (!manifest.categories.some((category) => category === "plugins" || category === "pluginSettings")) return [];
  const files = new Set<string>();
  const settings = new Set<string>();
  const origins = new Map<string, PluginOrigin>();
  if (manifest.categories.includes("plugins")) {
    const { tables } = payload.parse(await archive.json("plugins/data.json"));
    for (const row of tables.plugins ?? []) {
      if (!isPortablePlugin(row.id)) continue;
      files.add(row.id);
      const origin = pluginOrigin(row.source_kind);
      if (origin) origins.set(row.id, origin);
    }
  }
  const savedOriginsPath = ["pluginSettings", "plugins"]
    .map((category) => `${category}/${originFile}`).find((path) => archive.has(path));
  if (savedOriginsPath) {
    const parsed = archivedOrigins.safeParse(await archive.json(savedOriginsPath, 1024 * 1024).catch(() => null));
    if (parsed.success) {
      for (const [id, origin] of Object.entries(parsed.data)) if (!origins.has(id)) origins.set(id, origin);
    }
  }
  const db = database(dbPath(profile), true);
  let registrations: Map<string, ReturnType<typeof pluginRegistrations>[number]>;
  try { registrations = new Map(pluginRegistrations(db).map((plugin) => [plugin.id, plugin])); }
  finally { db.close(); }
  const originFor = (id: string) => origins.get(id) ?? (archive.has(`plugins/sources/${id}/package.json`)
    ? "custom" : pluginOrigin(registrations.get(id)?.source_kind));
  if (manifest.version !== 1) {
    return sortOptions(manifest.plugins.filter(({ id }) => isPortablePlugin(id)).map((plugin) => ({
      ...plugin, ...originField(originFor(plugin.id)),
    })));
  }
  if (manifest.categories.includes("pluginSettings")) {
    const { tables } = payload.parse(await archive.json("pluginSettings/data.json"));
    for (const id of [...files, ...pluginSettingsIds(tables)]) settings.add(id);
    for (const filename of archive.filenames) {
      const [category, part, id] = filename.split("/");
      if (category === "pluginSettings" && part === "state" && isPortablePlugin(id)) settings.add(id);
    }
  }
  if (!files.size && !settings.size) return [];
  return sortOptions(await Promise.all([...new Set([...files, ...settings])].map(async (id) => {
    const packagePath = `plugins/sources/${id}/package.json`;
    const name = archive.has(packagePath)
      ? pluginName(await archive.json(packagePath), id)
      : await readPluginName(registrations.get(id)?.root_dir, id);
    return { id, name, files: files.has(id), settings: settings.has(id), ...originField(originFor(id)) };
  })));
}

export async function inspectProfile(profile: Profile, path: string, available: Category[] = categories): Promise<Inspection> {
  return readZip(absolute(path), async (archive) => {
    const { manifest, fingerprint } = archive;
    compatible(profile, manifest);
    const selection = manifest.categories.filter((category) => available.includes(category));
    if (!selection.length) throw new Error("This backup contains no sections available in this version.");
    const warnings = [...manifest.warnings];
    if (selection.length !== manifest.categories.length) warnings.push(unavailableTransferMessage);
    if (manifest.categories.includes("plugins") && (manifest.platform !== process.platform || manifest.arch !== process.arch)) {
      warnings.push("The backup is from a different platform. Plugins with native dependencies may need to be rebuilt on this computer.");
    }
    const [plugins, items] = await Promise.all([archivePlugins(profile, archive), archiveItems(archive, selection)]);
    return { fingerprint, categories: selection, createdAt: manifest.createdAt, warnings, plugins, items,
      paths: manifest.mappings.filter(({ category }) => selection.includes(category))
        .map((entry) => ({ id: entry.id, category: entry.category, label: entry.label, path: defaultPath(profile, entry) })) };
  });
}

async function validatePluginSource(id: string, folder: string, included?: (path: string) => boolean) {
  if (included && !included("package.json")) throw new Error(`Installed plugin ${id} is missing its manifest.`);
  const manifest = z.object({ name: z.string(), bb: z.object({ server: z.string().optional(), app: z.string().optional(), host: z.string().optional() }).passthrough() }).parse(JSON.parse(await readFile(join(folder, "package.json"), "utf8")));
  const name = manifest.name.split("/").at(-1)!.replace(/^bb-plugin-/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (name !== id) throw new Error(`Plugin files do not match registration ${id}.`);
  for (const file of [manifest.bb.server, manifest.bb.app, manifest.bb.host]) {
    if (!file) continue;
    const path = file.replace(/^\.\//, "");
    if (!safeRelative(path) || !(included ? included(path) : (await statOptional(join(folder, path)))?.isFile())) throw new Error(`Plugin ${id} has an invalid entry file.`);
  }
}

export async function importProfile(profile: Profile, filename: string, fingerprint: string, requested: Category[], overrides: Record<string, string>, pluginSelection?: PluginSelection, itemSelection?: ItemSelection, report?: ReportProgress, providers?: ImportProviders) {
  report?.({ phase: "Checking archive", files: 0, bytes: 0 });
  return readZip(absolute(filename), async (archive) => {
    if (archive.fingerprint !== fingerprint) throw new Error("The archive changed. Review it again before importing.");
    if (!requested.every((category) => archive.manifest.categories.includes(category))) throw new Error("The archive does not include every selected category.");
    compatible(profile, archive.manifest);
    const plugins = selectedPlugins(await archivePlugins(profile, archive), requested, pluginSelection);
    const projectData = requested.includes("projects") ? await readProjectData(archive) : undefined;
    const usesItemSelection = archive.manifest.version === 4 ? archive.manifest.itemSelection : archive.manifest.version === 3;
    const items = itemSelection || usesItemSelection
      ? selectedItems(await archiveItems(archive, requested, projectData?.tables.projects), itemSelection) : undefined;
    const selection = selectedCategories(requested, plugins, items);
    const skillIds = new Set(items?.skills);
    const files = new Set(plugins.files);
    const settings = new Set(plugins.settings);
    const stage = await mkdtemp(join(profile.data, ".bb-restore-"));
    const changes = new FileChanges([profile.data, profile.home, profile.codex, profile.claude]);
    const warnings: string[] = [];
    const db = database(dbPath(profile));
    try {
      if (projectData && items) {
        projectData.tables = selectProjectTables(projectData.tables, items.projects);
        projectData.native = selectSessions(projectData.native ?? [], projectData.tables);
      }
      const chats = providers && projectData && selection.includes("projects")
        ? restorePortableChats(db, projectData.tables, projectData.native ?? [], providers, selection.includes("settings"))
        : undefined;
      if (chats?.repaired.length) {
        const backup = join(profile.data, `before-chat-repair-${randomUUID()}.db`);
        await snapshot(dbPath(profile), backup);
        warnings.push(`Updated the provider for ${chats.repaired.length} imported chats. Database backup: ${backup}`);
      }
      if (chats?.skipped.size && projectData) {
        projectData.native = selectSessions(projectData.native ?? [], projectData.tables);
        warnings.push(`Kept ${chats.skipped.size} existing chats with their local history and sessions.`);
      }
      const projectIds = new Set(projectData?.tables.projects.map((row) => row.id));
      const threadIds = new Set(projectData?.tables.threads.map((row) => row.id));
      const sessions = new Set(projectData?.native?.map(({ kind, file }) => `projects/native/${kind}/${file}`));
      const childFolders = new Set(projectData?.native?.filter(({ kind }) => kind === "claude")
        .map(({ file }) => `projects/native/claude/${file.slice(0, -6)}`));
      await archive.extract(stage, selection, (filename) => {
        const [category, part, id] = filename.split("/");
        if (category === "projects") {
          if (part === "attachments") return projectIds.has(id);
          if (part === "thread-storage") return threadIds.has(id);
          if (part === "native") return sessions.has(filename) || childFolders.has(filename.split("/").slice(0, 5).join("/"));
          return part === projectAppearancesFile;
        }
        if (category === "plugins" && part === "sources") return files.has(id);
        if (category === "pluginSettings" && part === "state") return settings.has(id);
        if (items && category === "skills" && part === "skills") return skillIds.has(skillOption(id).id);
        return true;
      }, report);
      report?.({ phase: "Preparing replacements", files: 0, bytes: 0 });
      const data = new Map<Category, Tables>();
      const configs = new Map<Category, unknown>();
      let native: z.infer<typeof nativeSchema> = [];
      let projectAppearances: ProjectAppearances = [];
      for (const category of categories) {
        if (!selection.includes(category)) continue;
        const content = category === "projects" ? projectData! : payload.parse(JSON.parse(await readFile(join(stage, category, "data.json"), "utf8")));
        if (!items || category !== "mcp") data.set(category, content.tables);
        if (content.config !== undefined) configs.set(category, content.config);
        if (category === "projects") {
          native = content.native ?? [];
          const appearances = await readOptional(join(stage, "projects", projectAppearancesFile));
          if (appearances !== undefined) projectAppearances = projectAppearancesSchema.parse(JSON.parse(appearances))
            .filter(({ projectId }) => !items || projectIds.has(projectId));
        }
      }
      const pluginIds = new Set<string>();
      const roots = pluginRoots(db);
      for (const row of data.get("plugins")?.plugins ?? []) {
        if (typeof row.id !== "string" || !files.has(row.id) || row.source_kind === "builtin") continue;
        const id = slugSchema.parse(row.id);
        if (!isPortablePlugin(id) || pluginIds.has(id) || id.startsWith("bb--")) throw new Error("Unexpected plugin registration in archive.");
        const source = join(stage, "plugins", "sources", id);
        await validatePluginSource(id, source);
        const target = importedPluginRoot(profile, id);
        await changes.stage(target, source, { moveSource: true });
        pluginIds.add(id);
        roots.set(id, target);
      }
      const decode = importPaths(profile, archive.manifest.mappings, overrides, roots);
      await prepareConfig(profile, filterConfigItems(configs, items), decode, (path, content) => changes.text(path, content), !!items);
      const replace = async (category: Category, part: string) => {
        const source = join(stage, category, part);
        await changes.stage(join(profile.data, part), await statOptional(source) ? source : undefined, { moveSource: true });
      };
      if (selection.includes("settings")) { await replace("settings", "AGENTS.md"); await replace("settings", "theme"); }
      if (selection.includes("skills")) {
        if (!items) await replace("skills", "skills");
        else for (const skill of await entries(join(stage, "skills", "skills"))) {
          await changes.stage(join(profile.data, "skills", skill.name), join(stage, "skills", "skills", skill.name), { moveSource: true });
        }
      }

      if (selection.includes("pluginSettings")) {
        for (const plugin of await entries(join(stage, "pluginSettings", "state"))) {
          const id = slugSchema.parse(plugin.name);
          if (!plugin.isDirectory() || !isPortablePlugin(id)) throw new Error("Invalid plugin state in archive.");
          for (const entry of await entries(join(stage, "pluginSettings", "state", id))) {
            if (excludePrivateFiles(entry.name) || excludedState.test(entry.name)) throw new Error("The archive contains a non-portable plugin state file.");
            const source = join(stage, "pluginSettings", "state", id, entry.name);
            const dest = join(profile.data, "plugins", id, entry.name);
            if (entry.name === "data.db") await changes.sqlite(dest, source);
            else await changes.stage(dest, source, { moveSource: true });
          }
        }
      }
      if (selection.includes("projects")) {
        const tables = data.get("projects")!;
        for (const root of fileRoots) {
          const items: Row[] = tables[root === "attachments" ? "projects" : "threads"] ?? [];
          for (const { id } of items) {
            const key = slugSchema.parse(id);
            const source = join(stage, "projects", root, key);
            if (await statOptional(source)) await changes.stage(join(profile.data, root, key), source, { moveSource: true });
          }
        }
        await importSessions(profile, join(stage, "projects"), native, decode, changes);
        const workspaces = new Set((tables.project_sources ?? []).map((source) => typeof source.path === "string" && decode(source.path)).filter((path): path is string => !!path));
        let missing = 0;
        for (const workspace of workspaces) if (!(await statOptional(workspace))?.isDirectory()) missing++;
        if (missing) warnings.push(`${missing} project folders do not exist at their destination paths. Restore those workspaces before running their threads.`);
      }

      // Validate row constraints before applying any staged changes. Recheck them under the commit lock.
      const apply = () => {
        chats?.check();
        applyTables(db, data, profile, decode, (id) => pluginIds.has(id), plugins, requested.includes("projects") ? items?.projects : undefined);
        if (projectAppearances.length) applyProjectAppearances(db, data.get("projects")!.projects, projectAppearances);
      };
      report?.({ phase: "Checking database", files: 0, bytes: 0 });
      db.exec("BEGIN IMMEDIATE");
      try { apply(); } finally { db.exec("ROLLBACK"); }
      try {
        report?.({ phase: "Applying changes", files: 0, bytes: 0 });
        await changes.applyDatabases();
        db.transaction(() => { apply(); changes.applyFiles(); }).immediate();
      } catch (error) {
        await changes.rollback();
        throw error;
      }
      return { restartRequired: true, warnings };
    } finally {
      db.close();
      report?.({ phase: "Cleaning up", files: 0, bytes: 0 });
      await changes.cleanup();
      await rm(stage, { force: true, recursive: true }).catch(() => undefined);
    }
  });
}
