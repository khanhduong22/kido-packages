/**
 * Runtime-agnostic IPv4/IPv6 address normalization and CIDR matching utilities.
 * Zero Node `net` imports so it works identically across Bun, Node.js, Deno, and Edge Workers.
 */

function parseIpv4(raw: string): number | null {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function formatIpv4(num: number): string {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join('.');
}

function parseIpv6(raw: string): bigint | null {
  if (!raw || raw.includes(':::')) return null;

  const doubleColonParts = raw.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const groups: number[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(token);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  let fullGroups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]);
    const right = parseGroups(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    fullGroups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(raw);
    if (!parsed || parsed.length !== 8) return null;
    fullGroups = parsed;
  }

  let value = 0n;
  for (const group of fullGroups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

function formatIpv6(value: bigint): string {
  const groups: number[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(Number((value >> shift) & 0xffffn));
  }

  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(':');
  }

  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
  const tail = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
  return `${head}::${tail}`;
}

interface ParsedIp {
  family: 4 | 6;
  value: number | bigint;
}

function parseCanonicalIp(rawIp: string): ParsedIp | null {
  if (typeof rawIp !== 'string') return null;
  let cleaned = rawIp.trim();
  if (!cleaned) return null;

  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }

  if (cleaned.includes(':')) {
    const zoneIdx = cleaned.indexOf('%');
    if (zoneIdx !== -1) {
      cleaned = cleaned.slice(0, zoneIdx);
    }
    const v6 = parseIpv6(cleaned);
    if (v6 === null) return null;
    if ((v6 >> 32n) === 0xffffn) {
      return { family: 4, value: Number(v6 & 0xffffffffn) >>> 0 };
    }
    return { family: 6, value: v6 };
  }

  const v4 = parseIpv4(cleaned);
  if (v4 === null) return null;
  return { family: 4, value: v4 };
}

/**
 * Normalizes an IPv4 or IPv6 address (unwrapping IPv4-mapped IPv6 `::ffff:x.x.x.x`).
 * Returns `null` for malformed inputs.
 */
export function normalizeIpAddress(rawIp?: string): string | null {
  if (!rawIp) return null;
  const parsed = parseCanonicalIp(rawIp);
  if (!parsed) return null;
  return parsed.family === 4
    ? formatIpv4(parsed.value as number)
    : formatIpv6(parsed.value as bigint);
}

/**
 * Returns `true` if `rawIp` matches the given IP address or CIDR block (IPv4 or IPv6).
 * Invalid IP or CIDR strings fail closed (`false`).
 */
export function isIpInCidr(rawIp: string, cidr: string): boolean {
  const ip = parseCanonicalIp(rawIp);
  if (!ip || typeof cidr !== 'string') return false;

  const trimmedCidr = cidr.trim();
  const slashIdx = trimmedCidr.indexOf('/');
  const baseRaw = slashIdx === -1 ? trimmedCidr : trimmedCidr.slice(0, slashIdx);
  const prefixRaw = slashIdx === -1 ? undefined : trimmedCidr.slice(slashIdx + 1);

  const base = parseCanonicalIp(baseRaw);
  if (!base || base.family !== ip.family) return false;

  const maxPrefix = ip.family === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (prefixRaw !== undefined) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(prefixRaw)) return false;
    prefix = Number(prefixRaw);
    if (prefix < 0 || prefix > maxPrefix) return false;
  }

  if (prefix === 0) return true;

  if (ip.family === 4) {
    const mask = prefix === 32 ? 0xffffffff : (0xffffffff << (32 - prefix)) >>> 0;
    return ((ip.value as number) & mask) === ((base.value as number) & mask);
  }

  const shift = BigInt(128 - prefix);
  return ((ip.value as bigint) >> shift) === ((base.value as bigint) >> shift);
}
