export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = i === 0 || v >= 100 ? 0 : 1;
  return `${v.toFixed(digits).replace(/\.0$/, "")} ${units[i]}`;
}

/** Short, human relative time: "Just now", "5 min ago", "Yesterday", "Mar 3". */
export function timeAgo(input: number | string | null | undefined): string {
  if (input === null || input === undefined) return "Never";
  const t = typeof input === "number" ? input : Date.parse(input);
  if (!Number.isFinite(t)) return "—";
  const diff = Date.now() - t;
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (diff < 0) return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  if (diff < min) return "Just now";
  if (diff < hour) return `${Math.floor(diff / min)} min ago`;
  if (diff < day) return `${Math.floor(diff / hour)} h ago`;
  if (diff < 2 * day) return "Yesterday";
  if (diff < 7 * day) return new Date(t).toLocaleDateString(undefined, { weekday: "short" });
  const sameYear = new Date(t).getFullYear() === new Date().getFullYear();
  return new Date(t).toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** Absolute timestamp for tooltips. */
export function fullTime(input: string | number): string {
  const t = typeof input === "number" ? input : Date.parse(input);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : "";
}
