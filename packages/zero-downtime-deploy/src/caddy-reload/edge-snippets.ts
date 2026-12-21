/**
 * Parameterized Caddy Edge Configuration Builders
 *
 * Pure, zero-dependency generators for:
 * - Next.js RSC query-header cache-poisoning guard (+ optional `dynamic a` pool)
 * - Active-passive media failover reverse proxy (`lb_policy first`, immutable CORS/CORP)
 * - Split browser `Cache-Control` vs edge `CDN-Cache-Control` SWR presets
 * - Forward-auth SSO guard with RE2-safe regex ingest bypass
 */

export interface CaddyDynamicUpstreamOptions {
  /** Internal DNS name resolving to one A record per active replica. */
  serviceName: string;
  /** Container port exposed by each replica. */
  port: number;
  /** DNS re-resolution interval (default: "5s"). */
  refresh?: string;
  /** Load-balancing policy (default: "round_robin"). */
  lbPolicy?: 'round_robin' | 'least_conn' | 'first';
  /** Duration a failed upstream stays marked unhealthy (default: "10s"). */
  failDuration?: string;
  /** Failures required before marking an upstream unhealthy (default: 1). */
  maxFails?: number;
  /** Flush interval for streaming SSR responses (default: -1). */
  flushInterval?: number;
  /** Optional snippet name for the companion upstream block (default: "dynamic_upstream"). */
  snippetName?: string;
  /** Import `(zero_downtime_proxy)` retry buffer (default: true). */
  includeZeroDowntimeImport?: boolean;
}

export interface CaddyRscCacheGuardOptions {
  /** Snippet name (default: "nextjs_rsc_cache_guard"). */
  snippetName?: string;
  /** Query parameter carrying the RSC flight token (default: "_rsc"). */
  queryParam?: string;
  /** Header proving the request expects an RSC flight payload (default: "RSC"). */
  rscHeader?: string;
  /** Redirect status code for header-less RSC query requests (default: 307). */
  statusCode?: number;
  /** Optional companion `dynamic a` multi-replica reverse proxy snippet. */
  dynamicUpstream?: CaddyDynamicUpstreamOptions;
}

export interface CaddyFailoverMediaOptions {
  /** Primary upstream host:port (e.g. "media-primary.internal:4105"). */
  primaryUpstream: string;
  /** Passive fallback upstream host:port (e.g. "media-fallback.internal:8080"). */
  fallbackUpstream: string;
  /** Snippet name (default: "media_failover_proxy"). */
  snippetName?: string;
  /** Retry window while failing over (default: "5s"). */
  lbTryDuration?: string;
  /** Delay between upstream retry attempts (default: "150ms"). */
  lbTryInterval?: string;
  /** Cooldown before retrying a failed primary (default: "30s"). */
  failDuration?: string;
  /** Consecutive failures before tripping passive failover (default: 2). */
  maxFails?: number;
  /** Upstream TCP dial timeout (default: "1500ms"). */
  dialTimeout?: string;
  /** Upstream response header timeout (default: "10s"). */
  responseHeaderTimeout?: string;
  /** Max-age in seconds for immutable media caching (default: 31536000). */
  cacheMaxAgeSeconds?: number;
  /** Value for Access-Control-Allow-Origin (default: "*"). */
  allowOrigin?: string;
  /** Value for Cross-Origin-Resource-Policy (default: "cross-origin"). */
  corpPolicy?: 'cross-origin' | 'same-site' | 'same-origin';
  /** Vary response header (default: "Accept"). */
  varyHeader?: string;
  /** Strip upstream X-Robots-Tag header (default: true). */
  stripRobotsTag?: boolean;
}

export type SplitCachePreset = 'immutable' | 'seo_meta' | 'html_swr' | 'not_found_short';

export interface SplitCacheControlOverrides {
  /** Browser `max-age` seconds. */
  browserMaxAge?: number;
  /** Edge/shared `s-maxage` seconds. */
  edgeMaxAge?: number;
  /** Edge `stale-while-revalidate` seconds (ignored for immutable/not_found_short unless set). */
  staleWhileRevalidate?: number;
}

export interface SplitCacheControlHeaders {
  cacheControl: string;
  cdnCacheControl: string;
}

export interface CaddyForwardAuthBypassOptions {
  /** Forward-auth SSO outpost upstream host:port (e.g. "auth.internal:9090"). */
  authUpstream: string;
  /** Protected application upstream host:port (e.g. "app.internal:8080"). */
  appUpstream: string;
  /** RE2-safe path regex bypassed around SSO (default: "^/api/[0-9]+/(envelope|store|security|minidump)/?$"). */
  ingestPathRegex?: string;
  /** Outpost callback path prefix proxied to authUpstream (default: "/outpost/auth/*"). */
  outpostPathPrefix?: string;
  /** URI invoked by `forward_auth` (default: "/outpost/auth/caddy"). */
  forwardAuthUri?: string;
  /** Identity headers copied from forward_auth to appUpstream. */
  copyHeaders?: string[];
  /** Trusted proxy CIDR/keyword for forward_auth (default: "private_ranges"). */
  trustedProxies?: string;
  /** Snippet name (default: "forward_auth_with_ingest_bypass"). */
  snippetName?: string;
  /** Matcher name for ingest bypass (default: "ingest_bypass"). */
  matcherName?: string;
  /** Import `(zero_downtime_proxy)` in reverse_proxy blocks (default: true). */
  includeZeroDowntimeImport?: boolean;
}

const DEFAULT_COPY_HEADERS = [
  'X-Auth-Username',
  'X-Auth-Groups',
  'X-Auth-Email',
  'X-Auth-Name',
  'X-Auth-Uid',
];

function assertSafeToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\s{};"'\\]/.test(trimmed)) {
    throw new Error(`${label} must be a non-empty token without whitespace or Caddy syntax characters`);
  }
  return trimmed;
}

function assertRe2SafeRegex(pattern: string, label: string): string {
  const trimmed = pattern.trim();
  if (!trimmed || /[\r\n{}]/.test(trimmed)) {
    throw new Error(`${label} must be a single-line regex without braces`);
  }
  if (trimmed.includes('(?')) {
    throw new Error(`${label} must be RE2-compatible (no lookarounds or inline Perl groups)`);
  }
  return trimmed;
}

/**
 * Generates a Caddy snippet that redirects header-less `?_rsc=` GET/HEAD requests
 * with uncacheable HTTP 307 so HTML responses cannot poison RSC edge cache keys.
 * Optionally appends a `dynamic a` multi-replica round-robin upstream snippet.
 */
export function generateCaddyRscCacheGuardSnippet(
  options?: CaddyRscCacheGuardOptions
): string {
  const snippetName = assertSafeToken(
    options?.snippetName || 'nextjs_rsc_cache_guard',
    'snippetName'
  );
  const queryParam = assertSafeToken(options?.queryParam || '_rsc', 'queryParam');
  const rscHeader = assertSafeToken(options?.rscHeader || 'RSC', 'rscHeader');
  const statusCode = options?.statusCode ?? 307;

  const lines = [
    `(${snippetName}) {`,
    `\t@rsc_query_without_header {`,
    `\t\tmethod GET HEAD`,
    `\t\tquery ${queryParam}=*`,
    `\t\tnot header ${rscHeader} *`,
    `\t}`,
    `\troute @rsc_query_without_header {`,
    `\t\turi query -${queryParam}`,
    `\t\theader Cache-Control "no-store"`,
    `\t\tredir {http.request.uri} ${statusCode}`,
    `\t}`,
    `}`,
  ];

  if (options?.dynamicUpstream) {
    const dup = options.dynamicUpstream;
    const upstreamSnippet = assertSafeToken(dup.snippetName || 'dynamic_upstream', 'dynamicUpstream.snippetName');
    const serviceName = assertSafeToken(dup.serviceName, 'dynamicUpstream.serviceName');
    const refresh = assertSafeToken(dup.refresh || '5s', 'dynamicUpstream.refresh');
    const lbPolicy = dup.lbPolicy || 'round_robin';
    const failDuration = assertSafeToken(dup.failDuration || '10s', 'dynamicUpstream.failDuration');
    const maxFails = dup.maxFails ?? 1;
    const flushInterval = dup.flushInterval ?? -1;
    const includeZeroDowntime = dup.includeZeroDowntimeImport ?? true;

    lines.push(
      '',
      `(${upstreamSnippet}) {`,
      `\treverse_proxy {`,
      `\t\tdynamic a {`,
      `\t\t\tname ${serviceName}`,
      `\t\t\tport ${dup.port}`,
      `\t\t\trefresh ${refresh}`,
      `\t\t}`,
      `\t\tlb_policy ${lbPolicy}`
    );
    if (includeZeroDowntime) {
      lines.push(`\t\timport zero_downtime_proxy`);
    }
    lines.push(
      `\t\tfail_duration ${failDuration}`,
      `\t\tmax_fails ${maxFails}`,
      `\t\tflush_interval ${flushInterval}`,
      `\t}`,
      `}`
    );
  }

  return lines.join('\n');
}

/**
 * Generates an active-passive media proxy Caddy snippet (`lb_policy first`)
 * with upstream failure circuit-breaking, stripped `Accept-Encoding` so media
 * transforms stay deterministic, and immutable CORS/CORP response headers.
 */
export function generateCaddyFailoverMediaSnippet(
  options: CaddyFailoverMediaOptions
): string {
  const snippetName = assertSafeToken(
    options.snippetName || 'media_failover_proxy',
    'snippetName'
  );
  const primary = assertSafeToken(options.primaryUpstream, 'primaryUpstream');
  const fallback = assertSafeToken(options.fallbackUpstream, 'fallbackUpstream');
  const lbTryDuration = assertSafeToken(options.lbTryDuration || '5s', 'lbTryDuration');
  const lbTryInterval = assertSafeToken(options.lbTryInterval || '150ms', 'lbTryInterval');
  const failDuration = assertSafeToken(options.failDuration || '30s', 'failDuration');
  const maxFails = options.maxFails ?? 2;
  const dialTimeout = assertSafeToken(options.dialTimeout || '1500ms', 'dialTimeout');
  const responseHeaderTimeout = assertSafeToken(
    options.responseHeaderTimeout || '10s',
    'responseHeaderTimeout'
  );
  const maxAge = Math.max(0, Math.floor(options.cacheMaxAgeSeconds ?? 31_536_000));
  const allowOrigin = assertSafeToken(options.allowOrigin || '*', 'allowOrigin');
  const corpPolicy = options.corpPolicy || 'cross-origin';
  const varyHeader = assertSafeToken(options.varyHeader || 'Accept', 'varyHeader');
  const stripRobotsTag = options.stripRobotsTag ?? true;

  const lines = [
    `(${snippetName}) {`,
    `\treverse_proxy ${primary} ${fallback} {`,
    `\t\tlb_policy first`,
    `\t\tlb_try_duration ${lbTryDuration}`,
    `\t\tlb_try_interval ${lbTryInterval}`,
    `\t\tfail_duration ${failDuration}`,
    `\t\tmax_fails ${maxFails}`,
    `\t\ttransport http {`,
    `\t\t\tdial_timeout ${dialTimeout}`,
    `\t\t\tresponse_header_timeout ${responseHeaderTimeout}`,
    `\t\t}`,
    `\t\theader_up -Accept-Encoding`,
    `\t\theader_down Cache-Control "public, max-age=${maxAge}, s-maxage=${maxAge}, immutable"`,
    `\t\theader_down Cross-Origin-Resource-Policy "${corpPolicy}"`,
    `\t\theader_down Access-Control-Allow-Origin "${allowOrigin}"`,
    `\t\theader_down Vary "${varyHeader}"`,
  ];

  if (stripRobotsTag) {
    lines.push(`\t\theader_down -X-Robots-Tag`);
  }

  lines.push(`\t}`, `}`);
  return lines.join('\n');
}

/**
 * Computes paired browser `Cache-Control` and edge `CDN-Cache-Control` headers
 * implementing split browser/CDN SWR caching semantics.
 */
export function buildSplitCacheControlHeaders(
  preset: SplitCachePreset,
  overrides?: SplitCacheControlOverrides
): SplitCacheControlHeaders {
  switch (preset) {
    case 'immutable': {
      const browserMaxAge = Math.max(0, Math.floor(overrides?.browserMaxAge ?? 31_536_000));
      const edgeMaxAge = Math.max(0, Math.floor(overrides?.edgeMaxAge ?? browserMaxAge));
      return {
        cacheControl: `public, max-age=${browserMaxAge}, immutable`,
        cdnCacheControl: `public, max-age=${edgeMaxAge}, s-maxage=${edgeMaxAge}, immutable`,
      };
    }
    case 'seo_meta': {
      const browserMaxAge = Math.max(0, Math.floor(overrides?.browserMaxAge ?? 3_600));
      const edgeMaxAge = Math.max(0, Math.floor(overrides?.edgeMaxAge ?? 604_800));
      const swr = Math.max(0, Math.floor(overrides?.staleWhileRevalidate ?? 2_592_000));
      return {
        cacheControl: `public, max-age=${browserMaxAge}, s-maxage=${edgeMaxAge}, stale-while-revalidate=${swr}`,
        cdnCacheControl: `public, max-age=${edgeMaxAge}, s-maxage=${edgeMaxAge}, stale-while-revalidate=${swr}`,
      };
    }
    case 'html_swr': {
      const browserMaxAge = Math.max(0, Math.floor(overrides?.browserMaxAge ?? 0));
      const edgeMaxAge = Math.max(0, Math.floor(overrides?.edgeMaxAge ?? 604_800));
      const swr = Math.max(0, Math.floor(overrides?.staleWhileRevalidate ?? 2_592_000));
      return {
        cacheControl: `public, max-age=${browserMaxAge}, s-maxage=${edgeMaxAge}, stale-while-revalidate=${swr}`,
        cdnCacheControl: `public, max-age=${edgeMaxAge}, s-maxage=${edgeMaxAge}, stale-while-revalidate=${swr}`,
      };
    }
    case 'not_found_short': {
      const browserMaxAge = Math.max(0, Math.floor(overrides?.browserMaxAge ?? 0));
      const edgeMaxAge = Math.max(0, Math.floor(overrides?.edgeMaxAge ?? 60));
      return {
        cacheControl: `public, max-age=${browserMaxAge}, s-maxage=${edgeMaxAge}`,
        cdnCacheControl: `public, max-age=${edgeMaxAge}, s-maxage=${edgeMaxAge}`,
      };
    }
  }
}

/**
 * Generates a Caddy forward-auth SSO guard snippet with an RE2-safe regex bypass
 * matcher for unauthenticated telemetry/ingest endpoints.
 */
export function generateCaddyForwardAuthBypassSnippet(
  options: CaddyForwardAuthBypassOptions
): string {
  const snippetName = assertSafeToken(
    options.snippetName || 'forward_auth_with_ingest_bypass',
    'snippetName'
  );
  const matcherName = assertSafeToken(options.matcherName || 'ingest_bypass', 'matcherName');
  const authUpstream = assertSafeToken(options.authUpstream, 'authUpstream');
  const appUpstream = assertSafeToken(options.appUpstream, 'appUpstream');
  const outpostPrefix = assertSafeToken(
    options.outpostPathPrefix || '/outpost/auth/*',
    'outpostPathPrefix'
  );
  const forwardAuthUri = assertSafeToken(
    options.forwardAuthUri || '/outpost/auth/caddy',
    'forwardAuthUri'
  );
  const trustedProxies = assertSafeToken(
    options.trustedProxies || 'private_ranges',
    'trustedProxies'
  );
  const ingestRegex = assertRe2SafeRegex(
    options.ingestPathRegex || '^/api/[0-9]+/(envelope|store|security|minidump)/?$',
    'ingestPathRegex'
  );
  const copyHeaders = (options.copyHeaders ?? DEFAULT_COPY_HEADERS).map((h, i) =>
    assertSafeToken(h, `copyHeaders[${i}]`)
  );
  const includeZeroDowntime = options.includeZeroDowntimeImport ?? true;
  const proxyImportLine = includeZeroDowntime ? ['\t\t\timport zero_downtime_proxy'] : [];

  return [
    `(${snippetName}) {`,
    `\t@${matcherName} {`,
    `\t\tpath_regexp ${ingestRegex}`,
    `\t}`,
    `\thandle @${matcherName} {`,
    `\t\treverse_proxy ${appUpstream} {`,
    ...proxyImportLine,
    `\t\t}`,
    `\t}`,
    `\thandle {`,
    `\t\troute {`,
    `\t\t\treverse_proxy ${outpostPrefix} ${authUpstream} {`,
    `\t\t\t\theader_up Host {http.reverse_proxy.upstream.hostport}`,
    `\t\t\t}`,
    `\t\t\tforward_auth ${authUpstream} {`,
    `\t\t\t\turi ${forwardAuthUri}`,
    `\t\t\t\tcopy_headers ${copyHeaders.join(' ')}`,
    `\t\t\t\ttrusted_proxies ${trustedProxies}`,
    `\t\t\t}`,
    `\t\t}`,
    `\t\treverse_proxy ${appUpstream} {`,
    ...proxyImportLine,
    `\t\t}`,
    `\t}`,
    `}`,
  ].join('\n');
}
