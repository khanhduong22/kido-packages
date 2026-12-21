/**
 * Origin-owned CDN cache header helpers (Cloudflare bypass_by_default compatible).
 *
 * Emits `Cloudflare-CDN-Cache-Control` and `CDN-Cache-Control` directives while
 * defaulting browser `max-age=0` so shared edges serve cached responses without
 * pinning stale copies in individual browsers.
 */

/** Header map type emitted by CDN cache helpers. */
export type CdnHeaderMap = Record<string, string>;

/** Minimal response writer compatible with Web Fetch `Response`, Node `ServerResponse`, Express, and Fastify. */
export interface HeaderWritableResponse {
  status?: number;
  statusCode?: number;
  headers?: {
    has(name: string): boolean;
    get(name: string): string | null;
    set(name: string, value: string): void;
  };
  getHeader?: (name: string) => unknown;
  setHeader?: (name: string, value: string) => void;
  header?: (name: string, value: string) => void;
}

/** Fully private no-store headers for both browsers and shared CDNs. */
export const PRIVATE_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
  Pragma: 'no-cache',
} as const satisfies CdnHeaderMap;

/** Edge-only no-store headers that leave browser `Cache-Control` untouched. */
export const PRIVATE_CDN_HEADERS = {
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
} as const satisfies CdnHeaderMap;

export interface EdgeCacheHeaderOptions {
  /** Edge stale-while-revalidate window in seconds (default: 0, disabled). */
  swrSeconds?: number;
  /** Maximum cap applied to `swrSeconds` when specified. */
  maxSwrSeconds?: number;
  /** Browser `Cache-Control` `max-age` in seconds (default: 0). */
  browserMaxAgeSeconds?: number;
  /** When `false`, leaves browser `Cache-Control` untouched and emits only CDN headers (default: true). */
  emitBrowserCacheControl?: boolean;
}

function normalizeSeconds(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Formats a CDN cache-control directive value (`public, s-maxage=...`).
 */
export function formatEdgeCacheControl(ttlSeconds: number, swrSeconds = 0): string {
  const ttl = normalizeSeconds(ttlSeconds);
  if (ttl === 0) {
    return 'no-store';
  }
  const swr = normalizeSeconds(swrSeconds);
  return swr > 0
    ? `public, s-maxage=${ttl}, stale-while-revalidate=${swr}`
    : `public, s-maxage=${ttl}`;
}

/**
 * Emits CDN-only headers (`CDN-Cache-Control` and `Cloudflare-CDN-Cache-Control`),
 * leaving browser `Cache-Control` untouched. Fail-closed to `no-store` when TTL <= 0.
 */
export function getCdnOnlyHeaders(ttlSeconds: number, swrSeconds = 0): CdnHeaderMap {
  const ttl = normalizeSeconds(ttlSeconds);
  if (ttl === 0) {
    return { ...PRIVATE_CDN_HEADERS };
  }
  const directive = formatEdgeCacheControl(ttl, swrSeconds);
  return {
    'CDN-Cache-Control': directive,
    'Cloudflare-CDN-Cache-Control': directive,
  };
}

/**
 * Emits split browser/edge cache headers.
 * Defaults to browser `max-age=0` so only the CDN retains responses for `ttlSeconds`.
 * Fail-closed to `no-store` when `ttlSeconds <= 0`.
 */
export function getEdgeCacheHeaders(
  ttlSeconds: number,
  options: EdgeCacheHeaderOptions = {},
): CdnHeaderMap {
  const emitBrowser = options.emitBrowserCacheControl ?? true;
  const ttl = normalizeSeconds(ttlSeconds);

  if (ttl === 0) {
    return emitBrowser ? { ...PRIVATE_CACHE_HEADERS } : { ...PRIVATE_CDN_HEADERS };
  }

  let swr = normalizeSeconds(options.swrSeconds ?? 0);
  if (options.maxSwrSeconds !== undefined) {
    swr = Math.min(swr, normalizeSeconds(options.maxSwrSeconds));
  }

  const cdnDirective = formatEdgeCacheControl(ttl, swr);
  if (!emitBrowser) {
    return {
      'CDN-Cache-Control': cdnDirective,
      'Cloudflare-CDN-Cache-Control': cdnDirective,
    };
  }

  const browserMaxAge = normalizeSeconds(options.browserMaxAgeSeconds ?? 0);
  const browserDirective =
    swr > 0
      ? `public, max-age=${browserMaxAge}, s-maxage=${ttl}, stale-while-revalidate=${swr}`
      : `public, max-age=${browserMaxAge}, s-maxage=${ttl}`;

  return {
    'Cache-Control': browserDirective,
    'CDN-Cache-Control': cdnDirective,
    'Cloudflare-CDN-Cache-Control': cdnDirective,
  };
}

/**
 * Reads a response header case-insensitively across Web `Response` and Node-style responses.
 */
export function readResponseHeader(
  response: HeaderWritableResponse,
  name: string,
): string | undefined {
  if (response.headers && typeof response.headers.get === 'function') {
    const value = response.headers.get(name);
    return value === null ? undefined : value;
  }
  if (typeof response.getHeader === 'function') {
    const raw = response.getHeader(name) ?? response.getHeader(name.toLowerCase());
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  }
  return undefined;
}

/**
 * Checks whether a response already defines a header across Web `Response` and Node-style responses.
 */
export function hasResponseHeader(
  response: HeaderWritableResponse,
  name: string,
): boolean {
  if (response.headers && typeof response.headers.has === 'function') {
    return response.headers.has(name);
  }
  return readResponseHeader(response, name) !== undefined;
}

/**
 * Applies a header map onto a Web `Response`, Node `ServerResponse`, Express, or Fastify response.
 */
export function applyHeadersToResponse(
  response: HeaderWritableResponse,
  headers: Readonly<CdnHeaderMap>,
): void {
  const entries = Object.entries(headers);
  if (entries.length === 0) return;

  if (response.headers && typeof response.headers.set === 'function') {
    for (const [key, value] of entries) {
      response.headers.set(key, value);
    }
    return;
  }

  const writer = response.setHeader ?? response.header;
  if (typeof writer !== 'function') return;

  for (const [key, value] of entries) {
    writer.call(response, key, value);
  }
}
