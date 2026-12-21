/**
 * Pure route-template compilation, privacy regex builders, and request helpers
 * shared by `CdnEdgeCachePolicy`.
 */

import type { CdnHeaderMap } from './headers';

/** Freshness and query-key contract for a single CDN cache tier. */
export interface CdnCacheTierPolicy {
  /** Human-readable tier identifier used in telemetry and tests. */
  name: string;
  /** Edge TTL in seconds. */
  ttlSeconds: number;
  /** Optional `stale-while-revalidate` window in seconds (default: 0). */
  swrSeconds?: number;
  /**
   * Allowlisted query parameter keys that this tier actually consumes.
   * Any parameter outside this list makes the response uncacheable at the edge,
   * preventing query-string cache-key poisoning. Defaults to `[]` (no params allowed).
   */
  allowedQueryKeys?: readonly string[];
}

/** Route matchers associated with a cache tier policy. */
export interface CdnCacheTierRule {
  policy: CdnCacheTierPolicy;
  /** Exact pathnames (trailing slashes are normalized). */
  exactPaths?: readonly string[];
  /** Path prefixes matched via `startsWith` (normalized). */
  pathPrefixes?: readonly string[];
  /**
   * Route templates supporting `[param]`, `:param` single-segment wildcards,
   * and optional trailing `/*` subtree wildcards.
   */
  routeTemplates?: readonly string[];
}

/** Minimal request surface accepted by `CdnEdgeCachePolicy`. */
export interface EdgeCacheRequestLike {
  method: string;
  url: string | URL;
  headers?:
    | Record<string, string | string[] | undefined>
    | { get(name: string): string | null };
}

/** Privacy evaluation outcome for a request/response pair. */
export type CdnCacheDecisionReason =
  | 'matched'
  | 'existing-header'
  | 'private-response'
  | 'set-cookie'
  | 'private-request-header'
  | 'session-cookie'
  | 'method-not-cacheable'
  | 'status-not-200'
  | 'private-path'
  | 'uncacheable-query'
  | 'disallowed-query-param'
  | 'unmatched-route'
  | 'non-positive-ttl';

/** Result returned by `evaluateHeaders`. */
export interface CdnCacheEvaluation {
  cacheable: boolean;
  policy: CdnCacheTierPolicy | null;
  reason: CdnCacheDecisionReason;
  headers: CdnHeaderMap;
}

/** Configuration for `CdnEdgeCachePolicy`. */
export interface CdnEdgeCachePolicyConfig {
  /** Ordered tier rules. First match wins. Unmatched routes fail closed. */
  tiers: readonly CdnCacheTierRule[];
  /**
   * Path segments that always bypass edge caching regardless of tier match.
   * Defaults to `DEFAULT_PRIVATE_SEGMENTS`; pass `[]` to disable defaults.
   */
  privateSegments?: readonly string[];
  /** Optional locale path prefixes (e.g. `['en', 'fr']`) stripped before route matching. */
  localePrefixes?: readonly string[];
  /**
   * Query keys that force bypass (default: `['_rsc']`).
   * Pass `[]` to disable defaults.
   */
  uncacheableQueryKeys?: readonly string[];
  /** Optional map of query key -> values that force bypass (e.g. `{ view: ['live'] }`). */
  uncacheableQueryValues?: Readonly<Record<string, readonly string[]>>;
  /**
   * Regex matching session cookie names inside the `Cookie` header.
   * Defaults to generic session cookies (including `__Secure-`/`__Host-` prefixes and `.0` chunks).
   */
  sessionCookiePattern?: RegExp;
  /** Optional explicit cookie names converted into a chunk-aware session cookie regex. */
  sessionCookieNames?: readonly string[];
  /** Request headers whose presence marks the transaction private (default: `['authorization']`). */
  privateRequestHeaders?: readonly string[];
  /** Browser `Cache-Control` `max-age` in seconds (default: 0). */
  browserMaxAgeSeconds?: number;
  /** When `false`, emits only `CDN-Cache-Control` and `Cloudflare-CDN-Cache-Control` (default: true). */
  emitBrowserCacheControl?: boolean;
  /** Optional cap on `stale-while-revalidate` seconds. */
  maxSwrSeconds?: number;
}

/** Generic authentication and preview path segments (zero app-specific names). */
export const DEFAULT_PRIVATE_SEGMENTS: readonly string[] = [
  'account',
  'admin',
  'auth',
  'login',
  'logout',
  'register',
  'preview',
  'reset-password',
  'change-password',
];

/** Default query keys known to bypass deterministic HTML edge caching. */
export const DEFAULT_UNCACHEABLE_QUERY_KEYS: readonly string[] = ['_rsc'];

/** Default request headers that indicate caller-specific responses. */
export const DEFAULT_PRIVATE_REQUEST_HEADERS: readonly string[] = ['authorization'];

/** Generic chunk-aware session cookie regex (`__Secure-`/`__Host-` prefixes and `.0` chunks). */
export const DEFAULT_SESSION_COOKIE_PATTERN =
  /(?:^|;\s*)(?:__Secure-|__Host-)?(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\.session-token|session(?:[_-]?id|[_-]?token)?|connect\.sid|sid)(?:\.\d+)?=/i;

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizePathname(pathname: string): string {
  const cleaned = pathname.trim() || '/';
  const withSlash = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return withSlash.length > 1 && withSlash.endsWith('/')
    ? withSlash.slice(0, -1)
    : withSlash;
}

/**
 * Compiles a route template supporting `[slug]`, `:slug`, and trailing `/*` wildcards.
 */
export function compileRouteTemplate(template: string): RegExp {
  const trimmed = template.trim() || '/';
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const isDeep = normalized.endsWith('/*');
  const base = isDeep ? normalized.slice(0, -2) || '/' : normalized;

  const segments = base.split(/(\[[^\]]+\]|:[A-Za-z0-9_]+)/);
  const body = segments
    .map((part) => {
      if (/^\[[^\]]+\]$/.test(part) || /^:[A-Za-z0-9_]+$/.test(part)) {
        return '[^/]+';
      }
      return escapeRegex(part);
    })
    .join('');

  if (body === '/') {
    return isDeep ? /^\/.*$/ : /^\/?$/;
  }
  const tail = isDeep ? '(?:/.*)?' : '/?';
  return new RegExp(`^${body}${tail}$`);
}

export function buildSegmentRegex(segments: readonly string[]): RegExp | null {
  const cleaned = segments.map((s) => s.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
  if (cleaned.length === 0) return null;
  return new RegExp(`(?:^|/)(?:${cleaned.map(escapeRegex).join('|')})(?:/|$)`, 'i');
}

export function buildLocalePrefixRegex(locales: readonly string[]): RegExp | null {
  const cleaned = locales.map((l) => l.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
  if (cleaned.length === 0) return null;
  return new RegExp(`^/(?:${cleaned.map(escapeRegex).join('|')})(?=/|$)`);
}

export function buildCookieNamesRegex(cookieNames: readonly string[]): RegExp {
  const cleaned = cookieNames.map((n) => n.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return /(?!)/;
  }
  return new RegExp(
    `(?:^|;\\s*)(?:__Secure-|__Host-)?(?:${cleaned.map(escapeRegex).join('|')})(?:\\.\\d+)?=`,
    'i',
  );
}

export function getRequestHeader(
  headers: EdgeCacheRequestLike['headers'],
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(n: string): string | null }).get(name);
    return value === null ? undefined : value;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value.join('; ');
    return value;
  }
  return undefined;
}

export function parseRequestUrl(rawUrl: string | URL): URL {
  if (rawUrl instanceof URL) {
    return rawUrl;
  }
  return new URL(rawUrl, 'http://origin.local');
}
