import { describe, it, expect } from 'bun:test';
import {
  generateCaddyNextJsActionGuardSnippet,
  generateCaddyRscCacheGuardSnippet,
  generateCaddyFailoverMediaSnippet,
  buildSplitCacheControlHeaders,
  generateCaddyForwardAuthBypassSnippet,
} from '../src/index';

describe('@kido/zero-downtime-deploy Caddy edge snippet builders', () => {
  it('preserves RE2-safe Next.js action guard using not header_regexp', () => {
    const snippet = generateCaddyNextJsActionGuardSnippet();
    expect(snippet).toContain('not header_regexp Next-Action ^[0-9a-fA-F]{40,42}$');
    expect(snippet).not.toContain('(?');
  });

  it('generates RSC cache-poisoning guard with optional dynamic A multi-replica upstream', () => {
    const basic = generateCaddyRscCacheGuardSnippet();
    expect(basic).toContain('(nextjs_rsc_cache_guard) {');
    expect(basic).toContain('method GET HEAD');
    expect(basic).toContain('query _rsc=*');
    expect(basic).toContain('not header RSC *');
    expect(basic).toContain('uri query -_rsc');
    expect(basic).toContain('header Cache-Control "no-store"');
    expect(basic).toContain('redir {http.request.uri} 307');
    expect(basic).not.toContain('dynamic a');

    const withPool = generateCaddyRscCacheGuardSnippet({
      dynamicUpstream: {
        serviceName: 'web-blue.internal',
        port: 3000,
        refresh: '5s',
        lbPolicy: 'round_robin',
      },
    });
    expect(withPool).toContain('dynamic a {');
    expect(withPool).toContain('name web-blue.internal');
    expect(withPool).toContain('port 3000');
    expect(withPool).toContain('refresh 5s');
    expect(withPool).toContain('lb_policy round_robin');
    expect(withPool).toContain('import zero_downtime_proxy');
    expect(withPool).toContain('flush_interval -1');
  });

  it('generates active-passive media failover snippet with CORS/CORP and stripped Accept-Encoding', () => {
    const snippet = generateCaddyFailoverMediaSnippet({
      primaryUpstream: 'media-primary.internal:4105',
      fallbackUpstream: 'media-fallback.internal:8080',
      failDuration: '20s',
      maxFails: 3,
      cacheMaxAgeSeconds: 86_400,
      allowOrigin: 'https://cdn.example.com',
    });

    expect(snippet).toContain('reverse_proxy media-primary.internal:4105 media-fallback.internal:8080 {');
    expect(snippet).toContain('lb_policy first');
    expect(snippet).toContain('fail_duration 20s');
    expect(snippet).toContain('max_fails 3');
    expect(snippet).toContain('header_up -Accept-Encoding');
    expect(snippet).toContain(
      'header_down Cache-Control "public, max-age=86400, s-maxage=86400, immutable"'
    );
    expect(snippet).toContain('header_down Cross-Origin-Resource-Policy "cross-origin"');
    expect(snippet).toContain('header_down Access-Control-Allow-Origin "https://cdn.example.com"');
    expect(snippet).toContain('header_down -X-Robots-Tag');
    // Zero hardcoded private/CGNAT IP addresses in generated snippets
    expect(snippet).not.toMatch(/\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./);
    expect(snippet).not.toMatch(/\b(?:10|192\.168)\.\d+\.\d+\.\d+/);
  });

  it('builds split Cache-Control vs CDN-Cache-Control SWR headers across all presets', () => {
    const immutable = buildSplitCacheControlHeaders('immutable');
    expect(immutable.cacheControl).toBe('public, max-age=31536000, immutable');
    expect(immutable.cdnCacheControl).toBe('public, max-age=31536000, s-maxage=31536000, immutable');

    const seo = buildSplitCacheControlHeaders('seo_meta');
    expect(seo.cacheControl).toBe(
      'public, max-age=3600, s-maxage=604800, stale-while-revalidate=2592000'
    );
    expect(seo.cdnCacheControl).toBe(
      'public, max-age=604800, s-maxage=604800, stale-while-revalidate=2592000'
    );

    const html = buildSplitCacheControlHeaders('html_swr', { edgeMaxAge: 3600 });
    expect(html.cacheControl).toBe(
      'public, max-age=0, s-maxage=3600, stale-while-revalidate=2592000'
    );
    expect(html.cdnCacheControl).toBe(
      'public, max-age=3600, s-maxage=3600, stale-while-revalidate=2592000'
    );

    const notFound = buildSplitCacheControlHeaders('not_found_short');
    expect(notFound.cacheControl).toBe('public, max-age=0, s-maxage=60');
    expect(notFound.cdnCacheControl).toBe('public, max-age=60, s-maxage=60');
  });

  it('generates forward_auth SSO guard with RE2-safe ingest bypass and rejects lookaheads', () => {
    const snippet = generateCaddyForwardAuthBypassSnippet({
      authUpstream: 'auth.internal:9090',
      appUpstream: 'telemetry.internal:8085',
      ingestPathRegex: '^/api/[0-9]+/(envelope|ingest)/?$',
    });

    expect(snippet).toContain('path_regexp ^/api/[0-9]+/(envelope|ingest)/?$');
    expect(snippet).toContain('handle @ingest_bypass {');
    expect(snippet).toContain('forward_auth auth.internal:9090 {');
    expect(snippet).toContain('reverse_proxy telemetry.internal:8085 {');
    expect(snippet).toContain('trusted_proxies private_ranges');
    expect(snippet).not.toContain('(?');
    expect(snippet).not.toMatch(/\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./);

    expect(() =>
      generateCaddyForwardAuthBypassSnippet({
        authUpstream: 'auth.internal:9090',
        appUpstream: 'app.internal:8080',
        ingestPathRegex: '^/api/(?!admin).*$',
      })
    ).toThrow(/RE2-compatible/i);

    expect(() =>
      generateCaddyFailoverMediaSnippet({
        primaryUpstream: 'bad host { injected }',
        fallbackUpstream: 'media.internal:8080',
      })
    ).toThrow();
  });
});
