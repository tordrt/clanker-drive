// Zero-dependency AWS SigV4 presigner and S3 API client for Cloudflare R2.
// Pure Web Crypto (crypto.subtle) — works in both workerd and Node.js 20+.

import type { Env } from "./env.d.ts";
import { bytesToHex } from "./auth.ts";

export interface R2S3Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  customEndpoint: boolean;
}

export interface PresignedRequest {
  url: string;
  method: "GET" | "PUT";
  headers: Record<string, string>;
  expires_at: string;
}

export interface S3HeadResult {
  exists: boolean;
  size?: number;
  checksumSha256?: string; // base64 if present
  etag?: string;
}

export interface CompletedPartInput {
  partNumber: number;
  etag: string;
  checksumSha256: string; // base64
}

export function resolveR2S3Config(env: Env): R2S3Config | null {
  const accessKeyId = env.CLANKER_DRIVE_R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.CLANKER_DRIVE_R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.CLANKER_DRIVE_R2_BUCKET_NAME?.trim();
  const customEndpointRaw = env.CLANKER_DRIVE_R2_ENDPOINT?.trim();
  const accountId = env.CLANKER_DRIVE_R2_ACCOUNT_ID?.trim();

  if (!accessKeyId || !secretAccessKey || !bucket) {
    return null;
  }
  let endpoint: string;
  let customEndpoint = false;
  if (customEndpointRaw) {
    let parsed: URL;
    try {
      parsed = new URL(customEndpointRaw);
    } catch {
      return null;
    }
    const isLoopback =
      parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      return null;
    }
    endpoint = customEndpointRaw.replace(/\/+$/, "");
    customEndpoint = true;
  } else if (accountId) {
    if (!/^[a-zA-Z0-9-]+$/.test(accountId)) {
      return null;
    }
    endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  } else {
    return null;
  }

  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region: "auto",
    customEndpoint,
  };
}

const enc = new TextEncoder();

export function awsUriEncode(str: string, encodeSlash = true): string {
  const bytes = enc.encode(str);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const isUnreserved =
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x2d || // -
      b === 0x5f || // _
      b === 0x2e || // .
      b === 0x7e; // ~
    if (isUnreserved || (!encodeSlash && b === 0x2f)) {
      out += String.fromCharCode(b);
    } else {
      out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

async function hmacSha256(key: Uint8Array, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(data)));
}

async function sha256HexBytes(data: string | Uint8Array): Promise<string> {
  const buf = typeof data === "string" ? enc.encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return bytesToHex(new Uint8Array(digest));
}

async function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service = "s3",
): Promise<Uint8Array> {
  const kDate = await hmacSha256(enc.encode("AWS4" + secretAccessKey), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function formatAmzDate(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

function canonicalQueryString(params: [string, string][]): string {
  return params
    .map(([k, v]) => [awsUriEncode(k, true), awsUriEncode(v, true)] as [string, string])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

function buildObjectUrl(cfg: R2S3Config, key: string): { baseUrl: URL; canonicalPath: string } {
  const ep = new URL(cfg.endpoint);
  const prefix = ep.pathname.replace(/\/+$/, "");
  const encodedBucket = awsUriEncode(cfg.bucket, true);
  const encodedKey = awsUriEncode(key, false);
  const canonicalPath = `${prefix}/${encodedBucket}/${encodedKey}`;
  const baseUrl = new URL(ep.origin + canonicalPath);
  return { baseUrl, canonicalPath };
}

export async function presignS3Request(
  cfg: R2S3Config,
  opts: {
    method: "GET" | "PUT";
    key: string;
    query?: [string, string][];
    headers?: Record<string, string>;
    expiresSeconds?: number;
    now?: Date;
  },
): Promise<PresignedRequest> {
  const now = opts.now ?? new Date();
  const expiresSeconds = Math.max(1, Math.min(604800, Math.floor(opts.expiresSeconds ?? 900)));
  const { amzDate, dateStamp } = formatAmzDate(now);
  const { baseUrl, canonicalPath } = buildObjectUrl(cfg, opts.key);

  const headerMap = new Map<string, { orig: string; val: string }>();
  headerMap.set("host", { orig: "Host", val: baseUrl.host });
  const clientHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    const lower = k.toLowerCase();
    const normalized = v.trim().replace(/[ \t]+/g, " ");
    headerMap.set(lower, { orig: k, val: normalized });
    if (lower !== "host") {
      clientHeaders[k] = normalized;
    }
  }

  const sortedHeaderKeys = Array.from(headerMap.keys()).sort();
  const signedHeaders = sortedHeaderKeys.join(";");
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap.get(k)!.val}\n`).join("");

  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const queryParams: [string, string][] = [
    ...(opts.query ?? []),
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${cfg.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ];

  const cqs = canonicalQueryString(queryParams);
  const canonicalRequest = [
    opts.method,
    canonicalPath,
    cqs,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256HexBytes(canonicalRequest),
  ].join("\n");

  const signingKey = await deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region);
  const signature = bytesToHex(await hmacSha256(signingKey, stringToSign));

  const finalUrl = `${baseUrl.origin}${canonicalPath}?${cqs}&X-Amz-Signature=${signature}`;
  const expiresAt = new Date(now.getTime() + expiresSeconds * 1000).toISOString();
  return {
    url: finalUrl,
    method: opts.method,
    headers: clientHeaders,
    expires_at: expiresAt,
  };
}

export async function presignPutObject(
  cfg: R2S3Config,
  opts: {
    key: string;
    contentLength: number;
    contentType: string;
    sha256Base64: string;
    expiresSeconds?: number;
    now?: Date;
  },
): Promise<PresignedRequest> {
  return presignS3Request(cfg, {
    method: "PUT",
    key: opts.key,
    headers: {
      "Content-Length": String(opts.contentLength),
      "Content-Type": opts.contentType,
      "x-amz-checksum-sha256": opts.sha256Base64,
    },
    expiresSeconds: opts.expiresSeconds ?? 900,
    now: opts.now,
  });
}

export async function presignUploadPart(
  cfg: R2S3Config,
  opts: {
    key: string;
    uploadId: string;
    partNumber: number;
    contentLength: number;
    sha256Base64: string;
    expiresSeconds?: number;
    now?: Date;
  },
): Promise<PresignedRequest> {
  return presignS3Request(cfg, {
    method: "PUT",
    key: opts.key,
    query: [
      ["partNumber", String(opts.partNumber)],
      ["uploadId", opts.uploadId],
    ],
    headers: {
      "Content-Length": String(opts.contentLength),
      "x-amz-checksum-sha256": opts.sha256Base64,
    },
    expiresSeconds: opts.expiresSeconds ?? 1800,
    now: opts.now,
  });
}

export async function presignGetObject(
  cfg: R2S3Config,
  opts: {
    key: string;
    expiresSeconds?: number;
    now?: Date;
  },
): Promise<PresignedRequest> {
  // Sign ONLY 'host' so clients can send Range headers freely for resumable downloads.
  return presignS3Request(cfg, {
    method: "GET",
    key: opts.key,
    expiresSeconds: opts.expiresSeconds ?? 900,
    now: opts.now,
  });
}

export async function signedS3Fetch(
  cfg: R2S3Config,
  opts: {
    method: "HEAD" | "GET" | "POST" | "PUT" | "DELETE";
    key: string;
    query?: [string, string][];
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    now?: Date;
  },
): Promise<Response> {
  const now = opts.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const { baseUrl, canonicalPath } = buildObjectUrl(cfg, opts.key);

  const bodyBytes =
    opts.body === undefined
      ? new Uint8Array(0)
      : typeof opts.body === "string"
        ? enc.encode(opts.body)
        : opts.body;
  const payloadHash = await sha256HexBytes(bodyBytes);

  const headerMap = new Map<string, string>();
  headerMap.set("host", baseUrl.host);
  headerMap.set("x-amz-content-sha256", payloadHash);
  headerMap.set("x-amz-date", amzDate);
  const reqHeaders = new Headers();
  reqHeaders.set("x-amz-content-sha256", payloadHash);
  reqHeaders.set("x-amz-date", amzDate);
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    const normalized = v.trim().replace(/[ \t]+/g, " ");
    headerMap.set(k.toLowerCase(), normalized);
    reqHeaders.set(k, normalized);
  }

  const sortedHeaderKeys = Array.from(headerMap.keys()).sort();
  const signedHeaders = sortedHeaderKeys.join(";");
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap.get(k)!}\n`).join("");

  const cqs = canonicalQueryString(opts.query ?? []);
  const canonicalRequest = [
    opts.method,
    canonicalPath,
    cqs,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256HexBytes(canonicalRequest),
  ].join("\n");

  const signingKey = await deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region);
  const signature = bytesToHex(await hmacSha256(signingKey, stringToSign));

  reqHeaders.set(
    "Authorization",
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );

  const finalUrl = cqs ? `${baseUrl.origin}${canonicalPath}?${cqs}` : `${baseUrl.origin}${canonicalPath}`;
  return fetch(finalUrl, {
    method: opts.method,
    headers: reqHeaders,
    body: opts.method === "HEAD" || opts.method === "GET" || opts.method === "DELETE" ? undefined : bodyBytes,
  });
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export async function s3HeadObject(cfg: R2S3Config, key: string): Promise<S3HeadResult> {
  const resp = await signedS3Fetch(cfg, {
    method: "HEAD",
    key,
    headers: { "x-amz-checksum-mode": "ENABLED" },
  });
  if (resp.status === 404) {
    return { exists: false };
  }
  if (!resp.ok) {
    throw new Error(`S3 HeadObject failed (${resp.status})`);
  }
  const cl = resp.headers.get("Content-Length");
  const size = cl !== null && /^\d+$/.test(cl.trim()) ? Number(cl.trim()) : undefined;
  const checksumSha256 = resp.headers.get("x-amz-checksum-sha256")?.trim() || undefined;
  const etag = resp.headers.get("ETag")?.trim() || undefined;
  return { exists: true, size, checksumSha256, etag };
}

export async function s3CreateMultipartUpload(
  cfg: R2S3Config,
  opts: { key: string; contentType: string },
): Promise<{ uploadId: string }> {
  const resp = await signedS3Fetch(cfg, {
    method: "POST",
    key: opts.key,
    query: [["uploads", ""]],
    headers: {
      "Content-Type": opts.contentType,
      "x-amz-checksum-algorithm": "SHA256",
    },
  });
  const xml = await resp.text();
  if (!resp.ok) {
    throw new Error(`S3 CreateMultipartUpload failed (${resp.status}): ${xml.slice(0, 300)}`);
  }
  const m = /<UploadId>([^<]+)<\/UploadId>/.exec(xml);
  if (!m || !m[1]) {
    throw new Error(`S3 CreateMultipartUpload response missing UploadId: ${xml.slice(0, 300)}`);
  }
  return { uploadId: m[1].trim() };
}

function extractS3ErrorCode(xml: string): string | null {
  const m = /<Code>([A-Za-z0-9._-]+)<\/Code>/.exec(xml);
  return m && m[1] ? m[1] : null;
}

export async function s3CompleteMultipartUpload(
  cfg: R2S3Config,
  opts: { key: string; uploadId: string; parts: CompletedPartInput[] },
): Promise<{ etag?: string }> {
  const sorted = [...opts.parts].sort((a, b) => a.partNumber - b.partNumber);
  const partsXml = sorted
    .map(
      (p) =>
        `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag><ChecksumSHA256>${escapeXml(p.checksumSha256)}</ChecksumSHA256></Part>`,
    )
    .join("");
  const body = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;
  const resp = await signedS3Fetch(cfg, {
    method: "POST",
    key: opts.key,
    query: [["uploadId", opts.uploadId]],
    headers: { "Content-Type": "application/xml" },
    body,
  });
  const xml = await resp.text();
  if (!resp.ok || /<Error[\s>]/.test(xml)) {
    const code = extractS3ErrorCode(xml);
    throw new Error(
      code
        ? `S3 CompleteMultipartUpload failed (${resp.status}): ${code}`
        : `S3 CompleteMultipartUpload failed (${resp.status})`,
    );
  }
  const etagMatch = /<ETag>([^<]+)<\/ETag>/.exec(xml);
  if (!etagMatch || !etagMatch[1]) {
    throw new Error(`S3 CompleteMultipartUpload response missing ETag (${resp.status})`);
  }
  return { etag: etagMatch[1].trim() };
}

export async function s3AbortMultipartUpload(
  cfg: R2S3Config,
  opts: { key: string; uploadId: string },
): Promise<void> {
  const resp = await signedS3Fetch(cfg, {
    method: "DELETE",
    key: opts.key,
    query: [["uploadId", opts.uploadId]],
  });
  if (resp.status === 204 || resp.status === 200 || resp.status === 404) {
    return;
  }
  const text = await resp.text().catch(() => "");
  if (text.includes("NoSuchUpload")) {
    return;
  }
  throw new Error(`S3 AbortMultipartUpload failed (${resp.status}): ${text.slice(0, 300)}`);
}
