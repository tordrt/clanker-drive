import type { ClankerDriveDO } from "./drive-do.ts";

export interface Env {
  DRIVE: DurableObjectNamespace<ClankerDriveDO>;
  ASSETS?: Fetcher;
  BACKUP_BUCKET?: R2Bucket;
  CLANKER_DRIVE_TOKENS?: string;
  CLANKER_DRIVE_LOCATION_HINT?: string;
}
