import type { ClankerDriveDO } from "./drive-do.ts";

export interface Env {
  DRIVE: DurableObjectNamespace<ClankerDriveDO>;
  ASSETS?: Fetcher;
  DRIVE_BUCKET?: R2Bucket;
  BACKUP_BUCKET?: R2Bucket;
  CLANKER_DRIVE_TOKENS?: string;
  CLANKER_DRIVE_LOCATION_HINT?: string;
  CLANKER_DRIVE_INLINE_MAX_BYTES?: string;
  CLANKER_DRIVE_MAX_FILE_BYTES?: string;
  CLANKER_DRIVE_PRESSURE_BYTES?: string;
  CLANKER_DRIVE_ALLOW_SHORT_GC_GRACE?: string;
}
