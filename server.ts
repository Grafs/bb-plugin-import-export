import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { exportPreferencesSchema, fingerprintSchema, importPreferencesSchema, inspectionSchema, itemOptionsSchema, itemSelectionSchema, jobSchema, pathSchema, pluginOptionsSchema, pluginSelectionSchema, runningJobSchema, slugSchema, transferCategories, transferSelectionSchema, type Job, type ReportProgress, type TransferMode } from "./model.ts";
import { browse, pickWindowsExportFolder } from "./picker.ts";
import { importedChatInstructions } from "./portable-chats.ts";
import { exportFolder, exportProfile, importProfile, inspectProfile, listPlugins, listTransferItems, profileFor } from "./transfer.ts";

const target = z.enum(["folder", "archive"]);
export const rpcContract = defineRpcContract({
  defaults: { input: z.null(), output: z.object({
    folder: z.string(), defaultFolder: z.string(), plugins: pluginOptionsSchema, items: itemOptionsSchema,
    exportPreferences: exportPreferencesSchema.nullable(), importPreferences: importPreferencesSchema.nullable(),
  }) },
  rememberFolder: { input: z.object({ path: z.string().trim().max(4096) }), output: z.object({ path: z.string() }) },
  rememberExport: { input: exportPreferencesSchema, output: z.null() },
  rememberImport: { input: importPreferencesSchema.nullable(), output: z.null() },
  browse: { input: z.object({ path: pathSchema, kind: target }), output: z.object({ path: z.string(), parent: z.string(), items: z.array(z.object({ path: z.string(), label: z.string(), directory: z.boolean() })) }) },
  pickExportFolder: { input: z.object({ path: pathSchema }), output: z.object({ path: z.string().nullable() }) },
  inspect: { input: z.object({ path: pathSchema }), output: inspectionSchema },
  exportStart: { input: z.object({ path: pathSchema, selection: transferSelectionSchema, plugins: pluginSelectionSchema.optional(), items: itemSelectionSchema.optional() }), output: runningJobSchema },
  importStart: { input: z.object({ path: pathSchema, fingerprint: fingerprintSchema, selection: transferSelectionSchema, paths: z.record(slugSchema, pathSchema), plugins: pluginSelectionSchema.optional(), items: itemSelectionSchema.optional() }), output: runningJobSchema },
  job: { input: z.null(), output: jobSchema.nullable() },
});

const message = (error: unknown, fallback: string) => {
  if (error instanceof z.ZodError) return "The backup format or its contents are invalid.";
  if (error instanceof Error && error.message) return error.message.slice(0, 600);
  return fallback;
};

export default async function plugin(bb: BbPluginApi) {
  const profile = await profileFor(bb.server.experimental_dataDir);
  bb.agents.configure(({ pluginMetadata }) => ({
    tools: [], skills: [], instructions: importedChatInstructions(pluginMetadata.portableHistory),
  }));

  async function localProviders() {
    const [config, providers] = await Promise.all([bb.sdk.system.config(), bb.sdk.providers.list()]);
    const preferred = config.generalSettings.defaultProviderId;
    const available = providers.filter(p => p.available).map(p => p.id);
    if (preferred && available.includes(preferred)) available.unshift(...available.splice(available.indexOf(preferred), 1));
    if (!available.length) return { available };
    const catalog = await bb.sdk.providers.models({ providerId: available[0], preferCached: true });
    const model = catalog.models.find(entry => entry.isDefault) ?? catalog.models[0];
    return { available, execution: model && { model: model.model, reasoningLevel: model.defaultReasoningEffort } };
  }
  const homeFolder = join(profile.home, ".bb");
  const defaultFolder = await stat(homeFolder).then((value) => value.isDirectory() ? homeFolder : profile.data, () => profile.data);
  let job: Job | null = null;
  let runningPicker = false;
  function start(mode: TransferMode, work: (report: ReportProgress) => Promise<Job>) {
    if (job?.state === "running") throw new Error("A transfer is already running.");
    const running = { state: "running" as const, mode };
    job = running;
    void work(progress => { job = { ...running, progress }; }).then((result) => { job = result; }, (error: unknown) => {
      job = { state: "error", mode, message: message(error, "The transfer failed.") };
    });
    return running;
  }

  bb.rpc.register(rpcContract, {
    defaults: async () => {
      const [folder, exportPreferences, importPreferences, plugins, items] = await Promise.all([
        bb.storage.kv.get<string>("exportFolder"),
        bb.storage.kv.get("exportPreferences"),
        bb.storage.kv.get("importPreferences"),
        listPlugins(profile),
        listTransferItems(profile, transferCategories),
      ]);
      return {
        folder: folder ?? defaultFolder, defaultFolder, plugins, items,
        exportPreferences: exportPreferencesSchema.safeParse(exportPreferences).data ?? null,
        importPreferences: importPreferencesSchema.safeParse(importPreferences).data ?? null,
      };
    },
    rememberFolder: async ({ path }) => {
      const folder = path ? await exportFolder(path) : defaultFolder;
      if (path) await bb.storage.kv.set("exportFolder", folder);
      else await bb.storage.kv.delete("exportFolder");
      return { path: folder };
    },
    rememberExport: async (preferences) => {
      await bb.storage.kv.set("exportPreferences", preferences);
      return null;
    },
    rememberImport: async (preferences) => {
      if (preferences) await bb.storage.kv.set("importPreferences", preferences);
      else await bb.storage.kv.delete("importPreferences");
      return null;
    },
    browse: ({ path, kind }) => browse(path, kind),
    pickExportFolder: async ({ path }, context) => {
      if (runningPicker) throw new Error("The export folder dialog is already open.");
      runningPicker = true;
      try { return { path: await pickWindowsExportFolder(path, defaultFolder, context.experimental_signal) }; }
      finally { runningPicker = false; }
    },
    inspect: async ({ path }) => {
      try { return await inspectProfile(profile, path, transferCategories); }
      catch (error) { throw new Error(message(error, "The archive could not be read.")); }
    },
    exportStart: ({ path, selection, plugins, items }) => start("export", async report => {
      const folder = await exportFolder(path);
      await bb.storage.kv.set("exportFolder", folder);
      return { state: "exported", ...await exportProfile(profile, folder, selection, plugins, items, report) };
    }),
    importStart: ({ path, fingerprint, selection, paths, plugins, items }) => start("import", async report => {
      const providers = selection.includes("projects") ? await localProviders() : undefined;
      return { state: "imported", ...await importProfile(profile, path, fingerprint, selection, paths, plugins, items, report, providers) };
    }),
    job: () => job,
  });
}
