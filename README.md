# Import/Export for bb

**Move the parts of your bb setup you want to keep.** Save a backup on one machine, review it on another, and choose what to restore.

![Export settings with independent file and settings checkboxes for each plugin](screenshots/export.png)

## What you can move

| Choose | What goes in the backup |
| --- | --- |
| **Plugins** | Select files and settings independently for each plugin. Filter the list by name or by bundled and custom plugins. |
| **bb settings and skills** | Portable app preferences and the skills stored in your bb profile. |
| **MCP connections** | Portable Model Context Protocol server definitions and settings. Set up credentials on the destination. |
| **Projects, threads, and chats** | Project records, conversation history, attachments, and portable paths. Restore external project folders separately. |

## Install

From a terminal connected to your bb server, run:

```powershell
bb plugin install 'git:https://github.com/Grafs/bb-plugin-import-export.git@semver:~0.1.2'
```

Open **Settings → Other → Import/Export**. Tested with bb 0.51.0 on Windows.

To update, open **Settings → Updates** with **Plugin updates** enabled under **Settings → Experiments**, or run `bb plugin update import-export-release`. The install command follows compatible releases in the `0.1` series.

## Move a backup

1. In **Export**, choose a folder and select the categories you want. For plugins, choose **Files**, **Settings**, or both. Click **Export backup**.
2. Install Import/Export on the destination using the same bb release. In **Import**, open the backup and review what it contains.
3. Choose what to restore and adjust **Destination paths** if your folders have moved. Click **Import backup**, then restart bb when prompted.

![Import review showing the available plugin files, settings, and skills](screenshots/import.png)

Import replaces matching data in the sections you select. Use a backup you trust and keep backup files private. The plugin remembers your choices between visits.
