# Import/Export for BB

## About BB

BB brings coding agents such as Claude Code and Codex into one extensible workspace. You can run agents in separate threads, organize work by project, and step in while they work.

[Official BB website](https://getbb.app/) · [Guide to working with agents](https://getbb.app/guides/orchestrate-coding-agents)

## What Import/Export does

Import/Export creates a ZIP backup of selected BB data. Keep a copy before moving to another computer, or open a backup and restore just the parts you need.

The transfer window shows the current phase, file count, and bytes processed. Large backups use parallel compression and extraction. Keep BB open until cleanup finishes.

- **BB settings** · Back up portable app preferences and configuration.
- **Plugins** · Choose files and settings independently for each plugin. Search by name, filter by origin, or select an entire column for the plugins shown.
- **BB skills** · Choose individual skills saved in your BB profile. Plugin-provided skills travel with their plugins.
- **Projects, threads, and chats** · Choose individual projects. Each selected project includes all its threads, chat messages, attachments, and its assigned project icon (catalog or uploaded image). Project icons travel with the project even when plugin settings are excluded. Copy project folders separately and point BB to their new locations.
- **Standalone chats** · Turn on **Standalone chats** at the bottom of the export list to include conversations from the sidebar’s **Chats** section. It works even with all project selections turned off. On import, select **Standalone chats** in the archived project list.
- **Restore preview** · See which sections, plugins, skills, and projects are in the archive before you import. Review the destination paths when the archive includes them.
- **Saved choices** · Reopen the plugin with your export selections and folder. The plugin also remembers your choices for the last reviewed archive.

## Export a backup

Choose a destination folder, then turn on the categories you want in the backup. Under **Plugins**, select **Files**, **Settings**, or both for each plugin. Under **BB skills** and **Projects, threads, and chats**, search by name and check individual rows. The checkbox in the column header selects or clears just the rows shown. Click **Export backup**. The ring turns while the archive is being written.

![Export form with two of three projects selected and Standalone chats enabled](screenshots/export-full.png)

## Import a backup

Open a backup archive and review its contents. Under **Projects, threads, and chats**, choose which projects to restore from the archive. Their chat histories, attachments, and available provider sessions are restored together. Expand **Destination paths** if you need to point BB to a new folder, and click **Import backup**. Restart BB when prompted.

![Import form with two projects and Standalone chats selected for restore](screenshots/import-full.png)

Use a compatible BB version on the destination. Backups made with individual skill selection require an Import/Export version that supports that selection. Use Import/Export 0.1.8 or later to pick individual projects, including from older backups. Restoring selected projects and skills preserves the others on the destination. Use archives you trust and store them privately.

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
