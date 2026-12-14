import { z } from "zod";

export const releasePluginId = "import-export-release";

// BB stores the sidebar's standalone Chats under its built-in personal project.
export const standaloneProjectId = "proj_personal";
export const standaloneChatsLabel = "Standalone chats";

export const labels = {
  settings: "BB settings",
  plugins: "Installed plugin files",
  pluginSettings: "Plugin settings and data",
  skills: "BB skills",
  mcp: "MCP connections",
  projects: "Projects, threads, and chats",
} as const;

export const categories = Object.keys(labels) as (keyof typeof labels)[];
export const categorySchema = z.enum(categories);
export type Category = z.infer<typeof categorySchema>;
// Re-enable MCP transfer once it uses BB's own connection store.
export const transferCategories: Category[] = categories.filter((category) => category !== "mcp");
export const unavailableTransferMessage = "Some sections are unavailable in this version.";
export const selectionSchema = z.array(categorySchema).min(1).max(categories.length)
  .refine((keys) => new Set(keys).size === keys.length, "Choose each category only once.");
export const transferSelectionSchema = selectionSchema.refine(
  (keys) => keys.every((key) => transferCategories.includes(key)), unavailableTransferMessage,
);
export const pathSchema = z.string().trim().min(1).max(4096);
export const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,159}$/i);
export const pluginCategories = { files: "plugins", settings: "pluginSettings" } as const;
export type PluginPart = keyof typeof pluginCategories;
export const pluginSelectionSchema = z.object({
  files: z.array(slugSchema),
  settings: z.array(slugSchema),
}).strict();
export type PluginSelection = z.infer<typeof pluginSelectionSchema>;
export const itemCategories = ["skills", "mcp", "projects"] as const;
export type ItemCategory = typeof itemCategories[number];
const itemId = z.string().min(1);
export const itemSelectionSchema = z.object({
  skills: z.array(itemId),
  mcp: z.array(itemId),
  projects: z.array(slugSchema).optional(),
}).strict();
export type ItemSelection = z.infer<typeof itemSelectionSchema>;
const itemOptionSchema = z.object({
  id: itemId, name: z.string().min(1), source: z.string().optional(), mappings: z.array(slugSchema).optional(),
});
export const itemOptionsSchema = z.object({
  skills: z.array(itemOptionSchema),
  mcp: z.array(itemOptionSchema),
  projects: z.array(itemOptionSchema),
});
export type ItemOptions = z.infer<typeof itemOptionsSchema>;
export const isItemCategory = (category: Category): category is ItemCategory => category === "skills" || category === "mcp" || category === "projects";
const savedCategoriesSchema = z.array(categorySchema).max(categories.length);
export function exportHistorySelection(selection: Category[], projectIds: string[], standaloneChats: boolean) {
  const projects = selection.includes("projects") ? projectIds.filter((id) => id !== standaloneProjectId) : [];
  if (standaloneChats) projects.push(standaloneProjectId);
  return {
    selection: standaloneChats && !selection.includes("projects") ? [...selection, "projects" as const] : selection,
    projects,
  };
}

export const exportPreferencesSchema = z.object({
  standaloneChats: z.boolean().optional(),
  selection: savedCategoriesSchema,
  excludedPlugins: pluginSelectionSchema,
  excludedItems: itemSelectionSchema.optional(),
});
export const importPreferencesSchema = z.object({
  path: pathSchema,
  fingerprint: fingerprintSchema,
  selection: savedCategoriesSchema,
  plugins: pluginSelectionSchema,
  items: itemSelectionSchema.optional(),
  paths: z.record(slugSchema, z.string().max(4096)),
});
export type ImportPreferences = z.infer<typeof importPreferencesSchema>;
const archivedPluginSchema = z.object({
  id: slugSchema,
  name: z.string().min(1),
  files: z.boolean(),
  settings: z.boolean(),
}).strict();
export const pluginOriginSchema = z.enum(["bundled", "custom"]);
export type PluginOrigin = z.infer<typeof pluginOriginSchema>;
const pluginOptionSchema = archivedPluginSchema.extend({ origin: pluginOriginSchema.optional() });
export const pluginOptionsSchema = z.array(pluginOptionSchema);
export type PluginOption = z.infer<typeof pluginOptionSchema>;
export const pathMappingSchema = z.object({
  id: slugSchema,
  label: z.string().min(1).max(500),
  category: categorySchema,
  tail: z.array(z.string().min(1)).min(1).max(128),
  preferHome: z.boolean(),
}).strict();

const manifestFields = {
  format: z.literal("bb-import-export"),
  createdAt: z.string().datetime(),
  platform: z.string().min(1),
  arch: z.string().min(1),
  schema: z.string().regex(/^[a-f0-9]{64}$/),
  categories: selectionSchema,
  mappings: z.array(pathMappingSchema).max(4000),
  warnings: z.array(z.string()).max(1000),
};
export const manifestSchema = z.discriminatedUnion("version", [
  z.object({ ...manifestFields, version: z.literal(1) }).strict(),
  z.object({ ...manifestFields, version: z.literal(2), plugins: z.array(archivedPluginSchema) }).strict(),
  z.object({ ...manifestFields, version: z.literal(3), plugins: z.array(archivedPluginSchema) }).strict(),
  z.object({ ...manifestFields, version: z.literal(4), plugins: z.array(archivedPluginSchema), itemSelection: z.boolean() }).strict(),
]);

export type Manifest = z.infer<typeof manifestSchema>;
export type PathMapping = z.infer<typeof pathMappingSchema>;

export const inspectionSchema = z.object({
  fingerprint: z.string(),
  categories: selectionSchema,
  createdAt: z.string(),
  plugins: pluginOptionsSchema,
  items: itemOptionsSchema,
  paths: z.array(z.object({ id: slugSchema, label: z.string(), category: categorySchema, path: z.string() })),
  warnings: z.array(z.string()),
});
export type Inspection = z.infer<typeof inspectionSchema>;

const transferModeSchema = z.enum(["export", "import"]);
export type TransferMode = z.infer<typeof transferModeSchema>;
const progressSchema = z.object({
  phase: z.enum(["Preparing", "Writing archive", "Checking archive", "Restoring files", "Preparing replacements", "Checking database", "Applying changes", "Publishing", "Cleaning up"]),
  files: z.number(), bytes: z.number(), totalFiles: z.number().optional(), totalBytes: z.number().optional(),
});
export type TransferProgress = z.infer<typeof progressSchema>;
export type ReportProgress = (progress: TransferProgress) => void;
export const runningJobSchema = z.object({ state: z.literal("running"), mode: transferModeSchema, progress: progressSchema.optional() });
export const jobSchema = z.discriminatedUnion("state", [
  runningJobSchema,
  z.object({ state: z.literal("error"), mode: transferModeSchema, message: z.string() }),
  z.object({ state: z.literal("exported"), path: z.string(), warnings: z.array(z.string()) }),
  z.object({ state: z.literal("imported"), restartRequired: z.boolean(), warnings: z.array(z.string()) }),
]);
export type Job = z.infer<typeof jobSchema>;
