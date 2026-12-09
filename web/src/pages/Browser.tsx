import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { Activity, File as FileIcon, Folder, Search, X } from "lucide-react";
import { useDriveHrefs, useDriveUi } from "../api/context.tsx";
import type { FileMeta } from "../api/types.ts";
import { formatBytes, fullTime, timeAgo } from "../lib/format.ts";
import { Empty, Loading, Notice, Page, PageHeader, buttonClass, errorMessage } from "../components/ui.tsx";

const ROW = "grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_100px_180px] items-center gap-4 px-4";

type Entry =
  | { kind: "folder"; name: string; path: string; count: number; updated: number }
  | { kind: "file"; name: string; file: FileMeta };

/** Groups a flat file list into the folders and files directly inside `dir`. */
export function listDir(files: FileMeta[], dir: string): Entry[] {
  const folders = new Map<string, { count: number; updated: number }>();
  const out: Entry[] = [];
  for (const f of files) {
    if (!f.path.startsWith(dir)) continue;
    const rest = f.path.slice(dir.length);
    const slash = rest.indexOf("/");
    if (slash === -1) {
      out.push({ kind: "file", name: rest, file: f });
    } else {
      const name = rest.slice(0, slash);
      const cur = folders.get(name) ?? { count: 0, updated: 0 };
      cur.count++;
      cur.updated = Math.max(cur.updated, Date.parse(f.updated_at) || 0);
      folders.set(name, cur);
    }
  }
  const folderEntries: Entry[] = [...folders.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, v]) => ({ kind: "folder", name, path: `${dir}${name}/`, ...v }));
  out.sort((a, b) => a.name.localeCompare(b.name));
  return [...folderEntries, ...out];
}

export interface BrowserPageProps {
  /** Shown when the drive has no files yet. */
  emptyHint?: ReactNode;
  /** Above the title, such as a link back to a list of drives. */
  back?: ReactNode;
  /** Extra header buttons, before Activity. */
  actions?: ReactNode;
  /** Replaces the default "N files · size" summary under the title ("updated …" is still appended). */
  details?: ReactNode;
  /** Rendered under the header: notices, dialogs. */
  children?: ReactNode;
}

export default function BrowserPage({ emptyHint, back, actions, details, children }: BrowserPageProps) {
  const { api, basePath, driveName } = useDriveUi();
  const hrefs = useDriveHrefs();
  const [params, setParams] = useSearchParams();
  const dir = params.get("dir") ?? "";
  const activeQuery = params.get("q") ?? "";
  const [searchInput, setSearchInput] = useState(activeQuery);
  useEffect(() => setSearchInput(activeQuery), [activeQuery]);

  const filesQuery = useQuery({ queryKey: ["drive", basePath, "files"], queryFn: () => api.listFiles() });
  const searchQuery = useQuery({
    queryKey: ["drive", basePath, "search", activeQuery],
    queryFn: () => api.search(activeQuery),
    enabled: Boolean(activeQuery),
  });

  const files = filesQuery.data?.files ?? [];
  const entries = useMemo(() => listDir(files, dir), [files, dir]);
  const lastUpdate = useMemo(() => files.reduce((m, f) => Math.max(m, Date.parse(f.updated_at) || 0), 0), [files]);
  const totalBytes = useMemo(() => files.reduce((s, f) => s + f.size, 0), [files]);

  function setDir(next: string) {
    const p = new URLSearchParams();
    if (next) p.set("dir", next);
    setParams(p);
  }
  function runSearch(q: string) {
    const p = new URLSearchParams(params);
    if (q) p.set("q", q);
    else p.delete("q");
    setParams(p);
  }

  const crumbs = dir ? dir.split("/").filter(Boolean) : [];

  return (
    <Page>
      <div className="space-y-1.5">
        {back}
        <PageHeader
          title={driveName}
          actions={
            (actions || api.activity) && (
              <>
                {actions}
                {api.activity && (
                  <Link to={hrefs.activity()} className={buttonClass("secondary")}>
                    <Activity className="w-4 h-4" />
                    Activity
                  </Link>
                )}
              </>
            )
          }
        >
          {(details || filesQuery.data) && (
            <>
              {details ?? (
                <>
                  {files.length} {files.length === 1 ? "file" : "files"} · {formatBytes(totalBytes)}
                </>
              )}
              {lastUpdate > 0 && <> · updated {timeAgo(lastUpdate).toLowerCase()}</>}
            </>
          )}
        </PageHeader>
      </div>

      {children}

      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          runSearch(searchInput.trim());
        }}
        className="flex items-center gap-2.5 h-10 px-3.5 rounded-xl border border-line-strong focus-within:border-fg/40"
      >
        <Search className="w-4 h-4 text-muted shrink-0" />
        <input
          type="search"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Search file contents"
          aria-label="Search this drive"
          className="flex-1 min-w-0 bg-transparent text-sm placeholder:text-faint focus:outline-none [&::-webkit-search-cancel-button]:hidden"
        />
        {activeQuery && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => {
              setSearchInput("");
              runSearch("");
            }}
            className="text-muted hover:text-fg"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </form>

      {activeQuery ? (
        <section>
          <div className="px-4 pb-2.5 text-xs text-muted">
            {searchQuery.isLoading
              ? "Searching…"
              : `${searchQuery.data?.hits.length ?? 0} ${searchQuery.data?.hits.length === 1 ? "result" : "results"} for “${activeQuery}”`}
          </div>
          {searchQuery.isError && <Notice>{errorMessage(searchQuery.error, "Search failed.")}</Notice>}
          {searchQuery.data?.hits.map((h) => (
            <Link key={h.path} to={hrefs.file(h.path)} className="block px-4 py-3 border-t border-line hover:bg-hover">
              <div className="text-sm font-medium truncate">{h.path}</div>
              {h.snippet && <div className="mt-0.5 text-[13px] text-muted line-clamp-2">{h.snippet}</div>}
            </Link>
          ))}
        </section>
      ) : filesQuery.isLoading ? (
        <Loading />
      ) : filesQuery.isError ? (
        <Notice>{errorMessage(filesQuery.error, "Couldn't load files.")}</Notice>
      ) : files.length === 0 ? (
        <div className="py-10 max-w-lg mx-auto text-center space-y-1">
          <p className="text-sm font-medium">No files yet</p>
          <div className="text-sm text-muted">{emptyHint ?? "Sync a folder with the clanker-drive CLI to see it here."}</div>
        </div>
      ) : (
        <section>
          {crumbs.length > 0 && (
            <nav aria-label="Folder" className="flex flex-wrap items-center gap-1 px-4 pb-2.5 text-[13px] text-muted">
              <button type="button" onClick={() => setDir("")} className="hover:text-fg">
                {driveName}
              </button>
              {crumbs.map((c, i) => {
                const path = crumbs.slice(0, i + 1).join("/") + "/";
                const last = i === crumbs.length - 1;
                return (
                  <span key={path} className="flex items-center gap-1">
                    <span className="text-faint">/</span>
                    <button type="button" onClick={() => setDir(path)} className={last ? "text-fg" : "hover:text-fg"}>
                      {c}
                    </button>
                  </span>
                );
              })}
            </nav>
          )}
          <div className={`${ROW} pb-2 text-xs text-muted`}>
            <span>Name</span>
            <span className="hidden sm:block">Size</span>
            <span className="text-right sm:text-left">Modified</span>
          </div>
          {entries.length === 0 && <Empty>This folder is empty.</Empty>}
          {entries.map((e) =>
            e.kind === "folder" ? (
              <button key={e.path} type="button" onClick={() => setDir(e.path)} className={`${ROW} w-full text-left py-3 border-t border-line hover:bg-hover`}>
                <span className="flex items-center gap-2.5 min-w-0 text-sm">
                  <Folder className="w-4 h-4 shrink-0 text-muted fill-selected" />
                  <span className="truncate">{e.name}</span>
                </span>
                <span className="hidden sm:block text-[13px] text-muted">
                  {e.count} {e.count === 1 ? "file" : "files"}
                </span>
                <span className="text-[13px] text-muted text-right sm:text-left">{timeAgo(e.updated)}</span>
              </button>
            ) : (
              <Link key={e.file.path} to={hrefs.file(e.file.path)} className={`${ROW} py-3 border-t border-line hover:bg-hover`}>
                <span className="flex items-center gap-2.5 min-w-0 text-sm">
                  <FileIcon className="w-4 h-4 shrink-0 text-faint" strokeWidth={1.8} />
                  <span className="truncate">{e.name}</span>
                </span>
                <span className="hidden sm:block text-[13px] text-muted">{formatBytes(e.file.size)}</span>
                <span className="text-[13px] text-muted text-right sm:text-left truncate" title={fullTime(e.file.updated_at)}>
                  {timeAgo(e.file.updated_at)}
                  <span className="hidden sm:inline"> · {e.file.updated_by}</span>
                </span>
              </Link>
            ),
          )}
        </section>
      )}
    </Page>
  );
}
