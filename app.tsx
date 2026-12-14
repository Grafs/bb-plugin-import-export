import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { definePluginApp, experimental_Icon as HostIcon, experimental_useServers, useRpc } from "@get-bb/plugin-sdk/app";
import { exportHistorySelection, standaloneChatsLabel, standaloneProjectId, isItemCategory, labels, pluginCategories, releasePluginId, transferCategories, type Category, type ImportPreferences, type Inspection, type ItemCategory, type ItemOptions, type ItemSelection, type Job, type PluginOption, type PluginPart, type PluginSelection, type TransferMode } from "./model.ts";
import type { rpcContract } from "./server.ts";
import { mountOtherSection } from "./settings-navigation.ts";
import "./app.css";

type Picker = "folder" | "archive";
type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type ChoicesState = Pick<ImportPreferences, "selection" | "plugins"> & { items: Required<ItemSelection> };
type ImportDraft = ImportPreferences & ChoicesState;
type ArchiveReview = { inspection: Inspection; draft: ImportDraft };
type Origin = "all" | "bundled" | "custom";
let preferenceWrites = Promise.resolve();
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

const pluginLabels = { files: "Files", settings: "Settings" } satisfies Record<PluginPart, string>;
const pluginHints = {
  files: "Plugin code and assets",
  settings: "Plugin settings and stored data",
} satisfies Record<PluginPart, string>;
const originLabels = { bundled: "Bundled", custom: "Custom" } as const;
const pluginParts = Object.keys(pluginLabels) as PluginPart[];
const isPluginCategory = (key: Category) => key === "plugins" || key === "pluginSettings";
const categoryInfo: Record<Exclude<Category, "plugins" | "pluginSettings">, { icon: string; hint: string }> = {
  settings: { icon: "Settings", hint: "App preferences and configuration." },
  skills: { icon: "Sparkles", hint: "Skills installed in your BB profile." },
  mcp: { icon: "Plug", hint: "Saved server connections for Codex and Claude Code." },
  projects: { icon: "MessagesSquare", hint: "Projects, threads, and full chat history." },
};
const defaultPlugins = (options: PluginOption[]): PluginSelection => ({
  files: options.filter((option) => option.files).map((option) => option.id),
  settings: options.filter((option) => option.settings).map((option) => option.id),
});
const withoutPlugins = (options: PluginSelection, excluded: PluginSelection): PluginSelection => ({
  files: options.files.filter((id) => !excluded.files.includes(id)),
  settings: options.settings.filter((id) => !excluded.settings.includes(id)),
});
const emptyItems: ItemOptions = { skills: [], mcp: [], projects: [] };
const defaultItems = (items: ItemOptions): Required<ItemSelection> => ({
  projects: items.projects.map(({ id }) => id),
  skills: items.skills.map(({ id }) => id),
  mcp: items.mcp.map(({ id }) => id),
});
const withoutItems = (items: Required<ItemSelection>, excluded?: ItemSelection): Required<ItemSelection> => ({
  projects: items.projects.filter((id) => !excluded?.projects?.includes(id)),
  skills: items.skills.filter((id) => !excluded?.skills.includes(id)),
  mcp: items.mcp.filter((id) => !excluded?.mcp.includes(id)),
});
/** Lucide outlines drawn inline, so the page does not depend on which names the host icon set knows. */
const glyphs: Record<string, ReactNode> = {
  Upload: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5" /><path d="M12 3v12" /></>,
  Download: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /><path d="M12 15V3" /></>,
  Sparkles: <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />,
  Plug: <><path d="M12 22v-5" /><path d="M9 8V2" /><path d="M15 8V2" /><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" /></>,
  MessagesSquare: <><path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z" /><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1" /></>,
  Puzzle: <path d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z" />,
  FolderOpen: <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />,
  Folder: <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />,
  Archive: <><rect width="20" height="5" x="2" y="3" rx="1" /><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" /><path d="M10 12h4" /></>,
  ArrowUp: <><path d="m5 12 7-7 7 7" /><path d="M12 19V5" /></>,
  TriangleAlert: <><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" /><path d="M12 9v4" /><path d="M12 17h.01" /></>,
  CircleAlert: <><circle cx="12" cy="12" r="10" /><path d="M12 8v4" /><path d="M12 16h.01" /></>,
  CircleCheck: <><circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" /></>,
  ChevronRight: <path d="m9 18 6-6-6-6" />,
  X: <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>,
  Search: <><circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" /></>,
};

function Icon({ name, className }: { name: string; fallback?: string; className?: string; "aria-hidden"?: boolean }) {
  const glyph = glyphs[name];
  if (!glyph) return <HostIcon name={name} className={className} aria-hidden />;
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
    className={className} aria-hidden="true">{glyph}</svg>;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Counts what an export or import would include, for the footer summary. */
function summarize({ selection, plugins, items }: ChoicesState) {
  const parts: string[] = [];
  if (selection.includes("settings")) parts.push("settings");
  const count = new Set([
    ...(selection.includes("plugins") ? plugins.files : []),
    ...(selection.includes("pluginSettings") ? plugins.settings : []),
  ]).size;
  if (count) parts.push(plural(count, "plugin"));
  if (selection.includes("skills") && items.skills.length) parts.push(plural(items.skills.length, "skill item"));
  if (selection.includes("mcp") && items.mcp.length) parts.push(plural(items.mcp.length, "MCP connection"));
  if (selection.includes("projects")) {
    const count = items.projects.filter((id) => id !== standaloneProjectId).length;
    if (count) parts.push(plural(count, "project"));
    if (items.projects.includes(standaloneProjectId)) parts.push("standalone chats");
  }
  return parts;
}

function Switch({ checked, disabled, onChange, label, controls }: {
  checked: boolean; disabled?: boolean; onChange: (value: boolean) => void; label: string; controls?: string;
}) {
  return <input type="checkbox" role="switch" className="bie-switch" aria-label={label} aria-controls={controls}
    checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />;
}

function Row({ icon, title, hint, children, extra }: { icon: string; title: string; hint: ReactNode; children: ReactNode; extra?: ReactNode }) {
  return <div className="bie-row-wrap">
    <label className="bie-row">
      <span className="bie-row-icon" aria-hidden="true"><Icon name={icon} fallback="Archive" className="bie-icon" /></span>
      <span className="bie-row-text"><strong>{title}</strong><span>{hint}</span></span>
      {children}
    </label>
    {extra}
  </div>;
}

function PartCheckbox({ ids, selected, label, change }: { ids: string[]; selected: string[]; label: string; change: (value: boolean) => void }) {
  const count = ids.filter((id) => selected.includes(id)).length;
  return <input type="checkbox" aria-label={label} disabled={!ids.length}
    checked={ids.length > 0 && count === ids.length}
    ref={(input) => { if (input) input.indeterminate = count > 0 && count < ids.length; }}
    onChange={(event) => change(event.target.checked)} />;
}

function PluginTable({ options, plugins, selection, change }: {
  options: Category[];
  plugins: PluginOption[];
  selection: PluginSelection;
  change: (value: PluginSelection) => void;
}) {
  const [query, setQuery] = useState("");
  const [origin, setOrigin] = useState<Origin>("all");
  const available = (plugin: PluginOption, part: PluginPart) => plugin[part] && options.includes(pluginCategories[part]);
  const counts = useMemo(() => ({
    all: plugins.length,
    bundled: plugins.filter((plugin) => plugin.origin === "bundled").length,
    custom: plugins.filter((plugin) => plugin.origin === "custom").length,
  }), [plugins]);
  const needle = query.trim().toLowerCase();
  const visible = plugins.filter((plugin) => (origin === "all" || plugin.origin === origin)
    && (!needle || plugin.name.toLowerCase().includes(needle) || plugin.id.toLowerCase().includes(needle)));
  const setMany = (part: PluginPart, ids: string[], on: boolean) => {
    const remaining = selection[part].filter((id) => !ids.includes(id));
    change({ ...selection, [part]: on ? [...remaining, ...ids] : remaining });
  };

  if (!plugins.length) return <p className="bie-empty">No plugins available.</p>;
  return <div className="bie-plugins">
    <div className="bie-toolbar">
      <label className="bie-search">
        <Icon name="Search" fallback="Search" className="bie-icon" aria-hidden />
        <input type="search" placeholder="Filter plugins" aria-label="Filter plugins" value={query}
          onChange={(event) => setQuery(event.target.value)} spellCheck={false} />
      </label>
      <div className="bie-segment" role="radiogroup" aria-label="Plugin origin">
        {(["all", "bundled", "custom"] as const).map((key) => <button key={key} type="button" role="radio"
          aria-checked={origin === key} className={origin === key ? "bie-on" : ""} disabled={key !== "all" && !counts[key]}
          onClick={() => setOrigin(key)}>
          {key === "all" ? "All" : originLabels[key]}<span>{counts[key]}</span>
        </button>)}
      </div>
    </div>
    <div className="bie-table" role="table" aria-label="Plugins">
      <div className="bie-tr bie-th" role="row">
        <span role="columnheader">Plugin</span>
        {pluginParts.map((part) => <span key={part} role="columnheader" title={pluginHints[part]}>
          {pluginLabels[part]}
          <PartCheckbox label={`Select ${pluginLabels[part].toLowerCase()} for all shown plugins`}
            ids={visible.filter((plugin) => available(plugin, part)).map(({ id }) => id)}
            selected={selection[part]} change={(on) => setMany(part, visible.filter((plugin) => available(plugin, part)).map(({ id }) => id), on)} />
        </span>)}
      </div>
      <div className="bie-tbody">
        {visible.map((plugin) => <div key={plugin.id} className="bie-tr" role="row">
          <span role="cell" className="bie-plugin-name">
            <span title={plugin.id}>{plugin.name}</span>
            {plugin.origin && <span className={"bie-chip bie-chip-" + plugin.origin}>{originLabels[plugin.origin]}</span>}
          </span>
          {pluginParts.map((part) => <span key={part} role="cell">
            {available(plugin, part)
              ? <input type="checkbox" aria-label={`${plugin.name}: ${pluginHints[part].toLowerCase()}`}
                checked={selection[part].includes(plugin.id)} onChange={(event) => setMany(part, [plugin.id], event.target.checked)} />
              : <span className="bie-na" title="Not available for this plugin">—</span>}
          </span>)}
        </div>)}
        {!visible.length && <p className="bie-empty">No plugins match this filter.</p>}
      </div>
    </div>
  </div>;
}

const itemLabels = {
  projects: { singular: "Project", plural: "projects" },
  skills: { singular: "Skill", plural: "skills" },
  mcp: { singular: "Connection", plural: "connections" },
} as const;

function ItemTable({ category, options, selected, change }: {
  category: ItemCategory;
  options: ItemOptions[ItemCategory];
  selected: string[];
  change: (value: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const { singular, plural } = itemLabels[category];
  const needle = query.trim().toLowerCase();
  const visible = options.filter(({ name, source }) => !needle || [name, source].some((value) => value?.toLowerCase().includes(needle)));
  const setMany = (ids: string[], on: boolean) => {
    const affected = new Set(ids);
    const remaining = selected.filter((id) => !affected.has(id));
    change(on ? [...remaining, ...ids] : remaining);
  };
  if (!options.length) return <p className="bie-empty">No {plural} available.</p>;
  const visibleIds = visible.map(({ id }) => id);
  return <div className="bie-plugins">
    <label className="bie-search">
      <Icon name="Search" className="bie-icon" aria-hidden />
      <input type="search" placeholder={`Filter ${plural}`} aria-label={`Filter ${plural}`} value={query}
        onChange={(event) => setQuery(event.target.value)} spellCheck={false} />
    </label>
    <div className="bie-table bie-item-table" role="table" aria-label={labels[category]}>
      <div className="bie-tr bie-th" role="row">
        <span role="columnheader">{singular}</span>
        <span role="columnheader">
          <PartCheckbox label={`Select all shown ${plural}`} ids={visibleIds} selected={selected}
            change={(on) => setMany(visibleIds, on)} />
        </span>
      </div>
      <div className="bie-tbody">
        {visible.map(({ id, name, source }) => <div className="bie-tr" role="row" key={id}>
          <span role="cell" className="bie-plugin-name">
            <span title={name}>{name}</span>
            {source && <span className="bie-chip">{source}</span>}
          </span>
          <span role="cell">
            <input type="checkbox" aria-label={source ? `${name} (${source})` : name}
              checked={selected.includes(id)} onChange={(event) => setMany([id], event.target.checked)} />
          </span>
        </div>)}
        {!visible.length && <p className="bie-empty">No {plural} match this filter.</p>}
      </div>
    </div>
  </div>;
}

function Choices({ options, selected, change, plugins, pluginSelection, changePlugins, items, itemSelection, changeItems, standalone }: {
  options: Category[];
  selected: Category[];
  change: (value: Category[], all?: boolean) => void;
  standalone?: { checked: boolean; change: (on: boolean) => void };
  plugins: PluginOption[];
  pluginSelection: PluginSelection;
  changePlugins: (value: PluginSelection) => void;
  items: ItemOptions;
  itemSelection: Required<ItemSelection>;
  changeItems: (value: Required<ItemSelection>) => void;
}) {
  const listId = useId();
  const pluginCategoriesInForm = options.filter(isPluginCategory);
  const showPlugins = selected.some(isPluginCategory);
  const ids = new Set(plugins.map(({ id }) => id));
  const pluginCount = new Set([...pluginSelection.files, ...pluginSelection.settings].filter((id) => ids.has(id))).size;
  const regular = options.filter((key) => !isPluginCategory(key)) as (keyof typeof categoryInfo)[];
  const toggle = (key: Category, on: boolean) => change(on ? [...selected, key] : selected.filter((item) => item !== key));
  const allOn = regular.every((key) => selected.includes(key)) && (!pluginCategoriesInForm.length || showPlugins) && (!standalone || standalone.checked);

  const pluginRow = pluginCategoriesInForm.length > 0 && <Row key="plugins" icon="Puzzle" title="Plugins"
    hint={showPlugins ? `${pluginCount} of ${plugins.length} selected · files and settings` : "Plugin files, settings, and stored data."}
    extra={showPlugins && <div id={listId}><PluginTable options={options} plugins={plugins} selection={pluginSelection} change={changePlugins} /></div>}>
    <Switch label="Plugins" controls={listId} checked={showPlugins}
      onChange={(on) => change(on ? [...selected.filter((item) => !isPluginCategory(item)), ...pluginCategoriesInForm] : selected.filter((item) => !isPluginCategory(item)))} />
  </Row>;

  return <fieldset className="bie-choices" aria-label="Include">
    <div className="bie-label-row">
      <span className="bie-label" aria-hidden="true">Include</span>
      <button type="button" className="bie-link" onClick={() => change(allOn ? [] : [...options], !allOn)}>{allOn ? "Clear all" : "Select all"}</button>
    </div>
    <div className="bie-rows">
      {regular.map((key, index) => {
        const on = selected.includes(key);
        const item = isItemCategory(key) ? key : undefined;
        const itemListId = item && `${listId}-${key}`;
        return [
          <Row key={key} icon={categoryInfo[key].icon} title={labels[key]}
            hint={item && on ? `${itemSelection[item].length} of ${items[item].length} selected` : categoryInfo[key].hint}
            extra={item && on && <div id={itemListId}><ItemTable category={item} options={items[item]} selected={itemSelection[item]}
              change={(value) => changeItems({ ...itemSelection, [item]: value })} /></div>}>
            <Switch label={labels[key]} controls={itemListId} checked={on} onChange={(value) => toggle(key, value)} />
          </Row>,
          index === 0 && pluginRow,
        ];
      })}
      {!regular.length && pluginRow}
      {standalone && <Row icon="MessagesSquare" title={standaloneChatsLabel} hint="Conversations in the Chats section outside your projects.">
        <Switch label={standaloneChatsLabel} checked={standalone.checked} onChange={standalone.change} />
      </Row>}
    </div>
  </fieldset>;
}

function FileBrowser({ rpc, kind, initial, choose, close }: { rpc: Rpc; kind: Picker; initial: string; choose: (value: string) => void; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const name = useId();
  const addressId = useId();
  type Listing = Awaited<ReturnType<typeof rpc.call<"browse">>>;
  const [listing, setListing] = useState<Listing>();
  const [address, setAddress] = useState(initial);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  async function read(path: string) {
    const current = ++request.current;
    setLoading(true);
    setError("");
    try {
      const result = await rpc.call("browse", { path, kind });
      if (request.current === current) { setListing(result); setAddress(result.path); }
    } catch (error) {
      if (request.current === current) setError(errorText(error));
    } finally {
      if (request.current === current) setLoading(false);
    }
  }
  useEffect(() => {
    dialog.current?.showModal();
    void read(initial);
    return () => { request.current++; };
  }, []);
  return <dialog ref={dialog} aria-labelledby={name} className="bie-dialog" onCancel={close}>
    <header className="bie-dialog-head">
      <span className="bie-tile" aria-hidden="true"><Icon name={kind === "folder" ? "Folder" : "Archive"} className="bie-icon" /></span>
      <div>
        <h3 id={name}>{kind === "folder" ? "Choose an export folder" : "Open a backup archive"}</h3>
        <p>{kind === "folder" ? "The backup archive will be saved in this folder." : "Select a .zip backup created by Import/Export."}</p>
      </div>
      <button type="button" className="bie-icon-btn" aria-label="Close" title="Close (Esc)" onClick={close}><Icon name="X" className="bie-icon" /></button>
    </header>
    <form className="bie-dialog-path" onSubmit={(event) => { event.preventDefault(); void read(address); }}>
      <label htmlFor={addressId} className="bie-sr">Folder path</label>
      <div className="bie-path">
        <button type="button" className="bie-btn bie-btn-icon" aria-label="Parent folder" title="Parent folder"
          disabled={loading || !listing || listing.path === listing.parent} onClick={() => listing && void read(listing.parent)}>
          <Icon name="ArrowUp" className="bie-icon" />
        </button>
        <input id={addressId} name="directory" value={address} onChange={(event) => setAddress(event.target.value)} spellCheck={false} />
        <button type="submit" className="bie-btn" disabled={loading}>Go</button>
      </div>
    </form>
    <div className="bie-list" aria-busy={loading}>
      {listing?.items.map((item) => <button type="button" key={item.path} onClick={() => item.directory ? void read(item.path) : choose(item.path)}>
        <Icon name={item.directory ? "Folder" : "Archive"} className={"bie-icon" + (item.directory ? "" : " bie-file")} />
        <span>{item.label}</span>
        {item.directory && <Icon name="ChevronRight" className="bie-icon bie-chevron" />}
      </button>)}
      {listing?.items.length === 0 && <p className="bie-empty">{kind === "folder" ? "This folder is empty." : "No folders or backup archives here."}</p>}
      {loading && !listing && <p className="bie-empty"><span className="bie-spinner" /> Loading…</p>}
    </div>
    {error && <p role="alert" className="bie-alert bie-alert-error">{error}</p>}
    <footer className="bie-dialog-foot">
      <button type="button" className="bie-btn" onClick={close}>Cancel</button>
      {kind === "folder" && <button type="button" className="bie-btn bie-primary" disabled={!listing || loading} onClick={() => listing && choose(listing.path)}>Choose this folder</button>}
    </footer>
  </dialog>;
}

function TransferStatus({ job, mode }: { job: Job | null; mode: TransferMode }) {
  if (!job) return null;
  const jobMode = job.state === "exported" ? "export" : job.state === "imported" ? "import" : job.mode;
  if (jobMode !== mode) return null;

  return <div className="bie-transfer-status">
    {job.state === "running" && <div className="bie-alert bie-alert-info" role="status">
      <svg className="bie-progress-ring" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <circle cx="10" cy="10" r="7" stroke="currentColor" opacity=".24" strokeWidth="3" />
        <path d="M10 3a7 7 0 0 1 7 7" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
          <animateTransform attributeName="transform" type="rotate" from="0 10 10" to="360 10 10"
            dur="1s" repeatCount="indefinite" />
        </path>
      </svg>
      <span>{job.progress?.phase ?? (mode === "export" ? "Export in progress" : "Import in progress")}…
        {job.progress && (job.progress.totalFiles !== undefined || job.progress.files > 0) &&
          ` ${job.progress.files.toLocaleString()}${job.progress.totalFiles === undefined ? "" : " / " + job.progress.totalFiles.toLocaleString()} files · ${(job.progress.bytes / 1048576).toFixed(1)} MiB${job.progress.totalBytes === undefined ? "" : " / " + (job.progress.totalBytes / 1048576).toFixed(1) + " MiB"}`}
        {" "}Keep BB open until it finishes.</span>
    </div>}
    {job.state === "error" && <div className="bie-alert bie-alert-error" role="alert">
      <Icon name="CircleAlert" fallback="TriangleAlert" className="bie-icon" /><span>{job.message}</span>
    </div>}
    {job.state === "exported" && <div className="bie-alert bie-alert-ok" role="status">
      <Icon name="CircleCheck" fallback="Check" className="bie-icon" />
      <span><strong>Backup saved</strong><code>{job.path}</code></span>
    </div>}
    {job.state === "imported" && <div className="bie-alert bie-alert-ok" role="alert">
      <Icon name="CircleCheck" fallback="Check" className="bie-icon" />
      <span><strong>Import completed</strong>{job.restartRequired && " Restart BB to load the imported data."}</span>
    </div>}
    {(job.state === "exported" || job.state === "imported") && job.warnings.length > 0 &&
      <ul className="bie-alert bie-alert-warn bie-warnings">{job.warnings.map((message) => <li key={message}>{message}</li>)}</ul>}
  </div>;
}

function ImportExport() {
  const rpc = useRpc<typeof rpcContract>();
  const servers = experimental_useServers();
  const exportId = useId(), importId = useId(), exportTitle = useId(), importTitle = useId();
  const [folder, setFolder] = useState("");
  const [defaultFolder, setDefaultFolder] = useState("");
  const [loadingPreferences, setLoadingPreferences] = useState(true);
  const [exportPlugins, setExportPlugins] = useState<PluginOption[]>([]);
  const [exportItems, setExportItems] = useState<ItemOptions>(emptyItems);
  const [hasStandalone, setHasStandalone] = useState(false);
  const [standaloneChats, setStandaloneChats] = useState(false);
  const [exportChoices, setExportChoices] = useState<ChoicesState>(() => ({ selection: transferCategories, plugins: defaultPlugins([]), items: defaultItems(emptyItems) }));
  const savedImport = useRef<ImportPreferences | null>(null);
  const [filename, setFilename] = useState("");
  const [review, setReview] = useState<ArchiveReview>();
  const [reviewing, setReviewing] = useState(false);
  const [picker, setPicker] = useState<Picker>();
  const [pickingFolder, setPickingFolder] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [reviewError, setReviewError] = useState("");
  const busy = job?.state === "running";
  const folderEdit = useRef(0);

  useEffect(() => {
    let active = true;
    void preferenceWrites.then(() => rpc.call("defaults", null)).then((data) => {
      if (!active) return;
      setDefaultFolder(data.defaultFolder);
      setExportPlugins(data.plugins);
      const items = { ...data.items, projects: data.items.projects.filter(({ id }) => id !== standaloneProjectId) };
      const hasStandalone = data.items.projects.some(({ id }) => id === standaloneProjectId);
      setHasStandalone(hasStandalone);
      setStandaloneChats(hasStandalone && data.exportPreferences?.standaloneChats === true);
      setExportItems(items);
      const plugins = defaultPlugins(data.plugins);
      const saved = data.exportPreferences;
      setExportChoices({
        selection: saved?.selection.filter((category) => transferCategories.includes(category)) ?? transferCategories,
        plugins: saved ? withoutPlugins(plugins, saved.excludedPlugins) : plugins,
        items: withoutItems(defaultItems(items), saved?.excludedItems),
      });
      savedImport.current = data.importPreferences;
      setFilename(data.importPreferences?.path ?? "");
      if (!folderEdit.current) setFolder(data.folder);
    }, (error) => { if (active) setError(errorText(error)); }).finally(() => {
      if (active) setLoadingPreferences(false);
    });
    void rpc.call("job", null).then((value) => { if (active) setJob(value); }, () => {});
    return () => { active = false; };
  }, [rpc]);

  useEffect(() => {
    const path = filename.trim();
    setReview(undefined);
    setReviewError("");
    setReviewing(!!path);
    if (!path) return;
    let live = true;
    const timer = window.setTimeout(async () => {
      try {
        const inspection = await rpc.call("inspect", { path });
        if (!live) return;
        const previous = savedImport.current;
        if (previous?.path === path && previous.fingerprint === inspection.fingerprint) {
          setReview({ inspection, draft: {
            ...previous, selection: previous.selection.filter((category) => inspection.categories.includes(category)),
            items: { ...defaultItems(inspection.items), ...previous.items },
          } });
        } else {
          const draft = { path, fingerprint: inspection.fingerprint, selection: inspection.categories,
            plugins: defaultPlugins(inspection.plugins), items: defaultItems(inspection.items), paths: {} };
          setReview({ inspection, draft });
          rememberImport(draft);
        }
      } catch (error) {
        if (live) setReviewError(errorText(error));
      } finally {
        if (live) setReviewing(false);
      }
    }, 400);
    return () => { live = false; window.clearTimeout(timer); };
  }, [filename, rpc]);

  useEffect(() => {
    if (!busy) return;
    let active = true;
    let timer = 0;
    async function poll() {
      try {
        const result = await rpc.call("job", null);
        if (!active) return;
        setJob(result);
        if (result?.state === "running") timer = window.setTimeout(poll, 800);
      } catch {
        if (active) timer = window.setTimeout(poll, 1600);
      }
    }
    timer = window.setTimeout(poll, 350);
    return () => { active = false; window.clearTimeout(timer); };
  }, [busy, rpc]);

  function savePreference(write: () => Promise<null>) {
    const request = preferenceWrites.then(write);
    preferenceWrites = request.then(() => {}, () => {});
    void request.then(() => setSaveError(""), () => setSaveError("Could not save the transfer preferences."));
  }

  function changeExport(choices: ChoicesState, includeChats = standaloneChats) {
    setStandaloneChats(includeChats);
    setExportChoices(choices);
    const excludedPlugins = withoutPlugins(defaultPlugins(exportPlugins), choices.plugins);
    const excludedItems = withoutItems(defaultItems(exportItems), choices.items);
    savePreference(() => rpc.call("rememberExport", { selection: choices.selection, excludedPlugins, excludedItems, standaloneChats: includeChats }));
  }

  function rememberImport(draft: ImportPreferences | null) {
    savedImport.current = draft;
    savePreference(() => rpc.call("rememberImport", draft));
  }

  function changeImport(inspection: Inspection, draft: ImportDraft) {
    setReview({ inspection, draft });
    rememberImport(draft);
  }

  function changeFilename(path: string) {
    setReview(undefined);
    setFilename(path);
    if (!path.trim() && savedImport.current) rememberImport(null);
  }

  function remember(path: string) {
    const version = ++folderEdit.current;
    void rpc.call("rememberFolder", { path }).then((result) => {
      if (folderEdit.current === version) setFolder(result.path);
    }, (error) => { if (folderEdit.current === version) setError(errorText(error)); });
  }

  function choose(kind: Picker, path: string) {
    setPicker(undefined);
    setError("");
    if (kind === "folder") { setFolder(path); remember(path); }
    else if (path !== filename) { changeFilename(path); }
  }

  async function browseExportFolder() {
    const localOrigin = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
    const localServer = servers === null || servers.servers.some((server) => server.kind === "local" && server.active);
    if (!localOrigin || !localServer) { setPicker("folder"); return; }
    setPickingFolder(true);
    try {
      const { path } = await rpc.call("pickExportFolder", { path: folder.trim() || defaultFolder });
      if (path !== null) choose("folder", path);
    } catch {
      setPicker("folder");
    } finally { setPickingFolder(false); }
  }

  const history = exportHistorySelection(exportChoices.selection, exportChoices.items.projects, hasStandalone && standaloneChats);
  const exportRequest = { selection: history.selection, plugins: exportChoices.plugins, items: { ...exportChoices.items, projects: history.projects } };

  async function submit(event: FormEvent, mode: TransferMode) {
    event.preventDefault();
    if (busy || loadingPreferences || (mode === "import" && (!review || reviewing))) return;
    setError("");
    setJob({ state: "running", mode });
    try {
      if (mode === "export") await rpc.call("exportStart", { path: folder || defaultFolder, ...exportRequest });
      else if (review) await rpc.call("importStart", { ...review.draft, paths: Object.fromEntries(
        mappings.filter(({ id }) => Object.hasOwn(review.draft.paths, id)).map(({ id }) => [id, review.draft.paths[id]]),
      ) });
    } catch (error) {
      setJob({ state: "error", mode, message: errorText(error) });
    }
  }

  const exportSummary = summarize(exportRequest);
  const importSummary = review ? summarize(review.draft) : [];
  const canExport = !!exportSummary.length && !!defaultFolder;
  const canImport = !!review && !reviewing && !!importSummary.length;
  const created = review && new Date(review.inspection.createdAt);
  const mappings = review ? review.inspection.paths.filter(({ id, category }) => review.draft.selection.includes(category)
    && (!isItemCategory(category) || review.inspection.items[category].some((item) =>
      review.draft.items[category].includes(item.id) && item.mappings?.includes(id)))) : [];

  return <div className="bie">
    {error && <p role="alert" className="bie-alert bie-alert-error"><Icon name="CircleAlert" fallback="TriangleAlert" className="bie-icon" /><span>{error}</span></p>}
    {saveError && <p role="alert" className="bie-alert bie-alert-warn"><Icon name="TriangleAlert" className="bie-icon" /><span>{saveError}</span></p>}

    <form className="bie-card" aria-labelledby={exportTitle} onSubmit={(event) => void submit(event, "export")}>
      <header className="bie-card-head">
        <span className="bie-tile" aria-hidden="true"><Icon name="Download" className="bie-icon" /></span>
        <div>
          <h2 id={exportTitle}>Export</h2>
          <p>Save the selected data to a backup archive.</p>
        </div>
      </header>
      <fieldset className="bie-card-body" disabled={busy || loadingPreferences || pickingFolder}>
        <div className="bie-field">
          <div className="bie-label-row">
            <label className="bie-label" htmlFor={exportId}>Export folder</label>
            {defaultFolder && folder && folder !== defaultFolder && <button type="button" className="bie-link"
              onClick={() => { folderEdit.current++; setError(""); setFolder(defaultFolder); remember(defaultFolder); }}>Use default</button>}
          </div>
          <div className="bie-path">
            <input id={exportId} name="export-folder" value={folder} placeholder={defaultFolder}
              onChange={(event) => { folderEdit.current++; setError(""); setFolder(event.target.value); }}
              onBlur={() => remember(folder.trim())} autoComplete="off" spellCheck={false} />
            <button type="button" className="bie-btn" disabled={!defaultFolder} onClick={() => void browseExportFolder()}>
              <Icon name="FolderOpen" className="bie-icon" /> Browse
            </button>
          </div>
        </div>
        <Choices options={transferCategories} selected={exportChoices.selection} change={(selection, all) => changeExport({ ...exportChoices, selection }, all ?? standaloneChats)}
          standalone={hasStandalone ? { checked: standaloneChats, change: (on) => changeExport(exportChoices, on) } : undefined}
          plugins={exportPlugins} pluginSelection={exportChoices.plugins} changePlugins={(plugins) => changeExport({ ...exportChoices, plugins })}
          items={exportItems} itemSelection={exportChoices.items} changeItems={(items) => changeExport({ ...exportChoices, items })} />
      </fieldset>
      <footer className="bie-card-foot">
        <span className="bie-summary" aria-live="polite">
          {loadingPreferences ? "Loading…" : exportSummary.length ? <>Includes {exportSummary.join(", ")}</> : "Select at least one item to export."}
        </span>
        <button className="bie-btn bie-primary" type="submit" disabled={busy || loadingPreferences || pickingFolder || !canExport}>
          <Icon name="Download" className="bie-icon" /> Export backup
        </button>
      </footer>
      <TransferStatus job={job} mode="export" />
    </form>

    <form className="bie-card" aria-labelledby={importTitle} onSubmit={(event) => void submit(event, "import")}>
      <header className="bie-card-head">
        <span className="bie-tile" aria-hidden="true"><Icon name="Upload" className="bie-icon" /></span>
        <div>
          <h2 id={importTitle}>Import</h2>
          <p>Restore data from a backup archive.</p>
        </div>
      </header>
      <fieldset className="bie-card-body" disabled={busy || loadingPreferences}>
        <div className="bie-field">
          <label className="bie-label" htmlFor={importId}>Backup archive</label>
          <div className="bie-path">
            <input id={importId} name="backup-archive" value={filename} onChange={(event) => changeFilename(event.target.value)}
              autoComplete="off" spellCheck={false} placeholder="Choose a .zip backup or paste its path" />
            <button type="button" className="bie-btn" disabled={!defaultFolder} onClick={() => setPicker("archive")}>
              <Icon name="FolderOpen" className="bie-icon" /> Browse
            </button>
          </div>
          {reviewing && <p className="bie-hint" role="status"><span className="bie-spinner" />Reading archive…</p>}
          {created && <p className="bie-hint">
            <Icon name="Archive" className="bie-icon" />
            Created {Number.isNaN(created.getTime()) ? review!.inspection.createdAt : created.toLocaleString()}
            {" · "}{plural(review!.inspection.categories.filter((key) => !isPluginCategory(key)).length + (review!.inspection.categories.some(isPluginCategory) ? 1 : 0), "section")}
          </p>}
        </div>
        {reviewError && <p role="alert" className="bie-alert bie-alert-error"><Icon name="CircleAlert" fallback="TriangleAlert" className="bie-icon" /><span>{reviewError}</span></p>}
        {!filename.trim() && <div className="bie-empty-box">
          <Icon name="Archive" className="bie-icon" />
          <span>Choose a backup archive to see what it contains and pick what to restore.</span>
        </div>}
        {review && <>
          <Choices options={review.inspection.categories} selected={review.draft.selection}
            change={(selection) => changeImport(review.inspection, { ...review.draft, selection })}
            plugins={review.inspection.plugins} pluginSelection={review.draft.plugins}
            changePlugins={(plugins) => changeImport(review.inspection, { ...review.draft, plugins })}
            items={review.inspection.items} itemSelection={review.draft.items}
            changeItems={(items) => changeImport(review.inspection, { ...review.draft, items })} />
          {review.inspection.warnings.length > 0 && <ul className="bie-alert bie-alert-warn bie-warnings">
            {review.inspection.warnings.map((message) => <li key={message}>{message}</li>)}
          </ul>}
          {mappings.length > 0 && <details className="bie-details">
            <summary><Icon name="ChevronRight" className="bie-icon bie-chevron" />Destination paths<span className="bie-count">{mappings.length}</span></summary>
            <p className="bie-hint">Change where each item is restored on this computer.</p>
            {mappings.map((item) => <label key={item.id} className="bie-mapping">
              <span>{item.label}</span>
              <input name={item.id} value={review.draft.paths[item.id] ?? item.path} maxLength={4096} spellCheck={false}
                onChange={(event) => changeImport(review.inspection, {
                  ...review.draft, paths: { ...review.draft.paths, [item.id]: event.target.value },
                })} />
            </label>)}
          </details>}
          <p className="bie-alert bie-alert-warn">
            <Icon name="TriangleAlert" className="bie-icon" />
            <span>Import replaces the selected data on this computer. Use a backup you trust.</span>
          </p>
        </>}
      </fieldset>
      <footer className="bie-card-foot">
        <span className="bie-summary" aria-live="polite">
          {!review ? "No archive selected." : importSummary.length ? <>Restores {importSummary.join(", ")}</> : "Select at least one item to import."}
        </span>
        <button className="bie-btn bie-primary" type="submit" disabled={busy || loadingPreferences || !canImport}>
          <Icon name="Upload" className="bie-icon" /> Import backup
        </button>
      </footer>
      <TransferStatus job={job} mode="import" />
    </form>
    {picker && <FileBrowser rpc={rpc} kind={picker} initial={picker === "folder" ? folder || defaultFolder : defaultFolder} choose={(path) => choose(picker, path)} close={() => setPicker(undefined)} />}
  </div>;
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: releasePluginId, component: ImportExport });
  app.contentScripts.register({ id: "settings-navigation", mount: mountOtherSection });
});
