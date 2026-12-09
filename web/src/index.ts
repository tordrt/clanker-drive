// Public entry point: the shared drive pages and the backend adapter contract.
// clanker-drive-cloud can import these and supply its own DriveApi implementation.
// Consumers need Tailwind 4 scanning this package's sources and `@clanker-drive/web/theme.css`.

export type {
  ActivityEntry,
  ActivityResult,
  DriveApi,
  DriveInfo,
  FileList,
  FileMeta,
  FileRecord,
  HistoryResult,
  SearchHit,
  SearchResult,
  StorageKind,
  VersionSummary,
} from "./api/types.ts";
export { ApiError } from "./api/types.ts";
export { createHttpDriveApi, type DriveHealth, type HttpDriveApi, type HttpDriveApiOptions } from "./api/http.ts";
export { DriveUiProvider, useDriveHrefs, useDriveUi, type DriveUiConfig } from "./api/context.tsx";

export { default as BrowserPage, type BrowserPageProps } from "./pages/Browser.tsx";
export { default as FilePage } from "./pages/File.tsx";
export { default as ActivityPage } from "./pages/Activity.tsx";

export * from "./components/ui.tsx";
export { diffLines, type DiffLine } from "./lib/diff.ts";
export { formatBytes, fullTime, timeAgo } from "./lib/format.ts";
