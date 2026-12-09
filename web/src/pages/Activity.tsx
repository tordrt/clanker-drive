import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { useDriveHrefs, useDriveUi } from "../api/context.tsx";
import type { ActivityEntry } from "../api/types.ts";
import { formatBytes, fullTime, timeAgo } from "../lib/format.ts";
import { Button, Empty, Loading, Notice, Page, PageHeader, errorMessage } from "../components/ui.tsx";

function dayLabel(iso: string) {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function groupByDay(entries: ActivityEntry[]) {
  const groups: { day: string; entries: ActivityEntry[] }[] = [];
  for (const e of entries) {
    const day = dayLabel(e.updated_at);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.entries.push(e);
    else groups.push({ day, entries: [e] });
  }
  return groups;
}

export default function ActivityPage() {
  const { api, basePath, driveName } = useDriveUi();
  const hrefs = useDriveHrefs();
  const query = useInfiniteQuery({
    queryKey: ["drive", basePath, "activity"],
    queryFn: ({ pageParam }) => api.activity!({ before: pageParam, limit: 50 }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: Boolean(api.activity),
  });
  const entries = query.data?.pages.flatMap((p) => p.entries) ?? [];

  return (
    <Page>
      <div className="space-y-1.5">
        <Link to={hrefs.root} className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg">
          <ChevronLeft className="w-3.5 h-3.5" />
          {driveName}
        </Link>
        <PageHeader title="Activity">Latest change to each file, newest first.</PageHeader>
      </div>

      {!api.activity ? (
        <Empty>Activity isn't available for this drive.</Empty>
      ) : query.isLoading ? (
        <Loading />
      ) : query.isError ? (
        <Notice>{errorMessage(query.error, "Couldn't load activity.")}</Notice>
      ) : entries.length === 0 ? (
        <Empty>No changes yet.</Empty>
      ) : (
        <div className="space-y-6">
          {groupByDay(entries).map((g) => (
            <section key={g.day}>
              <h2 className="px-4 pb-2 text-xs text-muted">{g.day}</h2>
              <ul>
                {g.entries.map((e) => (
                  <li key={e.seq} className="border-t border-line">
                    <Link
                      to={hrefs.file(e.path, e.deleted ? { history: true } : undefined)}
                      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-3 hover:bg-hover"
                    >
                      <span className="min-w-0">
                        <span className={`block text-sm truncate ${e.deleted ? "text-muted line-through decoration-faint" : ""}`}>{e.path}</span>
                        <span className="block text-xs text-muted truncate">
                          {e.deleted ? "Deleted" : "Updated"} by <span className="text-fg/80">{e.updated_by}</span>
                          {!e.deleted && <> · {formatBytes(e.size)}</>}
                        </span>
                      </span>
                      <span className="text-[13px] text-muted whitespace-nowrap" title={fullTime(e.updated_at)}>
                        {timeAgo(e.updated_at)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {query.hasNextPage && (
            <div className="flex justify-center">
              <Button onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>
                {query.isFetchingNextPage ? "Loading…" : "Load older"}
              </Button>
            </div>
          )}
        </div>
      )}
    </Page>
  );
}
