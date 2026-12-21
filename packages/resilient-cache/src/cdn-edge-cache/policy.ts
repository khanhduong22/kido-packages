/**
 * Origin-owned Cloudflare `bypass_by_default` edge cache policy evaluator.
 *
 * Responses are edge-cached ONLY when they match an explicit tier rule, carry
 * only allowlisted query parameters, pass fail-closed privacy checks, and
 * return HTTP 200 for GET/HEAD requests. Everything else is bypassed or marked
 * `no-store` at the edge.
 */

import {
  type CdnHeaderMap,
  type HeaderWritableResponse,
  PRIVATE_CDN_HEADERS,
  applyHeadersToResponse,
  getEdgeCacheHeaders,
  hasResponseHeader,
  readResponseHeader,
} from './headers';
import {
  type CdnCacheDecisionReason,
  type CdnCacheEvaluation,
  type CdnCacheTierPolicy,
  type CdnEdgeCachePolicyConfig,
  DEFAULT_PRIVATE_REQUEST_HEADERS,
  DEFAULT_PRIVATE_SEGMENTS,
  DEFAULT_SESSION_COOKIE_PATTERN,
  DEFAULT_UNCACHEABLE_QUERY_KEYS,
  type EdgeCacheRequestLike,
  buildCookieNamesRegex,
  buildLocalePrefixRegex,
  buildSegmentRegex,
  compileRouteTemplate,
  getRequestHeader,
  normalizePathname,
  parseRequestUrl,
} from './policy-utils';

export {
  type CdnCacheDecisionReason,
  type CdnCacheEvaluation,
  type CdnCacheTierPolicy,
  type CdnCacheTierRule,
  type CdnEdgeCachePolicyConfig,
  DEFAULT_PRIVATE_REQUEST_HEADERS,
  DEFAULT_PRIVATE_SEGMENTS,
  DEFAULT_SESSION_COOKIE_PATTERN,
  DEFAULT_UNCACHEABLE_QUERY_KEYS,
  type EdgeCacheRequestLike,
  compileRouteTemplate,
} from './policy-utils';

interface CompiledTier {
  policy: CdnCacheTierPolicy;
  exactSet: Set<string>;
  prefixes: string[];
  templateMatchers: RegExp[];
  allowedQuerySet: Set<string>;
}

/**
 * Reusable, origin-owned CDN edge cache policy evaluator.
 * Pre-compiles tier matchers and privacy regexes once for low-overhead request evaluation.
 */
export class CdnEdgeCachePolicy {
  private readonly compiledTiers: readonly CompiledTier[];
  private readonly privateSegmentRegex: RegExp | null;
  private readonly localePrefixRegex: RegExp | null;
  private readonly uncacheableQueryKeys: Set<string>;
  private readonly uncacheableQueryValues: Map<string, Set<string>>;
  private readonly sessionCookieRegex: RegExp;
  private readonly privateRequestHeaders: readonly string[];
  private readonly browserMaxAgeSeconds: number;
  private readonly emitBrowserCacheControl: boolean;
  private readonly maxSwrSeconds?: number;

  constructor(config: CdnEdgeCachePolicyConfig) {
    this.compiledTiers = config.tiers.map((rule) => ({
      policy: rule.policy,
      exactSet: new Set((rule.exactPaths ?? []).map(normalizePathname)),
      prefixes: (rule.pathPrefixes ?? []).map((p) => {
        const trimmed = p.trim();
        return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
      }),
      templateMatchers: (rule.routeTemplates ?? []).map(compileRouteTemplate),
      allowedQuerySet: new Set(rule.policy.allowedQueryKeys ?? []),
    }));

    this.privateSegmentRegex = buildSegmentRegex(
      config.privateSegments ?? DEFAULT_PRIVATE_SEGMENTS,
    );
    this.localePrefixRegex = buildLocalePrefixRegex(config.localePrefixes ?? []);
    this.uncacheableQueryKeys = new Set(
      config.uncacheableQueryKeys ?? DEFAULT_UNCACHEABLE_QUERY_KEYS,
    );

    this.uncacheableQueryValues = new Map();
    if (config.uncacheableQueryValues) {
      for (const [key, values] of Object.entries(config.uncacheableQueryValues)) {
        this.uncacheableQueryValues.set(key, new Set(values));
      }
    }

    if (config.sessionCookiePattern) {
      this.sessionCookieRegex = config.sessionCookiePattern;
    } else if (config.sessionCookieNames) {
      this.sessionCookieRegex = buildCookieNamesRegex(config.sessionCookieNames);
    } else {
      this.sessionCookieRegex = DEFAULT_SESSION_COOKIE_PATTERN;
    }

    this.privateRequestHeaders = (
      config.privateRequestHeaders ?? DEFAULT_PRIVATE_REQUEST_HEADERS
    ).map((h) => h.toLowerCase());
    this.browserMaxAgeSeconds = config.browserMaxAgeSeconds ?? 0;
    this.emitBrowserCacheControl = config.emitBrowserCacheControl ?? true;
    this.maxSwrSeconds = config.maxSwrSeconds;
  }

  private stripLocalePrefix(pathname: string): string {
    const normalized = normalizePathname(pathname);
    if (!this.localePrefixRegex) return normalized;
    const stripped = normalized.replace(this.localePrefixRegex, '');
    return stripped === '' ? '/' : stripped;
  }

  /**
   * Returns `true` when the pathname contains any configured private segment
   * (after stripping optional locale prefix).
   */
  public isPrivatePath(pathname: string): boolean {
    if (!this.privateSegmentRegex) return false;
    return this.privateSegmentRegex.test(this.stripLocalePrefix(pathname));
  }

  /**
   * Resolves the matching tier policy and rejection reason for a pathname and query string.
   */
  public resolvePolicyWithReason(
    pathname: string,
    searchParams: URLSearchParams = new URLSearchParams(),
  ): { policy: CdnCacheTierPolicy | null; reason: CdnCacheDecisionReason } {
    if (this.isPrivatePath(pathname)) {
      return { policy: null, reason: 'private-path' };
    }

    for (const key of searchParams.keys()) {
      if (this.uncacheableQueryKeys.has(key)) {
        return { policy: null, reason: 'uncacheable-query' };
      }
      const blockedValues = this.uncacheableQueryValues.get(key);
      if (blockedValues && searchParams.getAll(key).some((v) => blockedValues.has(v))) {
        return { policy: null, reason: 'uncacheable-query' };
      }
    }

    const path = this.stripLocalePrefix(pathname);
    const tier = this.compiledTiers.find(
      (candidate) =>
        candidate.exactSet.has(path) ||
        candidate.prefixes.some((prefix) => path.startsWith(prefix)) ||
        candidate.templateMatchers.some((regex) => regex.test(path)),
    );

    if (!tier) {
      return { policy: null, reason: 'unmatched-route' };
    }

    for (const key of searchParams.keys()) {
      if (!tier.allowedQuerySet.has(key)) {
        return { policy: null, reason: 'disallowed-query-param' };
      }
    }

    if (!Number.isFinite(tier.policy.ttlSeconds) || tier.policy.ttlSeconds <= 0) {
      return { policy: null, reason: 'non-positive-ttl' };
    }

    return { policy: tier.policy, reason: 'matched' };
  }

  /**
   * Returns the edge cache tier policy for a pathname/query pair, or `null` when it must bypass edge caching.
   */
  public resolvePolicy(
    pathname: string,
    searchParams: URLSearchParams = new URLSearchParams(),
  ): CdnCacheTierPolicy | null {
    return this.resolvePolicyWithReason(pathname, searchParams).policy;
  }

  private buildPrivateNoStoreHeaders(existingCacheControl: string): CdnHeaderMap {
    if (!this.emitBrowserCacheControl) {
      return { ...PRIVATE_CDN_HEADERS };
    }
    const lower = existingCacheControl.toLowerCase();
    if (lower.includes('no-store') || lower.includes('private')) {
      return { ...PRIVATE_CDN_HEADERS };
    }
    return {
      'Cache-Control': 'private, no-store',
      ...PRIVATE_CDN_HEADERS,
    };
  }

  /**
   * Evaluates which CDN cache headers should be applied to a request/response pair.
   * Fail-closed on private responses, `Set-Cookie`, `Authorization`, session cookies,
   * non-GET/HEAD methods, non-200 status codes, and unallowlisted query parameters.
   */
  public evaluateHeaders(
    request: EdgeCacheRequestLike,
    response: HeaderWritableResponse,
  ): CdnCacheEvaluation {
    if (hasResponseHeader(response, 'Cloudflare-CDN-Cache-Control')) {
      return { cacheable: false, policy: null, reason: 'existing-header', headers: {} };
    }

    const existingCacheControl = readResponseHeader(response, 'Cache-Control') ?? '';
    const lowerCacheControl = existingCacheControl.toLowerCase();

    if (lowerCacheControl.includes('no-store') || lowerCacheControl.includes('private')) {
      return {
        cacheable: false,
        policy: null,
        reason: 'private-response',
        headers: this.buildPrivateNoStoreHeaders(existingCacheControl),
      };
    }

    if (hasResponseHeader(response, 'Set-Cookie')) {
      return {
        cacheable: false,
        policy: null,
        reason: 'set-cookie',
        headers: this.buildPrivateNoStoreHeaders(existingCacheControl),
      };
    }

    for (const headerName of this.privateRequestHeaders) {
      const value = getRequestHeader(request.headers, headerName);
      if (value && value.trim().length > 0) {
        return {
          cacheable: false,
          policy: null,
          reason: 'private-request-header',
          headers: this.buildPrivateNoStoreHeaders(existingCacheControl),
        };
      }
    }

    const cookieHeader = getRequestHeader(request.headers, 'cookie') ?? '';
    if (cookieHeader && this.sessionCookieRegex.test(cookieHeader)) {
      return {
        cacheable: false,
        policy: null,
        reason: 'session-cookie',
        headers: this.buildPrivateNoStoreHeaders(existingCacheControl),
      };
    }

    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return { cacheable: false, policy: null, reason: 'method-not-cacheable', headers: {} };
    }

    const status = response.status ?? response.statusCode;
    if (status !== undefined && status !== 200) {
      return { cacheable: false, policy: null, reason: 'status-not-200', headers: {} };
    }

    const url = parseRequestUrl(request.url);
    const { policy, reason } = this.resolvePolicyWithReason(url.pathname, url.searchParams);
    if (!policy) {
      return { cacheable: false, policy: null, reason, headers: {} };
    }

    const headers = getEdgeCacheHeaders(policy.ttlSeconds, {
      swrSeconds: policy.swrSeconds,
      maxSwrSeconds: this.maxSwrSeconds,
      browserMaxAgeSeconds: this.browserMaxAgeSeconds,
      emitBrowserCacheControl: this.emitBrowserCacheControl,
    });

    return { cacheable: true, policy, reason: 'matched', headers };
  }

  /**
   * Evaluates and stamps CDN cache headers onto the response in-place.
   */
  public applyHeaders(
    request: EdgeCacheRequestLike,
    response: HeaderWritableResponse,
  ): CdnCacheEvaluation {
    const evaluation = this.evaluateHeaders(request, response);
    applyHeadersToResponse(response, evaluation.headers);
    return evaluation;
  }
}
