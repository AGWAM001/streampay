// Mirrors indexer/src/webhooks/ssrf.ts posture for browser-side fetching.

export interface SsrfCheckResult {
  safe: boolean;
  reason?: string;
  resolvedIp?: string;
}

export function parseIpv4(ip: string): [number, number, number, number] | null {
  const trimmed = ip.trim();
  if (!trimmed) return null;
  if (/^(?:0x[0-9a-f]+|0[0-7]+|[0-9]+)$/i.test(trimmed)) {
    const num = trimmed.startsWith("0x") || trimmed.startsWith("0X")
      ? parseInt(trimmed, 16)
      : trimmed.startsWith("0") && trimmed.length > 1 && !/[89]/.test(trimmed)
        ? parseInt(trimmed, 8)
        : parseInt(trimmed, 10);
    if (!Number.isNaN(num) && num >= 0 && num <= 0xffffffff) {
      return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff];
    }
    return null;
  }
  const parts = trimmed.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const vals: number[] = [];
  for (const p of parts) {
    if (!p) return null;
    let v: number;
    if (/^0x[0-9a-f]+$/i.test(p)) v = parseInt(p, 16);
    else if (/^0[0-7]+$/.test(p)) v = parseInt(p, 8);
    else if (/^[0-9]+$/.test(p)) v = parseInt(p, 10);
    else return null;
    if (Number.isNaN(v) || v < 0) return null;
    vals.push(v);
  }
  if (vals.length === 4) {
    if (vals.some((v) => v > 255)) return null;
    return [vals[0], vals[1], vals[2], vals[3]];
  } else if (vals.length === 3) {
    if (vals[0] > 255 || vals[1] > 255 || vals[2] > 0xffff) return null;
    return [vals[0], vals[1], (vals[2] >>> 8) & 0xff, vals[2] & 0xff];
  } else if (vals.length === 2) {
    if (vals[0] > 255 || vals[1] > 0xffffff) return null;
    return [vals[0], (vals[1] >>> 16) & 0xff, (vals[1] >>> 8) & 0xff, vals[1] & 0xff];
  } else if (vals.length === 1) {
    if (vals[0] > 0xffffffff) return null;
    return [(vals[0] >>> 24) & 0xff, (vals[0] >>> 16) & 0xff, (vals[0] >>> 8) & 0xff, vals[0] & 0xff];
  }
  return null;
}

export function parseIpv6(ip: string): number[] | null {
  let clean = ip.toLowerCase().trim();
  const zoneIndex = clean.indexOf("%");
  if (zoneIndex !== -1) clean = clean.slice(0, zoneIndex);
  if (clean.startsWith("[") && clean.endsWith("]")) clean = clean.slice(1, -1);
  const lastColon = clean.lastIndexOf(":");
  if (lastColon !== -1) {
    const afterLastColon = clean.slice(lastColon + 1);
    if (afterLastColon.includes(".")) {
      const v4Parts = parseIpv4(afterLastColon);
      if (!v4Parts) return null;
      clean =
        clean.slice(0, lastColon) +
        ":" +
        ((v4Parts[0] << 8) | v4Parts[1]).toString(16) +
        ":" +
        ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
    }
  }
  const parts = clean.split("::");
  if (parts.length > 2) return null;
  let groups: number[] = [];
  if (parts.length === 2) {
    const left = parts[0] ? parts[0].split(":").map((h) => parseInt(h, 16)) : [];
    const right = parts[1] ? parts[1].split(":").map((h) => parseInt(h, 16)) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    groups = clean.split(":").map((h) => parseInt(h, 16));
  }
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

export function isDisallowedIpv4(ip: string): boolean {
  const parts = parseIpv4(ip);
  if (!parts) return true;
  const [b0, b1, b2, b3] = parts;
  if (b0 === 0) return true;
  if (b0 === 127) return true;
  if (b0 === 10) return true;
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
  if (b0 === 192 && b1 === 168) return true;
  if (b0 === 169 && b1 === 254) return true;
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;
  if (b0 === 192 && b1 === 0 && b2 === 0) return true;
  if (b0 === 192 && b1 === 0 && b2 === 2) return true;
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true;
  if (b0 === 198 && b1 === 51 && b2 === 100) return true;
  if (b0 === 203 && b1 === 0 && b2 === 113) return true;
  if (b0 >= 224 && b0 <= 239) return true;
  if (b0 >= 240) return true;
  if (b0 === 255 && b1 === 255 && b2 === 255 && b3 === 255) return true;
  return false;
}

export function isDisallowedIpv6(ip: string): boolean {
  const groups = parseIpv6(ip);
  if (!groups) return true;
  if (groups.every((g) => g === 0)) return true;
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xff00) === 0xff00) return true;
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    const b0 = (groups[6] >> 8) & 0xff;
    const b1 = groups[6] & 0xff;
    const b2 = (groups[7] >> 8) & 0xff;
    const b3 = groups[7] & 0xff;
    return isDisallowedIpv4(`${b0}.${b1}.${b2}.${b3}`);
  }
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && !(groups[6] === 0 && groups[7] === 1)) {
    const b0 = (groups[6] >> 8) & 0xff;
    const b1 = groups[6] & 0xff;
    const b2 = (groups[7] >> 8) & 0xff;
    const b3 = groups[7] & 0xff;
    return isDisallowedIpv4(`${b0}.${b1}.${b2}.${b3}`);
  }
  if (groups[0] === 0x2002) {
    const b0 = (groups[1] >> 8) & 0xff;
    const b1 = groups[1] & 0xff;
    const b2 = (groups[2] >> 8) & 0xff;
    const b3 = groups[2] & 0xff;
    return isDisallowedIpv4(`${b0}.${b1}.${b2}.${b3}`);
  }
  return false;
}

export function validateUrlSync(urlString: string): SsrfCheckResult {
  if (!urlString || typeof urlString !== "string") return { safe: false, reason: "Empty or invalid URL" };
  let parsed: URL;
  try { parsed = new URL(urlString); } catch { return { safe: false, reason: "Malformed URL" }; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { safe: false, reason: `Disallowed protocol: ${parsed.protocol}` };
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === "metadata.google.internal" ||
    hostname === "metadata" ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) return { safe: false, reason: `Forbidden cloud metadata or internal hostname: ${hostname}` };
  const cleanHost = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  // IPv4 literal
  if (parseIpv4(cleanHost) !== null) {
    if (isDisallowedIpv4(cleanHost)) return { safe: false, reason: `Disallowed private or reserved IPv4: ${cleanHost}` };
    return { safe: true, resolvedIp: cleanHost };
  }
  if (parseIpv6(cleanHost) !== null) {
    if (isDisallowedIpv6(cleanHost)) return { safe: false, reason: `Disallowed private or reserved IPv6: ${cleanHost}` };
    return { safe: true, resolvedIp: cleanHost };
  }
  // For domain names, cannot resolve DNS in browser; treat as safe subject to HTTPS enforcement by callers.
  return { safe: true };
}

export async function validateUrl(urlString: string): Promise<SsrfCheckResult> {
  return validateUrlSync(urlString);
}
