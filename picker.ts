import { execFile } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, parse } from "node:path";
import { promisify } from "node:util";
import { absolute } from "./transfer.ts";

const run = promisify(execFile);
const windowsFolderDialog = String.raw`
$ErrorActionPreference = 'Stop'
if (![Environment]::UserInteractive) { throw 'An interactive Windows session is required.' }
Add-Type -AssemblyName System.Windows.Forms
$dialog = [Windows.Forms.FolderBrowserDialog]::new()
$owner = [Windows.Forms.Form]::new()
try {
  $dialog.Description = 'Choose an export folder'
  $dialog.ShowNewFolderButton = $true
  $initial = $env:BB_IMPORT_EXPORT_INITIAL_FOLDER
  if ($dialog.PSObject.Properties['InitialDirectory']) {
    $dialog.InitialDirectory = $initial
    $dialog.UseDescriptionForTitle = $true
  } else {
    $dialog.SelectedPath = $initial
  }
  $owner.ShowInTaskbar = $false
  $owner.Opacity = 0
  $owner.TopMost = $true
  $owner.Show()
  $owner.Activate()
  if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
    [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath)))
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}`;

export async function pickWindowsExportFolder(path: string, fallback: string, signal: AbortSignal) {
  if (process.platform !== "win32") throw new Error("The system folder picker is only available on Windows.");
  const initial = isAbsolute(path)
    ? await stat(path).then((info) => info.isDirectory() ? absolute(path) : fallback, () => fallback)
    : fallback;
  const modernShell = join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
  const inboxShell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = Buffer.from(windowsFolderDialog, "utf16le").toString("base64");
  const open = (shell: string) => run(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", command], {
    env: { ...process.env, BB_IMPORT_EXPORT_INITIAL_FOLDER: initial }, windowsHide: true, signal, maxBuffer: 32 * 1024,
  });
  const { stdout } = await open(modernShell).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return open(inboxShell);
  });
  const selected = stdout.trim();
  return selected ? absolute(Buffer.from(selected, "base64").toString("utf8")) : null;
}

export async function browse(path: string, kind: "folder" | "archive") {
  const current = await realpath(absolute(path));
  const items = await readdir(current, { withFileTypes: true });
  const rows = items.filter((item) => item.isDirectory() || (kind === "archive" && item.isFile() && item.name.toLowerCase().endsWith(".zip")))
    .map((item) => ({ label: item.name, path: join(current, item.name), directory: item.isDirectory() }))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.label.localeCompare(b.label));
  if (current === parse(current).root && process.platform === "win32") {
    const drives = await Promise.all(Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", async (letter) => {
      const root = `${letter}:\\`;
      return root !== current && await stat(root).then((s) => s.isDirectory(), () => false) ? { label: root, path: root, directory: true } : null;
    }));
    rows.unshift(...drives.filter((drive) => drive !== null));
  }
  return { path: current, parent: dirname(current), items: rows.slice(0, 2000) };
}
