# Import/Export for BB

## About BB

BB brings coding agents such as Claude Code and Codex into one extensible workspace. You can run agents in separate threads, organize work by project, and step in while they work.

[Official BB website](https://getbb.app/) · [Guide to working with agents](https://getbb.app/guides/orchestrate-coding-agents)

## What Import/Export does

Import/Export creates a ZIP backup of selected BB data. Keep a copy before moving to another computer, or open a backup and restore just the parts you need.

- **BB settings** · Back up portable app preferences and configuration.
- **Plugins** · Choose files and settings independently for each plugin. Search by name, filter by origin, or select an entire column for the plugins shown.
- **BB skills** · Choose individual skills saved in your BB profile. Plugin-provided skills travel with their plugins.
- **MCP connections** · Choose individual Model Context Protocol server definitions saved for Codex or Claude Code. Set up credentials again on the destination.
- **Projects, threads, and chats** · Restore project records, conversation history, and attachments. Copy project folders separately and point BB to their new locations.
- **Restore preview** · See which sections and plugins are in the archive before you import. Review the destination paths when the archive includes them.
- **Saved choices** · Reopen the plugin with your export selections and folder. The plugin also remembers your choices for the last reviewed archive.

## Export a backup

Choose a destination folder, then turn on the categories you want in the backup. Under **Plugins**, select **Files**, **Settings**, or both for each plugin. Under **BB skills** and **MCP connections**, filter the list and check the items you want. Click **Export backup** to save the archive.

![Full Export form with the destination folder, all five data groups, per-plugin Files and Settings, and the Export backup button](screenshots/export-full.png)

## Import a backup

Open a backup archive and review its contents. Choose what to restore, expand **Destination paths** if you need to point BB to a new folder, and click **Import backup**. Restart BB when prompted.

![Full Import form with the backup archive, all five data groups, per-plugin Files and Settings, expanded Destination paths, and the Import backup button](screenshots/import-full.png)

Use a compatible BB version on the destination. Backups made with individual skill or connection selection require an Import/Export version that supports that selection. When restoring skills or connections, existing items outside the selection stay in place. Use archives you trust and store them privately.

## Install and update

From a terminal connected to your BB server, run the install command.

```powershell
bb plugin install 'git:https://github.com/Grafs/bb-plugin-import-export.git@semver:~0.1.2'
```

Open **Settings → Other → Import/Export**. The plugin was tested with BB 0.51.0 on Windows.

The installation tracks compatible releases in the `0.1` series. To update in the app, enable **Plugin updates** under **Settings → Experiments**, then open **Settings → Updates**. You can also update from the terminal.

```powershell
bb plugin update import-export-release
```
