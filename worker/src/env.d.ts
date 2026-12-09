import type { ClankerDriveDO } from "./drive-do.ts";

export interface Env {
  DRIVE: DurableObjectNamespace<ClankerDriveDO>;
  ASSETS?: Fetcher;
  DRIVE_BUCKET?: R2Bucket;
  BACKUP_BUCKET?: R2Bucket;
  CLANKER_DRIVE_TOKENS?: string;
  // Optional sign-in pinning for custom domains (default: the request's own origin / host):
  CLANKER_DRIVE_ORIGIN?: string;
  CLANKER_DRIVE_RP_ID?: string;
  CLANKER_DRIVE_LOCATION_HINT?: string;
  CLANKER_DRIVE_INLINE_MAX_BYTES?: string;
  CLANKER_DRIVE_MAX_FILE_BYTES?: string;
  CLANKER_DRIVE_PRESSURE_BYTES?: string;
  CLANKER_DRIVE_VERSION_MAX_AGE_DAYS?: string;
  CLANKER_DRIVE_VERSION_MIN_KEEP?: string;
  CLANKER_DRIVE_VERSION_MAX_KEEP?: string;
  CLANKER_DRIVE_VERSION_OFFLOAD_MIN_BYTES?: string;
  CLANKER_DRIVE_ALLOW_SHORT_GC_GRACE?: string;
  // Optional R2 S3 API credentials for direct presigned/multipart transfers (> 95 MiB, up to 50 GiB+):
  CLANKER_DRIVE_R2_ACCOUNT_ID?: string;
  CLANKER_DRIVE_R2_BUCKET_NAME?: string;
  CLANKER_DRIVE_R2_ACCESS_KEY_ID?: string;
  CLANKER_DRIVE_R2_SECRET_ACCESS_KEY?: string;
  CLANKER_DRIVE_R2_ENDPOINT?: string;
  // Optional direct/multipart tuning overrides:
  CLANKER_DRIVE_DIRECT_UPLOAD_THRESHOLD_BYTES?: string;
  CLANKER_DRIVE_MULTIPART_THRESHOLD_BYTES?: string;
  CLANKER_DRIVE_MULTIPART_PART_SIZE_BYTES?: string;
}
