import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronLeft, Download, History } from "lucide-react";
import { useDriveHrefs, useDriveUi } from "../api/context.tsx";
import { ApiError, type FileRecord, type VersionSummary } from "../api/types.ts";
import { diffLines, type DiffLine } from "../lib/diff.ts";
import { formatBytes, fullTime, timeAgo } from "../lib/format.ts";
import { Button, Loading, Notice, errorMessage } from "../components/ui.tsx";

type CompareMode = "previous" | "current";

function dirOf(path: string) {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i + 1);
}

function versionLabel(v: VersionSummary) {
  const t = Date.parse(v.updated_at);
  const age = Date.now() - t;
  if (age < 86_400_000) return timeAgo(t);
  return new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Text files are stored inline; anything in R2 is shown as a download, never decoded. */
function isText(r: FileRecord) {
  return r.storage === "inline";
}

/** Loads a file's bytes with auth and exposes them as a blob: URL (revoked on change/unmount). */
function useBlobUrl(load: (() => Promise<Blob>) | null, key: unknown[]) {
  const query = useQuery({ queryKey: ["blob", ...key], queryFn: () => load!(), enabled: Boolean(load), staleTime: Infinity, gcTime: 0 });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!query.data) {
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(query.data);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [query.data]);
  return { url, isLoading: query.isLoading, error: query.error };
}

export default function FilePage() {
  const { api, basePath, driveName, canWrite } = useDriveUi();
  const hrefs = useDriveHrefs();
  const [params, setParams] = useSearchParams();
  const path = params.get("path") ?? "";
  const historyOpen = params.get("history") === "1";
  const seqParam = Number(params.get("v"));
  const qc = useQueryClient();
  const k = ["drive", basePath];

  const fileQuery = useQuery({ queryKey: [...k, "file", path], queryFn: () => api.getFile(path), enabled: Boolean(path) });
  const fileMissing = fileQuery.error instanceof ApiError && fileQuery.error.status === 404;
  const histQuery = useQuery({
    // Keyed on the live seq too, so a newer write refetches the list.
    queryKey: [...k, "history", path, fileQuery.data?.seq],
    queryFn: () => api.history(path),
    // Also fetched when the file is missing, to tell a deleted file from one that never existed.
    enabled: Boolean(path && (historyOpen || fileMissing)),
  });

  const versions = useMemo(() => [...(histQuery.data?.versions ?? [])].sort((a, b) => b.seq - a.seq), [histQuery.data]);
  const current = fileQuery.data;
  const deletedNow = fileMissing && Boolean(versions[0]?.deleted);
  // The live file is current. Until it loads nothing is; if it can't load (deleted, or an error), the newest version is,
  // so older versions can still be restored.
  const currentSeq = current?.seq ?? (fileQuery.isLoading ? null : (versions[0]?.seq ?? null));
  const selectedSeq = historyOpen ? (Number.isFinite(seqParam) && seqParam > 0 ? seqParam : currentSeq) : null;
  const selectedIdx = versions.findIndex((v) => v.seq === selectedSeq);
  const selected = selectedIdx >= 0 ? versions[selectedIdx] : null;
  const previous = selectedIdx >= 0 ? versions.slice(selectedIdx + 1).find((v) => !v.deleted) : undefined;
  const viewingOld = Boolean(selected && currentSeq !== null && selected.seq !== currentSeq);

  // Old versions compare against the live file by default; the current one against the version before it.
  // Without a previous version there is nothing to compare "vs. previous" against, so fall back to current.
  const [compare, setCompare] = useState<CompareMode>("current");
  useEffect(() => setCompare("current"), [path]);
  const mode: CompareMode = viewingOld && current ? (compare === "previous" && !previous ? "current" : compare) : "previous";
  const baseSeq = mode === "current" ? current?.seq : previous?.seq;

  const versionQuery = useQuery({
    queryKey: [...k, "version", path, selected?.seq],
    queryFn: () => api.history(path, selected!.seq),
    enabled: Boolean(selected && !selected.deleted),
  });
  const baseQuery = useQuery({
    queryKey: [...k, "version", path, baseSeq],
    queryFn: () => api.history(path, baseSeq),
    enabled: Boolean(selected && baseSeq !== undefined && baseSeq !== selected.seq),
  });

  const restoreMut = useMutation({
    mutationFn: (seq: number) => api.restore(path, seq),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k });
      selectVersion(null);
    },
  });

  function setParam(key: string, value: string | null) {
    const p = new URLSearchParams(params);
    if (value === null) p.delete(key);
    else p.set(key, value);
    setParams(p, { replace: true });
  }
  function selectVersion(seq: number | null) {
    setParam("v", seq === null ? null : String(seq));
  }
  function toggleHistory() {
    const p = new URLSearchParams(params);
    if (historyOpen) {
      p.delete("history");
      p.delete("v");
    } else {
      p.set("history", "1");
    }
    setParams(p, { replace: true });
  }

  // What to show: the selected version (with its changes highlighted) while history is open, else the live file.
  const shown: FileRecord | undefined = selected ? versionQuery.data?.version : current;
  const baseRecord = baseQuery.data?.version;
  const diff = useMemo(() => {
    // Only text against text: a stored binary's content isn't its real bytes. The first version has nothing to compare against.
    if (!selected || !shown || !baseRecord || baseRecord.seq === shown.seq) return null;
    if (!isText(shown) || !isText(baseRecord)) return null;
    return mode === "current" ? diffLines(shown.content, baseRecord.content) : diffLines(baseRecord.content, shown.content);
  }, [selected, shown, baseRecord, mode]);

  const [downloadError, setDownloadError] = useState<unknown>(null);
  async function download(seq?: number) {
    setDownloadError(null);
    try {
      const blob = await api.fetchRaw(path, seq);
      const u = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = u;
      a.download = path.split("/").pop() || "download";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 10_000);
    } catch (err) {
      setDownloadError(err);
    }
  }

  const name = path.split("/").pop() || path;
  const dir = dirOf(path);

  useEffect(() => {
    document.title = `${name} · ${driveName}`;
  }, [name, driveName]);

  return (
    <div className="lg:flex min-h-screen">
      <div className="flex-1 min-w-0 px-4 sm:px-8 lg:px-12 py-8 lg:py-10 space-y-6">
        <div className="space-y-1.5">
          <Link to={hrefs.dir(dir)} className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg">
            <ChevronLeft className="w-3.5 h-3.5" />
            {driveName}
            {dir && <span className="text-faint">/ {dir.replace(/\/$/, "")}</span>}
          </Link>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-xl font-semibold font-mono tracking-tight break-all">{name}</h1>
            <div className="flex items-center gap-2">
              <Button onClick={toggleHistory} aria-pressed={historyOpen} className={historyOpen ? "bg-selected" : ""}>
                <History className="w-4 h-4" />
                History
              </Button>
              {/* A deleted file can still download any older version that has bytes. */}
              {(!fileMissing || (selected && !selected.deleted)) && (
                <Button onClick={() => download((viewingOld || fileMissing) && selected ? selected.seq : undefined)}>
                  <Download className="w-4 h-4" />
                  Download
                </Button>
              )}
            </div>
          </div>
          {current && (
            <div className="text-[13px] text-muted">
              {formatBytes(current.size)} · updated <span title={fullTime(current.updated_at)}>{timeAgo(current.updated_at).toLowerCase()}</span> by{" "}
              {current.updated_by}
              {!canWrite && <> · read-only access</>}
            </div>
          )}
        </div>

        {restoreMut.error && <Notice>{errorMessage(restoreMut.error, "Couldn't restore that version.")}</Notice>}
        {downloadError !== null && <Notice onDismiss={() => setDownloadError(null)}>{errorMessage(downloadError, "Download failed.")}</Notice>}
        {restoreMut.isSuccess && !viewingOld && (
          <Notice tone="ok" onDismiss={() => restoreMut.reset()}>
            Restored. The previous version is still in history.
          </Notice>
        )}

        {viewingOld && selected && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-warn-bg text-warn text-sm">
            <span>
              Viewing the version from <strong className="font-semibold">{versionLabel(selected).toLowerCase()}</strong> by {selected.updated_by}
            </span>
            <span className="flex gap-2">
              <Button size="sm" onClick={() => selectVersion(null)}>
                Back to current
              </Button>
              {canWrite && !selected.deleted && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={restoreMut.isPending}
                  onClick={() => confirm(`Restore ${name} to this version? The current version stays in history.`) && restoreMut.mutate(selected.seq)}
                >
                  {restoreMut.isPending ? "Restoring…" : "Restore this version"}
                </Button>
              )}
            </span>
          </div>
        )}

        {selected && !selected.deleted && shown && isText(shown) && (viewingOld ? current : previous) && (
          <DiffBar
            mode={mode}
            canCompareCurrent={viewingOld && Boolean(current)}
            canComparePrevious={Boolean(previous)}
            onMode={setCompare}
            diff={diff}
            loading={baseQuery.isLoading}
          />
        )}

        {fileMissing && !selected ? (
          histQuery.isLoading ? (
            <Loading />
          ) : (
            <p className="text-sm text-muted">
              {deletedNow ? "This file has been deleted. Open History to see or restore an earlier version." : "This file doesn't exist, or it was deleted."}
            </p>
          )
        ) : (
          <FileBody
            record={shown}
            seq={viewingOld ? selected?.seq : undefined}
            deleted={selected?.deleted}
            // Wait for the live file too, so a past version never renders before it's known to be past.
            loading={fileQuery.isLoading || (selected ? versionQuery.isLoading : historyOpen && histQuery.isLoading)}
            error={selected ? versionQuery.error : fileQuery.error}
            diff={diff}
          />
        )}
      </div>

      {historyOpen && (
        <aside className="lg:w-80 shrink-0 border-t lg:border-t-0 lg:border-l border-line px-4 lg:px-5 py-8 lg:py-10">
          <h2 className="px-3 pb-3 text-[13px] font-semibold">Versions</h2>
          {histQuery.isLoading && <Loading />}
          {histQuery.isError && <Notice>{errorMessage(histQuery.error, "Couldn't load history.")}</Notice>}
          <ul className="space-y-0.5">
            {versions.map((v) => {
              const active = v.seq === selectedSeq;
              const isCurrent = v.seq === currentSeq;
              return (
                <li key={v.seq}>
                  <button
                    type="button"
                    onClick={() => selectVersion(v.seq)}
                    aria-current={active ? "true" : undefined}
                    title={fullTime(v.updated_at)}
                    className={`w-full text-left px-3 py-2.5 rounded-lg transition-colors ${active ? "bg-selected" : "hover:bg-hover"}`}
                  >
                    <span className="block text-sm font-medium">{isCurrent ? "Current" : versionLabel(v)}</span>
                    <span className="block text-xs text-muted">
                      {v.deleted ? "Deleted" : isCurrent ? timeAgo(v.updated_at) : formatBytes(v.size)} · {v.updated_by}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>
      )}
    </div>
  );
}

function DiffBar({
  mode,
  canCompareCurrent,
  canComparePrevious,
  onMode,
  diff,
  loading,
}: {
  mode: CompareMode;
  canCompareCurrent: boolean;
  canComparePrevious: boolean;
  onMode: (m: CompareMode) => void;
  diff: DiffLine[] | null;
  loading: boolean;
}) {
  const added = diff?.filter((l) => l.kind === "added").length ?? 0;
  const removed = diff?.filter((l) => l.kind === "removed").length ?? 0;
  const caption =
    mode === "current" ? "Changes from this version to the current one" : "Changes in this version, compared with the one before";
  const options: { value: CompareMode; label: string; enabled: boolean }[] = [
    { value: "current", label: "vs. current", enabled: canCompareCurrent },
    { value: "previous", label: "vs. previous", enabled: canComparePrevious },
  ];
  const shownOptions = options.filter((o) => o.enabled);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-[13px] text-muted">
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>{caption}</span>
        {loading ? (
          <span>Comparing…</span>
        ) : diff ? (
          added + removed === 0 ? (
            <span>No text changes</span>
          ) : (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-added border border-ok/30" aria-hidden="true" />+{added}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-removed border border-danger/30" aria-hidden="true" />−{removed}
              </span>
            </>
          )
        ) : null}
      </span>
      {shownOptions.length > 1 && (
        <span role="group" aria-label="Compare with" className="inline-flex rounded-lg border border-line-strong p-0.5">
          {shownOptions.map((o) => (
            <button
              key={o.value}
              type="button"
              aria-pressed={mode === o.value}
              onClick={() => onMode(o.value)}
              className={`px-2.5 h-7 rounded-md text-[13px] ${mode === o.value ? "bg-selected text-fg font-medium" : "hover:text-fg"}`}
            >
              {o.label}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}

function FileBody({
  record,
  seq,
  deleted,
  loading,
  error,
  diff,
}: {
  record: FileRecord | undefined;
  /** Set when showing a past version, so raw bytes come from that version. */
  seq?: number;
  deleted?: boolean;
  loading: boolean;
  error: unknown;
  diff: DiffLine[] | null;
}) {
  if (deleted) return <p className="text-sm text-muted">The file was deleted in this version.</p>;
  if (loading) return <Loading />;
  if (error) return <Notice>{errorMessage(error, "Couldn't load this file.")}</Notice>;
  if (!record) return null;

  if (record.content_type?.startsWith("image/") && record.content_type !== "image/svg+xml") {
    return <ImagePreview record={record} seq={seq} />;
  }
  if (!isText(record)) {
    return (
      <p className="text-sm text-muted">
        This file ({record.content_type || "binary"}, {formatBytes(record.size)}) can't be previewed. Use Download to open it.
      </p>
    );
  }
  // File contents are only ever rendered as text nodes, never as HTML.
  if (diff) {
    return (
      <pre className="font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-words max-w-[90ch]">
        {diff.map((l, i) => (
          <div
            key={i}
            className={l.kind === "added" ? "bg-added rounded-sm" : l.kind === "removed" ? "bg-removed rounded-sm line-through decoration-danger/60 text-muted" : ""}
          >
            {l.text || " "}
          </div>
        ))}
      </pre>
    );
  }
  return <pre className="font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-words max-w-[90ch]">{record.content}</pre>;
}

function ImagePreview({ record, seq }: { record: FileRecord; seq?: number }) {
  const { api, basePath } = useDriveUi();
  const blob = useBlobUrl(() => api.fetchRaw(record.path, seq), ["drive", basePath, record.path, seq ?? "live", record.hash]);
  if (blob.error) return <Notice>{errorMessage(blob.error, "Couldn't load this image.")}</Notice>;
  if (!blob.url) return <Loading />;
  return <img src={blob.url} alt={record.path} className="max-w-full rounded-lg border border-line" />;
}
