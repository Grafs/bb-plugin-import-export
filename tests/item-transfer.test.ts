import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { parse, stringify } from "smol-toml";
import { readZip } from "../archive.ts";
import { inspectionSchema, type ItemSelection } from "../model.ts";
import type { Profile } from "../paths.ts";
import plugin from "../server.ts";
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
      CREATE TABLE plugins (id TEXT PRIMARY KEY, root_dir TEXT, source_kind TEXT, removed_at TEXT);
      CREATE TABLE plugin_settings (plugin_id TEXT, key TEXT, value TEXT);
      CREATE TABLE plugin_kv (plugin_id TEXT, key TEXT, value TEXT);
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
