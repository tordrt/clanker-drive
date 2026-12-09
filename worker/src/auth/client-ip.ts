// Who's asking, for rate limits and per-requester caps. Pure functions over strings and a Request, so hosts
// embedding clanker-drive (clanker-drive-cloud) use the same rules: import them from "clanker-drive/auth".

/**
 * The caller's IP, from CF-Connecting-IP only. Cloudflare's edge sets it and a client can't supply it;
 * X-Forwarded-For can be forged, so it is never read. Null when missing (local tools, tests).
 */
export function clientIp(request: Request): string | null {
  return request.headers.get("CF-Connecting-IP")?.trim() || null;
}

/** Expands an IPv6 address to its 8 groups as numbers; null if it isn't one. */
function ipv6Groups(ip: string): number[] | null {
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  const nums = groups.slice(0, 8).map((g) => parseInt(g || "0", 16));
  return nums.length === 8 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? nums : null;
}

/**
 * A rate-limit key for an IP: the IPv4 address, or the IPv6 /64 (one host usually owns a whole /64, so
 * keying by address would let it rotate freely). prefixBits 56 gives the coarser key for a whole delegation.
 */
export function clientKey(ip: string | null | undefined, prefixBits: 64 | 56 = 64): string {
  if (!ip) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip.slice(0, 64);
  const g = ipv6Groups(ip);
  if (!g) return `bad:${ip.slice(0, 64)}`;
  const kept = prefixBits === 64 ? g.slice(0, 4) : [...g.slice(0, 3), g[3] & 0xff00];
  return `${kept.map((n) => n.toString(16)).join(":")}::/${prefixBits}`;
}

/** Whether a clientKey(ip) key is an IPv6 network (where the /56 is wider than the /64). */
export function isIpv6Key(key: string): boolean {
  return key.endsWith("::/64");
}

/** A coarse, non-identifying prefix to show in a session list: IPv4 /24 or IPv6 /64. Null if unknown. */
export function ipDisplayPrefix(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const key = clientKey(ip);
  if (key === "unknown" || key.startsWith("bad:")) return null;
  return key.includes(":") ? key : key.split(".").slice(0, 3).join(".");
}
