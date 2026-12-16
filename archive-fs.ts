import * as fs from "node:fs";

// Electron presents .asar files as virtual directories with unstable file IDs.
// Back up and restore the physical files without changing process-wide settings.
export const archiveFs = (process.getBuiltinModule("original-fs") as typeof fs | undefined) ?? fs;
