import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { parse, stringify } from "smol-toml";
import { readZip, writeZip } from "../archive.ts";
import { applyTables, exportTables, pluginRoots } from "../database.ts";
import { exportHistorySelection, standaloneProjectId, inspectionSchema, type ItemSelection } from "../model.ts";
import { ExportPaths, type Profile } from "../paths.ts";
import plugin, { rpcContract } from "../server.ts";
import { exportProfile, importProfile, inspectProfile, listTransferItems } from "../transfer.ts";

async function profile(home: string): Promise<Profile> {
  const data = join(home, "bb");
  const codex = join(home, "codex");
  const claude = join(home, "claude");
  await Promise.all([data, codex, claude].map((dir) => mkdir(dir, { recursive: true })));
  const db = new Database(join(data, "bb.db"));
  try {
    db.exec(`
      CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT);
      INSERT INTO __drizzle_migrations VALUES (1, 'fixture');
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE plugins (id TEXT PRIMARY KEY, root_dir TEXT, source_kind TEXT, removed_at TEXT);
      CREATE TABLE plugin_settings (plugin_id TEXT, key TEXT, value TEXT);
      CREATE TABLE plugin_kv (plugin_id TEXT, key TEXT, value TEXT, updated_at INTEGER, PRIMARY KEY(plugin_id, key));
      CREATE TABLE app_settings_values (key TEXT, value TEXT);
    `);
  } finally { db.close(); }
  return { data, home, codex, claude, claudeConfig: join(claude, ".claude.json"), hostId: "" };
}

async function skill(target: Profile, name: string, content: string) {
  const dir = join(target.data, "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), content);
  await writeFile(join(dir, "reference.txt"), content);
  await writeFile(join(dir, ".env"), "private fixture");
}

test("loads settings, browses and transfers plugins with either plugin table layout", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-transfer-plugin-schema-"));
  try {
    await Promise.all([mkdir(join(root, "picked")), writeFile(join(root, "backup.zip"), "fixture")]);
    for (const hasOptionalColumns of [false, true]) {
      const target = await profile(join(root, String(hasOptionalColumns)));
      const db = new Database(join(target.data, "bb.db"));
      try {
        db.exec(`
          ALTER TABLE plugins ADD COLUMN source TEXT;
          ALTER TABLE plugins ADD COLUMN source_path TEXT;
          ALTER TABLE plugins ADD COLUMN active_artifact_id TEXT;
          ALTER TABLE plugins ADD COLUMN version TEXT NOT NULL DEFAULT '1.0.0';
          ALTER TABLE plugins ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE plugins ADD COLUMN installed_at INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE plugins ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
        `);
        if (hasOptionalColumns) db.exec("ALTER TABLE plugins ADD COLUMN enabled_follows_default INTEGER NOT NULL DEFAULT 1");
        else db.exec("ALTER TABLE plugins DROP COLUMN removed_at");
        const add = db.prepare("INSERT INTO plugins (id, root_dir, source_kind) VALUES (?, ?, ?)");
        add.run("installed-example", root, "path");
        add.run("bundled-example", root, "builtin");
        add.run("import-export-release", root, "path");
        if (hasOptionalColumns) {
          add.run("removed-example", root, "path");
          db.exec("UPDATE plugins SET removed_at='removed' WHERE id='removed-example'");
        }

        const { bb, harness } = createFakePluginHost({ dataDir: target.data });
        await plugin(bb);
        const { callRpc } = harness.behavior;
        const { plugins } = rpcContract.defaults.output.parse(await callRpc("defaults", null));
        assert.deepEqual(plugins.map(({ id }) => id), ["bundled-example", "installed-example"]);
        assert.deepEqual([...pluginRoots(db).keys()], ["installed-example"]);
        const folder = rpcContract.browse.output.parse(await callRpc("browse", { path: root, kind: "folder" }));
        assert(folder.items.some(({ label, directory }) => label === "picked" && directory));
        assert(!folder.items.some(({ label }) => label === "backup.zip"));
        const archive = rpcContract.browse.output.parse(await callRpc("browse", { path: root, kind: "archive" }));
        assert(archive.items.some(({ label, directory }) => label === "backup.zip" && !directory));

        const selection = { files: ["installed-example", "bundled-example", "removed-example"], settings: [] };
        const data = exportTables(db, ["plugins"], new ExportPaths(target), selection);
        const rows = data.get("plugins")?.plugins ?? [];
        assert.deepEqual(rows.map(({ id }) => id).sort(), ["bundled-example", "installed-example"]);
        assert(rows.every(({ enabled_follows_default }) => enabled_follows_default === Number(hasOptionalColumns)));
        db.exec("UPDATE plugins SET enabled=0");
        applyTables(db, data, target, (text) => text, (id) => id === "installed-example", selection);
        const restored = db.prepare("SELECT id FROM plugins WHERE enabled=1 ORDER BY id").pluck().all();
        assert.deepEqual(restored, ["bundled-example", "installed-example"]);
      } finally { db.close(); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("selects installed skills and connections for export and selectively merges them on import", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-transfer-items-"));
  try {
    const source = await profile(join(root, "source"));
    const target = await profile(join(root, "target"));
    const codex = (profile: Profile) => join(profile.codex, "config.toml");
    const outside = resolve(root, "outside", "tool.js");
    await skill(source, "alpha", "new alpha");
    await skill(source, "beta", "new beta");
    await skill(source, "gamma", "new gamma");
    await skill(target, "alpha", "old alpha");
    await skill(target, "beta", "old beta");
    await writeFile(join(source.data, "config.json"), JSON.stringify({ sharedSkillRoots: { user: [outside], project: [] } }));
    await writeFile(join(target.data, "config.json"), JSON.stringify({ sharedSkillRoots: { user: ["kept"], project: [] } }));
    await writeFile(codex(source), stringify({ mcp_servers: {
      shared: { command: "node", args: [outside], env: { API_TOKEN: "source test credential" } },
      omitted: { command: "other" },
    } }));
    await writeFile(codex(target), stringify({ mcp_servers: {
      shared: { command: "old", env: { API_TOKEN: "target test credential" } },
      kept: { command: "keep" },
    } }));
    await writeFile(source.claudeConfig, JSON.stringify({ mcpServers: { shared: { command: "other provider" } } }));
    await writeFile(target.claudeConfig, JSON.stringify({ mcpServers: { shared: { command: "keep provider" } } }));

    const options = await listTransferItems(source);
    assert.deepEqual(options.skills.map(({ id }) => id), ["skill:alpha", "skill:beta", "skill:gamma", "shared-roots"]);
    assert.deepEqual(options.mcp.map(({ id }) => id), ["codex:omitted", "claude:shared", "codex:shared"]);
    const selected: ItemSelection = { skills: ["skill:alpha", "skill:beta"], mcp: ["codex:shared", "claude:shared"] };
    const { path } = await exportProfile(source, root, ["skills", "mcp"], undefined, selected);
    await readZip(path, async (archive) => {
      assert.equal(archive.manifest.version, 3);
      const names = [...archive.filenames];
      assert(names.includes("skills/skills/alpha/reference.txt"));
      assert(!names.some((name) => name.includes("/gamma/") || name.endsWith("/.env")));
      const mcp = JSON.stringify(await archive.json("mcp/data.json"));
      assert(!mcp.includes("source test credential"));
      assert(!mcp.includes("omitted"));
      const skills = JSON.stringify(await archive.json("skills/data.json"));
      assert(!skills.includes("sharedSkillRoots"));
    });

    const inspection = await inspectProfile(target, path);
    assert.deepEqual(inspection.items.skills.map(({ id }) => id), ["skill:alpha", "skill:beta"]);
    assert.deepEqual(inspection.items.mcp.map(({ id }) => id), ["claude:shared", "codex:shared"]);
    assert.deepEqual(inspection.items.mcp.find(({ id }) => id === "codex:shared")?.mappings, [inspection.paths[0].id]);
    await assert.rejects(importProfile(target, path, inspection.fingerprint, ["mcp"], {}, undefined, { skills: [], mcp: [] }), /Choose at least one item/);
    await importProfile(target, path, inspection.fingerprint, ["skills", "mcp"], {}, undefined, { skills: ["skill:alpha"], mcp: ["codex:shared"] });
    const skillText = (name: string) => readFile(join(target.data, "skills", name, "reference.txt"), "utf8");
    assert.equal(await skillText("alpha"), "new alpha");
    assert.equal(await skillText("beta"), "old beta");
    const restored = parse(await readFile(codex(target), "utf8")).mcp_servers;
    assert.deepEqual(JSON.parse(JSON.stringify(restored)), {
      shared: { command: "node", args: [inspection.paths[0].path], env: { API_TOKEN: "target test credential" } },
      kept: { command: "keep" },
    });
    assert.equal(JSON.parse(await readFile(target.claudeConfig, "utf8")).mcpServers.shared.command, "keep provider");
    assert.deepEqual(JSON.parse(await readFile(join(target.data, "config.json"), "utf8")).sharedSkillRoots.user, ["kept"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("reads older backups and preserves unselected items when importing them with item selection", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-transfer-legacy-items-"));
  try {
    const source = await profile(join(root, "source"));
    const target = await profile(join(root, "target"));
    await skill(source, "legacy", "legacy skill");
    await skill(target, "kept", "local skill");
    const sourceRoots = { user: [join(source.home, "source-skills")], project: [] };
    await writeFile(join(source.data, "config.json"), JSON.stringify({ sharedSkillRoots: sourceRoots }));
    await writeFile(join(target.data, "config.json"), JSON.stringify({ sharedSkillRoots: { user: ["kept"], project: [] } }));
    const { path } = await exportProfile(source, root, ["skills"]);
    await readZip(path, async ({ manifest }) => assert.equal(manifest.version, 1));
    const inspection = await inspectProfile(target, path);
    assert.deepEqual(inspection.items.skills.map(({ id }) => id), ["skill:legacy", "shared-roots"]);
    await importProfile(target, path, inspection.fingerprint, ["skills"], {}, undefined, { skills: ["skill:legacy", "shared-roots"], mcp: [] });
    assert.equal(await readFile(join(target.data, "skills", "legacy", "SKILL.md"), "utf8"), "legacy skill");
    assert.equal(await readFile(join(target.data, "skills", "kept", "SKILL.md"), "utf8"), "local skill");
    const current = JSON.parse(await readFile(join(target.data, "config.json"), "utf8"));
    assert.deepEqual(current.sharedSkillRoots.user, ["kept", join(target.home, "source-skills")]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the plugin pauses MCP transfers and restores skills from mixed backups", { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-transfer-paused-mcp-"));
  try {
    const source = await profile(join(root, "source"));
    const target = await profile(join(root, "target"));
    await skill(source, "example", "source skill");
    const connectionFile = join(source.codex, "config.toml");
    await writeFile(connectionFile, stringify({ mcp_servers: { sample: { command: resolve(root, "tools", "sample") } } }));
    const mixed = await exportProfile(source, root, ["skills", "mcp"]);
    const connectionsOnly = await exportProfile(source, root, ["mcp"]);

    const { bb, harness } = createFakePluginHost({ dataDir: target.data });
    await plugin(bb);
    const { callRpc } = harness.behavior;
    const inspection = inspectionSchema.parse(await callRpc("inspect", { path: mixed.path }));
    assert.deepEqual(inspection.categories, ["skills"]);
    assert.deepEqual(inspection.items.skills.map(({ id }) => id), ["skill:example"]);
    assert.deepEqual(inspection.items.mcp, []);
    assert.deepEqual(inspection.paths, []);
    assert.match(inspection.warnings.join(" "), /Some sections are unavailable in this version/);
    await assert.rejects(callRpc("inspect", { path: connectionsOnly.path }), /This backup contains no sections available in this version/);
    await assert.rejects(callRpc("exportStart", { path: join(root, "missing"), selection: ["mcp"] }));
    await assert.rejects(callRpc("importStart", {
      path: mixed.path, fingerprint: "0".repeat(64), selection: ["skills", "mcp"], paths: {},
    }));
    assert.equal(await callRpc("job"), null);

    const result = await importProfile(target, mixed.path, inspection.fingerprint, inspection.categories, {}, undefined, {
      skills: ["skill:example"], mcp: ["codex:sample"],
    });
    assert.equal(result.restartRequired, true);
    assert.equal(await readFile(join(target.data, "skills", "example", "SKILL.md"), "utf8"), "source skill");
    await assert.rejects(readFile(join(target.codex, "config.toml")), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function seedProjects(target: Profile, marker: string, projects = ["alpha", "beta", "gamma"]) {
  const db = new Database(join(target.data, "bb.db"));
  try {
    db.exec(`
      CREATE TABLE project_sources (id TEXT PRIMARY KEY, project_id TEXT, host_id TEXT, path TEXT, is_default INTEGER);
      CREATE TABLE environments (id TEXT PRIMARY KEY, project_id TEXT, path TEXT, host_id TEXT, claim_path TEXT);
      CREATE TABLE project_execution_defaults (project_id TEXT NOT NULL UNIQUE, preset TEXT);
      CREATE TABLE thread_sections (id TEXT PRIMARY KEY);
      CREATE TABLE threads (id TEXT PRIMARY KEY, project_id TEXT, section_id TEXT, status TEXT, provider_id TEXT, parent_thread_id TEXT REFERENCES threads(id));
      CREATE TABLE events (id TEXT PRIMARY KEY, thread_id TEXT REFERENCES threads(id), provider_thread_id TEXT, data TEXT);
      CREATE TABLE thread_plugin_metadata (thread_id TEXT PRIMARY KEY);
      CREATE TABLE thread_search_segments (id TEXT PRIMARY KEY, thread_id TEXT);
      CREATE TABLE thread_tabs (thread_id TEXT PRIMARY KEY);
      CREATE TABLE prompt_history_entries (id TEXT PRIMARY KEY, project_id TEXT, thread_id TEXT);
      CREATE TABLE project_attachments (id TEXT PRIMARY KEY, project_id TEXT);
      CREATE TABLE project_attachment_threads (attachment_id TEXT, thread_id TEXT, PRIMARY KEY(attachment_id, thread_id));
      CREATE TABLE retained_event_outputs (event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE, value TEXT);
    `);
    for (const [index, id] of projects.entries()) {
      const dir = join(target.home, "workspaces", id);
      await mkdir(dir, { recursive: true });
      db.prepare("INSERT INTO projects VALUES (?, ?)").run(id, id.toUpperCase());
      db.prepare("INSERT INTO project_sources VALUES (?, ?, NULL, ?, 1)").run(id, id, dir);
      db.prepare("INSERT INTO environments VALUES (?, ?, ?, NULL, NULL)").run(id, id, dir);
      db.prepare("INSERT INTO project_execution_defaults VALUES (?, ?)").run(id, marker);
      db.prepare("INSERT INTO thread_sections VALUES (?)").run(id);
      db.prepare("INSERT INTO project_attachments VALUES (?, ?)").run(id, id);
      db.prepare("INSERT INTO plugin_kv VALUES ('projects-as-codex', ?, ?, 0)").run("project-appearance:" + id,
        JSON.stringify({ icon: null, color: marker === "incoming" ? "#111111" : "#222222" }));
      const session = `00000000-0000-0000-0000-00000000000${index}`;
      for (const suffix of ["one", "two"]) {
        const thread = id + "-" + suffix;
        db.prepare("INSERT INTO threads VALUES (?, ?, ?, 'idle', 'codex', NULL)").run(thread, id, id);
        db.prepare("INSERT INTO events VALUES (?, ?, ?, ?)").run(thread, thread, session, marker);
        db.prepare("INSERT INTO thread_plugin_metadata VALUES (?)").run(thread);
        db.prepare("INSERT INTO thread_search_segments VALUES (?, ?)").run(thread, thread);
        db.prepare("INSERT INTO thread_tabs VALUES (?)").run(thread);
        db.prepare("INSERT INTO prompt_history_entries VALUES (?, ?, ?)").run(thread, id, thread);
        db.prepare("INSERT INTO project_attachment_threads VALUES (?, ?)").run(id, thread);
        db.prepare("INSERT INTO retained_event_outputs VALUES (?, ?)").run(thread, marker);
        await mkdir(join(target.data, "thread-storage", thread), { recursive: true });
        await writeFile(join(target.data, "thread-storage", thread, "result.txt"), marker);
      }
      await mkdir(join(target.data, "attachments", id), { recursive: true });
      await writeFile(join(target.data, "attachments", id, "note.txt"), marker);
      const sessions = join(target.codex, "sessions", "2026", "12", "09");
      await mkdir(sessions, { recursive: true });
      await writeFile(join(sessions, `rollout-${session}.jsonl`), marker);
    }
    db.prepare("UPDATE threads SET parent_thread_id='gamma-one' WHERE id='alpha-two'").run();
  } finally { db.close(); }
}

test("transfers selected projects with every chat, message, attachment and provider session", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-transfer-projects-"));
  try {
    const source = await profile(join(root, "source"));
    const target = await profile(join(root, "target"));
    await seedProjects(source, "incoming");
    await seedProjects(target, "original");
    // BB can encounter links in a project's attachments. Their target must stay outside the backup.
    await symlink(join(source.data, "attachments", "gamma"), join(source.data, "attachments", "alpha", "linked"), "junction");
    const select = (...projects: string[]) => ({ projects, mcp: [], skills: [] });
    const options = await listTransferItems(source, ["projects"]);
    assert.deepEqual(options.projects.map((p) => p.id), ["alpha", "beta", "gamma"]);
    await assert.rejects(exportProfile(source, root, ["projects"], undefined, select()), /Choose at least one/);
    const backup = await exportProfile(source, root, ["projects"], undefined, select("alpha", "beta"));
    assert.deepEqual(backup.warnings, []);
    const legacy = join(root, "old.zip");
    await readZip(backup.path, async (archive) => {
      const names = [...archive.filenames];
      const content = await archive.json("projects/data.json") as { tables: Record<string, { id: string }[]> };
      assert.deepEqual(content.tables.threads.map((r) => r.id).sort(), ["alpha-one", "alpha-two", "beta-one", "beta-two"]);
      assert.equal(content.tables.events.length, 4);
      assert(!JSON.stringify(content).includes("gamma"));
      assert(!JSON.stringify(archive.manifest).includes("gamma"));
      assert(!names.some((name) => name.includes("gamma") || name.includes("linked")));
      assert.equal(names.filter((n) => n.startsWith("projects/native/")).length, 2);
      const folder = join(root, "legacy");
      await archive.extract(folder, ["projects"], (path) => path !== "projects/project-list.json");
      const { plugins: _plugins, ...metadata } = { ...archive.manifest, plugins: [] };
      await writeZip(folder, legacy, { ...metadata, version: 1 });
    });
    for (const filename of [backup.path, legacy]) {
      const inspection = await inspectProfile(target, filename);
      assert.deepEqual(inspection.items.projects.map((p) => p.id), ["alpha", "beta"]);
      for (const p of inspection.items.projects) assert.equal(p.mappings?.length, 1);
      await assert.rejects(importProfile(target, filename, inspection.fingerprint, ["projects"], {}, undefined, select()), /Choose at least one/);
      await importProfile(target, filename, inspection.fingerprint, ["projects"], {}, undefined, select("alpha"));
      const db = new Database(join(target.data, "bb.db"));
      try {
        for (const [index, id] of ["alpha", "beta", "gamma"].entries()) {
          const expected = id === "alpha" ? "incoming" : "original";
          assert.equal(db.prepare("SELECT preset FROM project_execution_defaults WHERE project_id=?").pluck().get(id), expected);
          for (const suffix of ["one", "two"]) {
            const thread = id + "-" + suffix;
            assert.equal(db.prepare("SELECT data FROM events WHERE thread_id=?").pluck().get(thread), expected);
            assert.equal(db.prepare("SELECT value FROM retained_event_outputs WHERE event_id=?").pluck().get(thread), expected);
            assert.equal(await readFile(join(target.data, "thread-storage", thread, "result.txt"), "utf8"), expected);
          }
          assert.equal(await readFile(join(target.data, "attachments", id, "note.txt"), "utf8"), expected);
          assert.equal(await readFile(join(target.codex, "sessions", "2026", "12", "09",
            `rollout-00000000-0000-0000-0000-00000000000${index}.jsonl`), "utf8"), expected);
          const appearance = db.prepare("SELECT value FROM plugin_kv WHERE key=?").pluck().get("project-appearance:" + id) as string;
          assert.equal(JSON.parse(appearance).color, id === "alpha" ? "#111111" : "#222222");
        }
        assert.deepEqual(db.pragma("foreign_key_check"), []);
      } finally { db.close(); }
    }
    const plugin = { files: [], settings: ["projects-as-codex"] };
    const mixed = await exportProfile(source, root, ["projects", "pluginSettings"], plugin, select("alpha", "beta"));
    const mixedReview = await inspectProfile(target, mixed.path);
    await importProfile(target, mixed.path, mixedReview.fingerprint, ["projects", "pluginSettings"], {}, plugin, select("alpha"));
    const moved = new Database(join(target.data, "bb.db"));
    try {
      const stored = moved.prepare("SELECT value FROM plugin_kv WHERE key='project-appearance:beta'").pluck().get() as string;
      assert.equal(JSON.parse(stored).color, "#222222");
      moved.prepare("UPDATE threads SET project_id='gamma' WHERE id='alpha-one'").run();
      moved.prepare("UPDATE events SET data='moved locally' WHERE thread_id='alpha-one'").run();
      const inspection = await inspectProfile(target, backup.path);
      await assert.rejects(importProfile(target, backup.path, inspection.fingerprint, ["projects"], {}, undefined, select("alpha")),
        /belongs to an unselected project/);
      assert.equal(moved.prepare("SELECT data FROM events WHERE thread_id='alpha-one'").pluck().get(), "moved locally");
    } finally { moved.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("splits large chat histories and restores selected projects from all their parts", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-transfer-history-parts-"));
  try {
    const source = await profile(join(root, "source"));
    const target = await profile(join(root, "target"));
    const ids = ["alpha", standaloneProjectId];
    await seedProjects(source, "incoming", [...ids, "gamma"]);
    await seedProjects(target, "original", [...ids, "gamma"]);

    // Crossing the conservative string budget needs much less data than
    // provoking a runtime string-allocation failure in the test process.
    const text = 'Message "content" with a newline\n and emoji: 📎\n'.repeat(50_000);
    const from = new Database(join(source.data, "bb.db"));
    try {
      const addEvent = from.prepare("INSERT INTO events (id, thread_id, data) VALUES (?, ?, ?)");
      const addOutput = from.prepare("INSERT INTO retained_event_outputs VALUES (?, ?)");
      from.transaction(() => {
        for (let index = 0; index < 26; index++) {
          const id = `extra-${index}`;
          const project = ids[index % ids.length];
          addEvent.run(id, `${project}-one`, text + index);
          addOutput.run(id, text + index);
        }
      })();
    } finally { from.close(); }

    const { path } = await exportProfile(source, root, ["projects"], undefined, { projects: ids, skills: [], mcp: [] });
    await readZip(path, async (archive) => {
      assert.equal(archive.manifest.version, 4);
      const paths = [...archive.filenames];
      for (const table of ["events", "retained_event_outputs"]) {
        assert(paths.filter((name) => name.startsWith(`projects/tables/${table}/`)).length > 1);
      }
    });
    const inspection = await inspectProfile(target, path);
    assert.deepEqual(inspection.items.projects.map(({ id }) => id).sort(), ids);
    await importProfile(target, path, inspection.fingerprint, ["projects"], {}, undefined, { projects: [standaloneProjectId], skills: [], mcp: [] });

    const to = new Database(join(target.data, "bb.db"));
    try {
      const select = (table: string, field: string) => to.prepare(`SELECT ${field} FROM ${table} WHERE ${table === "events" ? "id" : "event_id"} = ?`).pluck();
      for (const [table, field] of [["events", "data"], ["retained_event_outputs", "value"]]) {
        const row = select(table, field);
        assert.equal(row.get("alpha-one"), "original");
        assert.equal(row.get(`${standaloneProjectId}-one`), "incoming");
        for (let index = 0; index < 26; index++) {
          assert.equal(row.get(`extra-${index}`), index % 2 ? text + index : undefined);
        }
      }
      assert.deepEqual(to.pragma("foreign_key_check"), []);
    } finally { to.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("exports standalone Chats independently and restores project icons without plugin settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "bb-transfer-standalone-"));
  try {
    const source = await profile(join(root, "source"));
    const target = await profile(join(root, "target"));
    const projects = ["alpha", "beta", "gamma", standaloneProjectId];
    await seedProjects(source, "incoming", projects);
    await seedProjects(target, "original", projects);

    const image = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>').toString("base64");
    const icons = [{ icon: { kind: "catalog", name: "FolderHeart" }, color: "#119955" },
      { icon: { kind: "image", url: "data:image/svg+xml;base64," + image }, color: null }];
    const from = new Database(join(source.data, "bb.db"));
    try {
      for (const [i, id] of ["alpha", "beta"].entries()) {
        from.prepare("UPDATE plugin_kv SET value=? WHERE key=?").run(JSON.stringify(icons[i]), "project-appearance:" + id);
      }
    } finally { from.close(); }

    for (const scenario of [
      { projectsOn: true, chats: false, expected: ["alpha", "beta"] },
      { projectsOn: false, chats: true, expected: [standaloneProjectId] },
      { projectsOn: true, chats: true, expected: ["alpha", "beta", standaloneProjectId] },
    ]) {
      const history = exportHistorySelection(scenario.projectsOn ? ["projects"] : [], ["alpha", "beta"], scenario.chats);
      const backup = await exportProfile(source, root, history.selection, undefined, { projects: history.projects, skills: [], mcp: [] });
      await readZip(backup.path, async (archive) => {
        const { tables } = await archive.json("projects/data.json") as { tables: { projects: { id: string }[]; threads: { project_id: string }[]; events: { thread_id: string }[] } };
        assert.deepEqual(tables.projects.map((p) => p.id).sort(), scenario.expected);
        assert.deepEqual(tables.threads.map((t) => t.project_id).sort(), scenario.expected.flatMap((id) => [id, id]));
        assert.deepEqual(tables.events.map((event) => event.thread_id).sort(), scenario.expected.flatMap((id) => [id + "-one", id + "-two"]));
        const appearances = await archive.json("projects/appearances.json") as { projectId: string; appearance: unknown }[];
        assert.deepEqual(appearances.map((entry) => entry.projectId).sort(), scenario.expected);
        if (scenario.projectsOn) assert.deepEqual(appearances.filter((entry) => entry.projectId !== standaloneProjectId).map((entry) => entry.appearance), icons);
      });
      const inspection = await inspectProfile(target, backup.path);
      assert.equal(inspection.items.projects.find((p) => p.id === standaloneProjectId)?.name, scenario.chats ? "Standalone chats" : undefined);
      if (scenario.projectsOn && scenario.chats) {
        await importProfile(target, backup.path, inspection.fingerprint, ["projects"], {}, undefined, { skills: [], mcp: [], projects: history.projects });
        const db = new Database(join(target.data, "bb.db"));
        try {
          const icon = db.prepare("SELECT value FROM plugin_kv WHERE key=?").pluck();
          assert.deepEqual(["alpha", "beta"].map((id) => JSON.parse(icon.get("project-appearance:" + id) as string)), icons);
          assert.deepEqual(JSON.parse(icon.get("project-appearance:gamma") as string), { icon: null, color: "#222222" });
          assert.deepEqual(db.prepare("SELECT data FROM events WHERE thread_id IN (?, ?)").pluck()
            .all(standaloneProjectId + "-one", standaloneProjectId + "-two"), ["incoming", "incoming"]);
        } finally { db.close(); }
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
