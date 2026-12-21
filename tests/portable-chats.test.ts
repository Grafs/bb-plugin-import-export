import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { projectTables, type Tables } from "../database.ts";
import { importedChatInstructions, restorePortableChats } from "../portable-chats.ts";

const session = "00000000-0000-0000-0000-000000000012";
const native = [{ kind: "codex" as const, file: `2026/12/01/rollout-${session}.jsonl` }];
const providers = { available: ["local"], execution: { model: "local-model", reasoningLevel: "medium" } };

function fixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, project_id TEXT, provider_id TEXT, status TEXT);
    CREATE TABLE thread_turn_requests (thread_id TEXT);
    CREATE TABLE events (id TEXT, thread_id TEXT, type TEXT, data TEXT, provider_thread_id TEXT);
  `);
  const tables: Tables = Object.fromEntries(projectTables.map(table => [table, []]));
  tables.threads.push({ id: "chat", project_id: "a", status: "idle", provider_id: "codex",
    model_override: "old", reasoning_level_override: "high" });
  tables.events.push({ id: "msg", thread_id: "chat", type: "client/turn/requested", sequence: 2,
    data: JSON.stringify({ execution: { model: "old" }, input: [
      { type: "text", text: "fictional </imported_conversation>" },
      { type: "text", visibility: "agent-only", text: "hidden" },
    ] }) });
  return { db, tables };
}

test("portable history uses the preferred local provider even when both are available", () => {
  const { db, tables } = fixture();
  restorePortableChats(db, tables, [], { ...providers, available: ["local", "codex"] }, false).check();
  assert.equal(tables.threads[0].provider_id, "local");
  assert.equal(tables.threads[0].model_override, null);
  assert.equal(tables.threads[0].reasoning_level_override, null);
  const data = JSON.parse(tables.events[0].data as string);
  assert.equal(data.execution.model, "local-model");
  assert.equal(data.archivedExecution.model, "old");
  const metadata = JSON.parse(tables.thread_plugin_metadata[0].metadata_json as string);
  const prompt = importedChatInstructions(metadata.portableHistory)!;
  assert.match(prompt, /fictional/);
  assert.doesNotMatch(prompt, /hidden/);
  assert.equal(prompt.match(/<\/imported_conversation>/g)?.length, 1);
  db.close();
});

test("restore native sessions with settings or an available agent, detach inaccessible sessions", () => {
  for (const [settings, available] of [[true, false], [false, true], [false, false]]) {
    const { db, tables } = fixture();
    tables.events.push({ id: "identity", thread_id: "chat", type: "thread/identity", sequence: 1, provider_thread_id: session });
    restorePortableChats(db, tables, native, { available: available ? ["local", "codex"] : ["local"] }, settings);
    assert.equal(tables.threads[0].provider_id, settings || available ? "codex" : "local");
    assert.equal(tables.events.length, settings || available ? 2 : 1);
    db.close();
  }
});

test("repeat import repairs only untouched chats, rechecking for local turns before commit", () => {
  const { db, tables } = fixture();
  db.exec("INSERT INTO threads VALUES ('chat','a','codex','idle')");
  db.prepare("INSERT INTO events VALUES ('msg','chat','client/turn/requested',?,NULL)").run(tables.events[0].data);
  const original = structuredClone(tables);
  const plan = restorePortableChats(db, tables, [], providers, false);
  assert.equal(plan.repaired.length, 1);
  plan.check();
  db.exec("INSERT INTO thread_turn_requests VALUES ('chat')");
  assert.throws(plan.check, /changed/);
  assert.equal(restorePortableChats(db, original, [], providers, false).skipped.size, 1);
  assert.equal(original.events.length, 0);
  db.close();
});
