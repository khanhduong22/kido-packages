import { describe, expect, it } from 'bun:test';
import {
  CdnEdgeCachePolicy,
  PRIVATE_CACHE_HEADERS,
  PRIVATE_CDN_HEADERS,
  buildCloudflarePurgeUrl,
  compileRouteTemplate,
  dedupeAndChunkItems,
  formatEdgeCacheControl,
  getCdnOnlyHeaders,
  getEdgeCacheHeaders,
  purgeCloudflarePrefixes,
  purgeCloudflareUrls,
} from './index';

describe('cdn-edge-cache', () => {
  describe('headers', () => {
    it('formats CDN cache-control directives and fails closed on non-positive TTL', () => {
      expect(formatEdgeCacheControl(60)).toBe('public, s-maxage=60');
      expect(formatEdgeCacheControl(60, 30)).toBe('public, s-maxage=60, stale-while-revalidate=30');
      expect(formatEdgeCacheControl(0, 30)).toBe('no-store');
      expect(formatEdgeCacheControl(-10)).toBe('no-store');
    });

    it('emits CDN-only headers without touching browser Cache-Control', () => {
      expect(getCdnOnlyHeaders(120, 60)).toEqual({
        'CDN-Cache-Control': 'public, s-maxage=120, stale-while-revalidate=60',
        'Cloudflare-CDN-Cache-Control': 'public, s-maxage=120, stale-while-revalidate=60',
      });
      expect(getCdnOnlyHeaders(0)).toEqual(PRIVATE_CDN_HEADERS);
    });

    it('emits split headers defaulting browser max-age=0 and caps SWR when configured', () => {
      expect(getEdgeCacheHeaders(600, { swrSeconds: 500, maxSwrSeconds: 120 })).toEqual({
        'Cache-Control': 'public, max-age=0, s-maxage=600, stale-while-revalidate=120',
        'CDN-Cache-Control': 'public, s-maxage=600, stale-while-revalidate=120',
        'Cloudflare-CDN-Cache-Control': 'public, s-maxage=600, stale-while-revalidate=120',
      });
      expect(getEdgeCacheHeaders(0)).toEqual(PRIVATE_CACHE_HEADERS);
      expect(getEdgeCacheHeaders(0, { emitBrowserCacheControl: false })).toEqual(
        PRIVATE_CDN_HEADERS,
      );
    });
  });

  describe('CdnEdgeCachePolicy', () => {
    const policy = new CdnEdgeCachePolicy({
      localePrefixes: ['en', 'fr'],
      tiers: [
        {
          policy: {
            name: 'home',
            ttlSeconds: 60,
            swrSeconds: 30,
            allowedQueryKeys: ['tab', 'page'],
          },
          exactPaths: ['/'],
        },
        {
          policy: {
            name: 'catalog-item',
            ttlSeconds: 300,
            allowedQueryKeys: ['variant'],
          },
          routeTemplates: ['/items/[slug]', '/products/:id', '/guides/*'],
        },
        {
          policy: {
            name: 'public-api',
            ttlSeconds: 120,
            allowedQueryKeys: ['symbol'],
          },
          pathPrefixes: ['/api/public/'],
        },
      ],
      uncacheableQueryValues: {
        tab: ['realtime'],
      },
    });

    it('compiles route templates supporting [slug], :id, and deep wildcards', () => {
      expect(compileRouteTemplate('/').test('/')).toBe(true);
      expect(compileRouteTemplate('/items/[slug]').test('/items/widget-1')).toBe(true);
      expect(compileRouteTemplate('/items/[slug]').test('/items/widget-1/')).toBe(true);
      expect(compileRouteTemplate('/items/[slug]').test('/items/a/b')).toBe(false);
      expect(compileRouteTemplate('/products/:id').test('/products/42')).toBe(true);
      expect(compileRouteTemplate('/guides/*').test('/guides')).toBe(true);
      expect(compileRouteTemplate('/guides/*').test('/guides/a/b/c')).toBe(true);
    });

    it('resolves tiers across locale prefixes and blocks cache-key poisoning params', () => {
      expect(policy.resolvePolicy('/en')?.name).toBe('home');
      expect(policy.resolvePolicy('/fr/items/alpha', new URLSearchParams('variant=pro'))?.name).toBe(
        'catalog-item',
      );
      // Unknown query parameter fails closed
      expect(
        policy.resolvePolicyWithReason('/en/items/alpha', new URLSearchParams('variant=pro&x=123')),
      ).toEqual({ policy: null, reason: 'disallowed-query-param' });
      // Default uncacheable `_rsc` parameter fails closed
      expect(
        policy.resolvePolicyWithReason('/en', new URLSearchParams('_rsc=abc')),
      ).toEqual({ policy: null, reason: 'uncacheable-query' });
      // Blocked query value fails closed
      expect(
        policy.resolvePolicyWithReason('/en', new URLSearchParams('tab=realtime')),
      ).toEqual({ policy: null, reason: 'uncacheable-query' });
      // Unlisted route fails closed
      expect(policy.resolvePolicyWithReason('/unknown/page')).toEqual({
        policy: null,
        reason: 'unmatched-route',
      });
    });

    it('enforces segment-bounded private paths without substring false positives', () => {
      expect(policy.isPrivatePath('/account')).toBe(true);
      expect(policy.isPrivatePath('/en/account/settings')).toBe(true);
      expect(policy.isPrivatePath('/fr/login')).toBe(true);
      expect(policy.isPrivatePath('/accountant')).toBe(false);
    });

    it('fails closed on cookies, Set-Cookie, Authorization, non-GET, and non-200', () => {
      // Cacheable public GET 200
      const publicRes = new Response('ok', { status: 200 });
      const okEval = policy.applyHeaders(
        { method: 'GET', url: 'https://example.test/en/items/widget', headers: new Headers() },
        publicRes,
      );
      expect(okEval.cacheable).toBe(true);
      expect(publicRes.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=300');
      expect(publicRes.headers.get('CDN-Cache-Control')).toBe('public, s-maxage=300');
      expect(publicRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, s-maxage=300');

      // Chunked __Secure- session cookie -> explicit no-store
      const cookieRes = new Response('secret', { status: 200 });
      const cookieEval = policy.applyHeaders(
        {
          method: 'GET',
          url: 'https://example.test/en/items/widget',
          headers: new Headers({ cookie: 'theme=dark; __Secure-app.session-token.0=chunk0' }),
        },
        cookieRes,
      );
      expect(cookieEval.cacheable).toBe(false);
      expect(cookieEval.reason).toBe('session-cookie');
      expect(cookieRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe('no-store');

      // Non-session cookies must still be cacheable
      const benignCookieRes = new Response('ok', { status: 200 });
      const benignEval = policy.applyHeaders(
        {
          method: 'GET',
          url: 'https://example.test/en/items/widget',
          headers: new Headers({ cookie: 'theme=dark; possession=1' }),
        },
        benignCookieRes,
      );
      expect(benignEval.cacheable).toBe(true);

      // Authorization header -> no-store
      const authRes = new Response('user-data', { status: 200 });
      const authEval = policy.applyHeaders(
        {
          method: 'GET',
          url: 'https://example.test/api/public/quote?symbol=TEST',
          headers: { Authorization: 'Bearer token-placeholder' },
        },
        authRes,
      );
      expect(authEval.cacheable).toBe(false);
      expect(authEval.reason).toBe('private-request-header');
      expect(authRes.headers.get('CDN-Cache-Control')).toBe('no-store');

      // Set-Cookie on response -> no-store
      const setCookieRes = new Response('ok', {
        status: 200,
        headers: { 'Set-Cookie': 'pref=1; Path=/' },
      });
      const setCookieEval = policy.applyHeaders(
        { method: 'GET', url: 'https://example.test/en' },
        setCookieRes,
      );
      expect(setCookieEval.reason).toBe('set-cookie');
      expect(setCookieRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe('no-store');

      // Non-200 status and non-GET method -> omitted (bypassed)
      const notFoundRes = new Response('missing', { status: 404 });
      expect(
        policy.applyHeaders({ method: 'GET', url: 'https://example.test/en' }, notFoundRes).reason,
      ).toBe('status-not-200');
      expect(notFoundRes.headers.get('Cloudflare-CDN-Cache-Control')).toBeNull();

      const postRes = new Response('ok', { status: 200 });
      expect(
        policy.applyHeaders({ method: 'POST', url: 'https://example.test/en' }, postRes).reason,
      ).toBe('method-not-cacheable');

      // Existing Cloudflare-CDN-Cache-Control header is preserved
      const presetRes = new Response('ok', {
        status: 200,
        headers: { 'Cloudflare-CDN-Cache-Control': 'public, s-maxage=15' },
      });
      expect(
        policy.applyHeaders({ method: 'GET', url: 'https://example.test/en' }, presetRes).reason,
      ).toBe('existing-header');
      expect(presetRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, s-maxage=15');
    });

    it('supports Node-style response objects and CDN-only mode', () => {
      const cdnOnly = new CdnEdgeCachePolicy({
        emitBrowserCacheControl: false,
        tiers: [{ policy: { name: 'doc', ttlSeconds: 86_400 }, exactPaths: ['/docs'] }],
      });
      const store = new Map<string, string>();
      const res = {
        statusCode: 200,
        getHeader: (k: string) => store.get(k),
        setHeader: (k: string, v: string) => {
          store.set(k, v);
        },
      };
      const evalResult = cdnOnly.applyHeaders({ method: 'HEAD', url: '/docs' }, res);
      expect(evalResult.cacheable).toBe(true);
      expect(store.has('Cache-Control')).toBe(false);
      expect(store.get('CDN-Cache-Control')).toBe('public, s-maxage=86400');
    });
  });

  describe('Cloudflare purge helpers', () => {
    it('builds encoded purge URLs and deduplicates/chunks items', () => {
      expect(buildCloudflarePurgeUrl('zone/123', 'https://cf.example.test/v4/')).toBe(
        'https://cf.example.test/v4/zones/zone%2F123/purge_cache',
      );
      expect(() => buildCloudflarePurgeUrl('   ')).toThrow(RangeError);
      expect(() => dedupeAndChunkItems(['a'], 0)).toThrow(RangeError);

      const { uniqueItems, batches } = dedupeAndChunkItems(
        [' https://example.test/a ', '', 'https://example.test/b', 'https://example.test/a', 'https://example.test/c'],
        2,
      );
      expect(uniqueItems).toEqual([
        'https://example.test/a',
        'https://example.test/b',
        'https://example.test/c',
      ]);
      expect(batches).toEqual([
        ['https://example.test/a', 'https://example.test/b'],
        ['https://example.test/c'],
      ]);
    });

    it('deduplicates, chunks to batchSize, and attaches AbortSignal.timeout', async () => {
      const requests: Array<{ url: string; body: { files: string[] }; hasSignal: boolean }> = [];
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as { files: string[] },
          hasSignal: init?.signal instanceof AbortSignal,
        });
        return new Response(JSON.stringify({ success: true, errors: [] }), { status: 200 });
      }) as typeof fetch;

      const urls = Array.from({ length: 65 }, (_, i) => `https://example.test/p/${i}`);
      urls.push('https://example.test/p/0', '  ');

      const result = await purgeCloudflareUrls(
        {
          zoneId: 'zone-example',
          apiToken: 'token-example',
          batchSize: 30,
          timeoutMs: 2_000,
          fetchImpl: mockFetch,
        },
        urls,
      );

      expect(result).toEqual({
        success: true,
        purgedCount: 65,
        batchCount: 3,
        failedBatches: 0,
      });
      expect(requests.map((r) => r.body.files.length)).toEqual([30, 30, 5]);
      expect(requests.every((r) => r.hasSignal)).toBe(true);
    });

    it('handles disabled mode, missing credentials, partial batch failure, and timeout', async () => {
      expect(
        await purgeCloudflareUrls({ zoneId: '', apiToken: '', enabled: false }, ['https://example.test/a']),
      ).toMatchObject({ success: true, reason: 'disabled', purgedCount: 0 });

      expect(
        await purgeCloudflareUrls({ zoneId: '', apiToken: '' }, ['https://example.test/a']),
      ).toMatchObject({ success: false, reason: 'missing-credentials', purgedCount: 0 });

      let call = 0;
      const reported: string[] = [];
      const partialFetch = (async () => {
        call++;
        if (call === 1) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ message: 'rate limited' }] }),
            { status: 429 },
          );
        }
        return new Response(JSON.stringify({ success: true, errors: [] }), { status: 200 });
      }) as typeof fetch;

      const partialResult = await purgeCloudflareUrls(
        {
          zoneId: 'zone-example',
          apiToken: 'super-secret-token',
          batchSize: 1,
          fetchImpl: partialFetch,
          onBatchError: (info) => reported.push(JSON.stringify(info)),
        },
        ['https://example.test/1', 'https://example.test/2'],
      );
      expect(partialResult).toMatchObject({
        success: false,
        purgedCount: 1,
        batchCount: 2,
        failedBatches: 1,
        reason: 'HTTP 429',
        errors: ['rate limited'],
      });
      expect(reported[0]).not.toContain('super-secret-token');

      const timeoutFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('TimeoutError'));
          });
        });
      }) as typeof fetch;

      const timeoutResult = await purgeCloudflareUrls(
        {
          zoneId: 'zone-example',
          apiToken: 'token-example',
          timeoutMs: 15,
          fetchImpl: timeoutFetch,
        },
        ['https://example.test/slow'],
      );
      expect(timeoutResult.success).toBe(false);
      expect(timeoutResult.failedBatches).toBe(1);
      expect(timeoutResult.reason).toContain('TimeoutError');
    });

    it('gates Enterprise prefix purge behind enablePrefixPurge', async () => {
      let called = 0;
      const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        called++;
        const payload = JSON.parse(String(init?.body)) as { prefixes: string[] };
        expect(payload.prefixes).toEqual(['example.test/news/']);
        return new Response(JSON.stringify({ success: true, errors: [] }), { status: 200 });
      }) as typeof fetch;

      const skipped = await purgeCloudflarePrefixes(
        { zoneId: 'z', apiToken: 't', fetchImpl: mockFetch },
        ['example.test/news/'],
      );
      expect(skipped).toMatchObject({ success: true, reason: 'prefix-purge-disabled' });
      expect(called).toBe(0);

      const purged = await purgeCloudflarePrefixes(
        { zoneId: 'z', apiToken: 't', enablePrefixPurge: true, fetchImpl: mockFetch },
        ['example.test/news/', 'example.test/news/'],
      );
      expect(purged).toEqual({
        success: true,
        purgedCount: 1,
        batchCount: 1,
        failedBatches: 0,
      });
      expect(called).toBe(1);
    });
  });
});
