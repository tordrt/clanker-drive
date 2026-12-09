import { createContext, useContext, type ReactNode } from "react";
import type { DriveApi } from "./types.ts";

export interface DriveUiConfig {
  api: DriveApi;
  /** Router path the drive pages are mounted under, without a trailing slash ("" or "/drives/abc"). */
  basePath: string;
  /** Shown in breadcrumbs and page titles. */
  driveName: string;
  /** False hides restore. Resolve DriveApi.canWrite() before rendering, or pass it here directly. */
  canWrite: boolean;
}

const Ctx = createContext<DriveUiConfig | null>(null);

export function DriveUiProvider({ children, ...config }: DriveUiConfig & { children: ReactNode }) {
  return <Ctx.Provider value={config}>{children}</Ctx.Provider>;
}

export function useDriveUi(): DriveUiConfig {
  const v = useContext(Ctx);
  if (!v) throw new Error("useDriveUi must be used inside <DriveUiProvider>");
  return v;
}

/** Links between the shared pages, relative to the configured basePath. */
export function useDriveHrefs() {
  const { basePath } = useDriveUi();
  const root = basePath || "/";
  return {
    root,
    dir: (dir: string) => (dir ? `${root}?dir=${encodeURIComponent(dir)}` : root),
    search: (q: string) => `${root}?q=${encodeURIComponent(q)}`,
    file: (path: string, opts?: { history?: boolean; seq?: number }) =>
      `${basePath}/file?path=${encodeURIComponent(path)}${opts?.history ? "&history=1" : ""}${opts?.seq ? `&v=${opts.seq}` : ""}`,
    activity: () => `${basePath}/activity`,
  };
}
