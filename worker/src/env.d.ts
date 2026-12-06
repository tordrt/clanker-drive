// Worker bindings (see wrangler.toml).
interface Env {
  KB: DurableObjectNamespace<import("./kb-do.ts").KnowledgeBaseDO>;
  /** JSON token map — set with `wrangler secret put KB_TOKENS`. */
  KB_TOKENS?: string;
  /** Optional Durable Object locationHint (e.g. "enam", "weur", "apac"). */
  KB_LOCATION_HINT?: string;
  /** Optional R2 bucket for nightly NDJSON backups. */
  BACKUP_BUCKET?: R2Bucket;
}
