/**
 * Runtime-agnostic trusted-proxy peer IP verification, spoofed internal-bypass
 * detection, and cache-busting query parameter stripping.
 *
 * Pure TypeScript (zero NestJS / Node `net` imports) so it runs identically in
 * Bun, Node.js, Deno, and Edge/Cloudflare Workers.
 */

import { isIpInCidr, normalizeIpAddress } from './ip-cidr';

export { isIpInCidr, normalizeIpAddress } from './ip-cidr';

export type RequestHeadersLike =
  | Record<string, string | string[] | undefined>
  | { get(name: string): string | null };

export interface TrustedIpRequestLike {
  headers?: RequestHeadersLike;
  ip?: string;
  socket?: { remoteAddress?: string };
  raw?: { socket?: { remoteAddress?: string } };
}

export interface TrustedProxyOptions {
  /** Additional trusted proxy IP addresses or CIDR ranges (IPv4 or IPv6). */
  trustedCidrs?: readonly string[];
  /** Include loopback and RFC1918 private ranges by default (default: `true`). */
  includeDefaultPrivateRanges?: boolean;
}

export interface SpoofedBypassOptions extends TrustedProxyOptions {
  /** Header names representing internal bypass signals. */
  bypassHeaderNames?: readonly string[];
}

/** Default loopback + RFC1918 trusted peer ranges. */
export const DEFAULT_TRUSTED_CIDRS: readonly string[] = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::1/128',
];

/** Default anonymous cache-busting query parameters stripped from cache keys. */
export const DEFAULT_CACHE_BUSTING_PARAMS: readonly string[] = [
  '_t',
  't',
  '_rsc',
  'skipCache',
];

/** Default header names treated as privileged internal bypass claims. */
export const DEFAULT_BYPASS_HEADER_NAMES: readonly string[] = [
  'x-internal-bypass',
  'x-skip-rate-limit',
  'x-internal-request',
];

const FORWARDING_HEADER_NAMES: readonly string[] = [
  'cf-connecting-ip',
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
];

function getEffectiveCidrs(options?: TrustedProxyOptions): readonly string[] {
  const includeDefaults = options?.includeDefaultPrivateRanges ?? true;
  const custom = options?.trustedCidrs ?? [];
  if (!includeDefaults) return custom;
  if (custom.length === 0) return DEFAULT_TRUSTED_CIDRS;
  return [...DEFAULT_TRUSTED_CIDRS, ...custom];
}

/**
 * Verifies whether a socket peer IP belongs to loopback, RFC1918, or configured trusted CIDRs.
 */
export function isTrustedPeerIp(rawIp?: string, options?: TrustedProxyOptions): boolean {
  if (!rawIp || typeof rawIp !== 'string') return false;
  const cidrs = getEffectiveCidrs(options);
  return cidrs.some((cidr) => isIpInCidr(rawIp, cidr));
}

function getHeaderValue(
  headers: RequestHeadersLike | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(n: string): string | null }).get(name);
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
  }
  return undefined;
}

function getSocketPeerIp(req: TrustedIpRequestLike): string | undefined {
  const direct = req.socket?.remoteAddress?.trim();
  if (direct) return direct;
  const raw = req.raw?.socket?.remoteAddress?.trim();
  return raw || undefined;
}

function extractFirstValidForwardedIp(headers: RequestHeadersLike | undefined): string | null {
  const raw = getHeaderValue(headers, 'x-forwarded-for');
  if (!raw) return null;
  for (const entry of raw.split(',')) {
    const normalized = normalizeIpAddress(entry);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Safely resolves the client IP for rate limiting.
 *
 * Only trusts `CF-Connecting-IP` or `X-Forwarded-For` when the direct socket peer
 * (or fallback `req.ip` when no socket is available) is verified as a trusted proxy.
 * Direct untrusted callers spoofing forwarding headers receive their real socket peer IP.
 */
export function resolveTrustedClientIp(
  req: TrustedIpRequestLike,
  options?: TrustedProxyOptions,
): string {
  const socketPeerIp = getSocketPeerIp(req);
  const reqIp = req.ip?.trim() || undefined;
  const peerIp = socketPeerIp ?? reqIp;

  if (peerIp && isTrustedPeerIp(peerIp, options)) {
    const cfConnectingIp = getHeaderValue(req.headers, 'cf-connecting-ip');
    const normalizedCf = normalizeIpAddress(cfConnectingIp);
    if (normalizedCf) {
      return normalizedCf;
    }

    const forwardedIp = extractFirstValidForwardedIp(req.headers);
    if (forwardedIp) {
      return forwardedIp;
    }

    return normalizeIpAddress(reqIp ?? peerIp) ?? 'unknown';
  }

  return normalizeIpAddress(peerIp) ?? 'unknown';
}

/**
 * Returns `true` ONLY when a request originates directly from a trusted internal peer
 * with NO forwarding headers and NO mismatched untrusted `req.ip`.
 */
export function isTrustedInternalRequest(
  req: TrustedIpRequestLike,
  options?: TrustedProxyOptions,
): boolean {
  for (const header of FORWARDING_HEADER_NAMES) {
    if (getHeaderValue(req.headers, header)) {
      return false;
    }
  }

  const socketPeerIp = getSocketPeerIp(req);
  const reqIp = req.ip?.trim() || undefined;
  const candidates = [socketPeerIp, reqIp].filter((ip): ip is string => Boolean(ip));

  if (candidates.length === 0) {
    return false;
  }

  return candidates.every((ip) => isTrustedPeerIp(ip, options));
}

/**
 * Detects spoofed internal bypass headers sent either through a proxy
 * (forwarding headers present) or from an untrusted/mismatched peer IP.
 */
export function isSpoofedInternalBypass(
  req: TrustedIpRequestLike,
  options?: SpoofedBypassOptions,
): boolean {
  const headerNames = options?.bypassHeaderNames ?? DEFAULT_BYPASS_HEADER_NAMES;
  const claimsBypass = headerNames.some((name) => getHeaderValue(req.headers, name) !== undefined);
  if (!claimsBypass) {
    return false;
  }
  return !isTrustedInternalRequest(req, options);
}

/**
 * Strips cache-busting noise parameters (default: `_t`, `t`, `_rsc`, `skipCache`)
 * from a URL string while preserving path, hash fragments, and raw encoding of kept parameters.
 */
export function stripCacheBustingParams(
  url: string,
  params: readonly string[] = DEFAULT_CACHE_BUSTING_PARAMS,
): string {
  if (!url) return url;

  const hashIdx = url.indexOf('#');
  const hash = hashIdx === -1 ? '' : url.slice(hashIdx);
  const withoutHash = hashIdx === -1 ? url : url.slice(0, hashIdx);

  const queryIdx = withoutHash.indexOf('?');
  if (queryIdx === -1) return url;

  const basePath = withoutHash.slice(0, queryIdx);
  const rawSearch = withoutHash.slice(queryIdx + 1);
  const noiseSet = new Set(params);

  const keptSegments = rawSearch.split('&').filter((segment) => {
    if (!segment) return false;
    const eqIdx = segment.indexOf('=');
    const rawKey = eqIdx === -1 ? segment : segment.slice(0, eqIdx);
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey);
    } catch {
      // Preserve raw key when malformed percent-encoding is encountered.
    }
    return !noiseSet.has(decodedKey);
  });

  const base = keptSegments.length > 0 ? `${basePath}?${keptSegments.join('&')}` : basePath;
  return `${base}${hash}`;
}

/**
 * Returns a shallow copy of a parsed query object without cache-busting noise parameters.
 */
export function stripCacheBustingQuery(
  query: Record<string, unknown>,
  params: readonly string[] = DEFAULT_CACHE_BUSTING_PARAMS,
): Record<string, unknown> {
  const noiseSet = new Set(params);
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(query)) {
    if (!noiseSet.has(key)) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}
