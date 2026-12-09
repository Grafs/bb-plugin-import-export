import type { Row, Tables } from "./database.ts";
import { slugSchema } from "./model.ts";
import { portableMappings } from "./paths.ts";

type Key = Row[string];

// Resolve indirect ownership before copying rows or decoding any destination paths.
export function projectScope(ids: string[], threads: Row[], environments: Row[], attachments: Row[]) {
  const projects = new Set<Key>(ids);
  const owned = (rows: Row[]) => new Map(rows.filter((row) => projects.has(row.project_id)).map((row) => [row.id, row.project_id]));
  const threadOwners = owned(threads);
  const envOwners = owned(environments);
  const attachmentOwners = owned(attachments);
  const sections = new Set(threads.filter((row) => threadOwners.has(row.id)).map((row) => row.section_id));
  const eventOwners = new Map<Key, Key>();
  function owner(table: string, row: Row) {
    switch (table) {
      case "projects": return row.id;
      case "thread_sections": return undefined;
      case "events":
      case "thread_plugin_metadata":
      case "thread_search_segments":
      case "thread_tabs": return threadOwners.get(row.thread_id);
      case "project_attachment_threads": return attachmentOwners.has(row.attachment_id) ? threadOwners.get(row.thread_id) : undefined;
      case "retained_event_outputs": return eventOwners.get(row.event_id);
      case "prompt_history_entries": return threadOwners.has(row.thread_id) ? row.project_id : undefined;
      default: return row.project_id;
    }
  }
  function select(table: string, row: Row) {
    const project = owner(table, row);
    if (table === "thread_sections") return sections.has(row.id);
    if (project == null || !projects.has(project)) return false;
    if (table === "events") eventOwners.set(row.id, project);
    return true;
  }
  function detachExternalReferences(table: string, row: Row) {
    const result = { ...row };
    if (table === "threads" || table === "events") {
      if (row.environment_id != null && !envOwners.has(row.environment_id)) result.environment_id = null;
    }
    const references = table === "threads" ? ["parent_thread_id", "source_thread_id", "lifecycle_owner_thread_id"]
      : table === "environments" ? ["owner_thread_id"] : [];
    for (const field of references) if (row[field] != null && !threadOwners.has(row[field])) result[field] = null;
    return result;
  }
  return { select, owner, detachExternalReferences };
}

export function selectProjectTables(tables: Tables, ids: string[]) {
  const scope = projectScope(ids, tables.threads, tables.environments, tables.project_attachments);
  // Retained outputs reference events; archive object property order is arbitrary.
  const select = (table: string) => tables[table].filter((row) => scope.select(table, row))
    .map((row) => scope.detachExternalReferences(table, row));
  const result: Tables = { events: select("events") };
  for (const table of Object.keys(tables)) if (table !== "events") result[table] = select(table);
  return result;
}

export function projectOptions(rows: Row[]) {
  return rows.map((row) => {
    const id = slugSchema.parse(row.id);
    return { id, name: String(row.name || id) };
  });
}

export function archivedProjectOptions(tables: Tables) {
  const options = projectOptions(tables.projects);
  const mappings = new Map(options.map(({ id }) => [id, new Set<string>()]));
  const scope = projectScope(options.map(({ id }) => id), tables.threads, tables.environments, tables.project_attachments);
  for (const row of tables.events) scope.select("events", row);
  for (const table of ["project_sources", "environments", "project_attachments", "retained_event_outputs", "thread_plugin_metadata", "thread_tabs"]) {
    for (const row of tables[table]) {
      const ids = mappings.get(String(scope.owner(table, row)));
      if (ids) for (const id of portableMappings(row)) ids.add(id);
    }
  }
  return options.map((option) => ({ ...option, mappings: [...mappings.get(option.id)!] }));
}
