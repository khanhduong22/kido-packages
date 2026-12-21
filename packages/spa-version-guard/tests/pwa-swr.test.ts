import { describe, it, expect } from 'bun:test';
import {
  isApiOrRscRequest,
  isStaticChunkAsset,
  shouldTrigger404SelfHeal,
  generateSwrServiceWorkerCode,
  createPreloadableLoader,
  FONT_METRIC_PRESETS,
  VIETNAMESE_UNICODE_RANGE,
  LATIN_UNICODE_RANGE,
  generateFontFallbackCss,
  purgeZombieAuthStorage,
  healZombieAuthSession,
  ConfirmedMutationLedger,
  createConfirmedLedger,
  getLatestEntityByTimestamp,
  purgeLegacyCacheStorage,
  type StorageLike,
} from '../src/index';

class MemoryStorage implements StorageLike {
  private store = new Map<string, string>();

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }
}

describe('@kido/pwa-swr-guard — Service Worker SWR & 404 Self-Heal Engine', () => {
  it('detects API routes, Next.js RSC requests, and analytics domains via isApiOrRscRequest', () => {
    expect(
      isApiOrRscRequest(new URL('https://app.example.com/api/auth/me'))
    ).toBe(true);
    expect(
      isApiOrRscRequest(
        new URL('https://app.example.com/workspace-hub/today?_rsc=1a2b3c')
      )
    ).toBe(true);
    expect(
      isApiOrRscRequest(new URL('https://app.example.com/workspace-hub/today'), {
        RSC: '1',
      })
    ).toBe(true);
    expect(
      isApiOrRscRequest(new URL('https://app.example.com/workspace-hub/today'), {
        Accept: 'text/x-component, */*',
      })
    ).toBe(true);
    expect(
      isApiOrRscRequest(new URL('https://www.clarity.ms/tag/yp6igzldno'))
    ).toBe(true);
    expect(
      isApiOrRscRequest(new URL('https://app.example.com/workspace-hub/today'), {
        Accept: 'text/html',
      })
    ).toBe(false);
  });

  it('detects static chunk assets via isStaticChunkAsset', () => {
    expect(isStaticChunkAsset('/_next/static/chunks/main-abc.js')).toBe(true);
    expect(isStaticChunkAsset('/assets/bundle.css')).toBe(true);
    expect(isStaticChunkAsset('/fonts/inter-vietnamese.woff2')).toBe(true);
    expect(isStaticChunkAsset('/hero.webp')).toBe(true);
    expect(isStaticChunkAsset('/workspace-hub/today', 'script')).toBe(true);
    expect(isStaticChunkAsset('/workspace-hub/today', 'document')).toBe(false);
  });

  it('triggers 404 self-heal only when hashed static chunks return HTTP 404', () => {
    expect(
      shouldTrigger404SelfHeal(404, '/_next/static/chunks/app/page-9f8e7d.js')
    ).toBe(true);
    expect(
      shouldTrigger404SelfHeal(404, '/assets/index-12345.css')
    ).toBe(true);
    expect(
      shouldTrigger404SelfHeal(200, '/_next/static/chunks/app/page-9f8e7d.js')
    ).toBe(false);
    expect(
      shouldTrigger404SelfHeal(404, '/workspace-hub/unknown-route')
    ).toBe(false);
  });

  it('generates production-ready SWR Service Worker code with NavigationPreload and 404 self-healing', () => {
    const code = generateSwrServiceWorkerCode({
      cacheName: 'workspace-hub-v13',
      offlineFallbackUrl: '/offline.html',
      precacheAssets: ['/offline.html', '/fonts/inter-latin.woff2'],
      warmShellRoutes: ['/workspace-hub', '/workspace-hub/today'],
      canonicalPathPrefixes: ['/workspace-hub'],
    });

    expect(code).toMatch(/const CACHE_NAME = "workspace-hub-v13";/);
    expect(code).toMatch(/self\.registration\.navigationPreload\.enable\(\)/);
    expect(code).toMatch(/WARM_SHELL_ROUTES/);
    expect(code).toMatch(/event\.preloadResponse/);
    expect(code).toMatch(
      /networkResponse\.status === 404 && isImmutableChunk\(url\.pathname\)/
    );
  });
});

describe('@kido/pwa-swr-guard — 0ms Synchronous Preloadable Tab/Modal Cache', () => {
  it('deduplicates concurrent preload() calls and resolves getSync() in 0ms', async () => {
    let loadCount = 0;
    const loader = createPreloadableLoader(async () => {
      loadCount += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { default: { componentName: 'LeaderboardTab' } };
    });

    expect(loader.getSync()).toBeNull();
    expect(loader.isLoaded()).toBe(false);

    // Trigger via hover/touch handlers and explicit preload concurrently
    loader.onPointerEnter();
    loader.onTouchStart();
    const [r1, r2] = await Promise.all([loader.preload(), loader.preload()]);

    expect(loadCount).toBe(1);
    expect(r1).toEqual({ componentName: 'LeaderboardTab' });
    expect(r2).toEqual({ componentName: 'LeaderboardTab' });
    expect(loader.isLoaded()).toBe(true);
    expect(loader.getSync()).toEqual({ componentName: 'LeaderboardTab' });
  });

  it('recovers and retries cleanly after a transient network chunk error', async () => {
    let attempts = 0;
    const loader = createPreloadableLoader(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('Network chunk load failed');
      }
      return { default: 'RecoveredModalComponent' };
    });

    await expect(loader.preload()).rejects.toThrow(/Network chunk load failed/);
    expect(loader.getSync()).toBeNull();
    expect(loader.isLoaded()).toBe(false);

    const recovered = await loader.preload();
    expect(recovered).toBe('RecoveredModalComponent');
    expect(loader.getSync()).toBe('RecoveredModalComponent');
    expect(attempts).toBe(2);
  });
});

describe('@kido/pwa-swr-guard — Zero-CLS Font Metric Override Generator', () => {
  it('generates calibrated @font-face CSS with INTER_ARIAL_FALLBACK metrics (90.44%, 22.52%, 107.12%)', () => {
    const css = generateFontFallbackCss({
      ...FONT_METRIC_PRESETS.INTER_ARIAL_FALLBACK,
      cssVariableName: '--font-inter',
      subsets: [
        {
          name: 'vietnamese',
          srcUrl: '/fonts/inter-vietnamese.woff2',
          unicodeRange: VIETNAMESE_UNICODE_RANGE,
        },
        {
          name: 'latin',
          srcUrl: '/fonts/inter-latin.woff2',
          unicodeRange: LATIN_UNICODE_RANGE,
        },
      ],
    });

    expect(css).toMatch(/font-family: 'Inter Fallback';/);
    expect(css).toMatch(/font-display: optional;/);
    expect(css).toMatch(/ascent-override: 90\.44%;/);
    expect(css).toMatch(/descent-override: 22\.52%;/);
    expect(css).toMatch(/line-gap-override: 0\.00%;/);
    expect(css).toMatch(/size-adjust: 107\.12%;/);
    expect(css).toMatch(/\/fonts\/inter-vietnamese\.woff2/);
    expect(css).toMatch(/--font-inter: 'Inter', 'Inter Fallback', sans-serif;/);
  });
});

describe('@kido/pwa-swr-guard — Zombie Auth Storage Auto-Heal Guard', () => {
  it('purges stale optimistic auth keys via purgeZombieAuthStorage and healZombieAuthSession', () => {
    const storage = new MemoryStorage();
    storage.setItem('winter_arc_session_token', 'expired-jwt');
    storage.setItem('winter_arc_user_cache', '{"uid":"u1"}');
    storage.setItem('unrelated_preference', 'dark');

    const keysToPurge = [
      'winter_arc_session_token',
      'winter_arc_user_cache',
      'winter_arc_user_id',
    ];

    // Should not purge when status is 200 and authenticated is true
    const healthyResult = healZombieAuthSession({
      storageKeys: keysToPurge,
      storage,
      status: 200,
      isAuthenticated: true,
    });
    expect(healthyResult.healed).toBe(false);
    expect(storage.getItem('winter_arc_session_token')).toBe('expired-jwt');

    // Should purge immediately on HTTP 401
    const healResult = healZombieAuthSession({
      storageKeys: keysToPurge,
      storage,
      status: 401,
    });
    expect(healResult.healed).toBe(true);
    expect(healResult.purgedKeys).toEqual([
      'winter_arc_session_token',
      'winter_arc_user_cache',
    ]);
    expect(storage.getItem('winter_arc_session_token')).toBeNull();
    expect(storage.getItem('winter_arc_user_cache')).toBeNull();
    expect(storage.getItem('unrelated_preference')).toBe('dark');

    // Direct call to purgeZombieAuthStorage
    storage.setItem('winter_arc_user_id', 'zombie-uid');
    const directPurged = purgeZombieAuthStorage(keysToPurge, storage);
    expect(directPurged).toEqual(['winter_arc_user_id']);
    expect(storage.getItem('winter_arc_user_id')).toBeNull();
  });
});

describe('@kido/pwa-swr-guard — Confirmed Mutation Ledger (Client-Side Optimistic Reconciliation)', () => {
  it('records confirmed mutations, prunes expired entries, and updates existing records', () => {
    const storage = new MemoryStorage();
    const ledger = createConfirmedLedger({
      storage,
      storageKey: 'test_checkin_ledger',
      ttlMs: 1000 * 60, // 1 minute
    });

    const now = Date.now();
    ledger.record({ id: 'c1', timestamp: now - 1000, type: 'checkin', note: 'Morning' });
    ledger.record({ id: 'c2', timestamp: now - 500, type: 'checkin', note: 'Afternoon' });

    let records = ledger.getRecords();
    expect(records.length).toBe(2);
    expect(records[0].id).toBe('c1');
    expect(records[1].id).toBe('c2');

    // Update c1 note
    ledger.record({ id: 'c1', timestamp: now, type: 'checkin', note: 'Morning Updated' });
    records = ledger.getRecords();
    expect(records.length).toBe(2);
    expect(records[0].note).toBe('Morning Updated');

    // Prunes expired record
    const expiredLedger = createConfirmedLedger({
      storage,
      storageKey: 'test_checkin_ledger',
      ttlMs: 50, // 50ms TTL
    });
    // Add expired item directly
    storage.setItem(
      'test_checkin_ledger',
      JSON.stringify([{ id: 'c_old', timestamp: now - 10000 }])
    );
    expiredLedger.record({ id: 'c_new', timestamp: now, type: 'checkin' });
    const freshRecords = expiredLedger.getRecords();
    expect(freshRecords.length).toBe(1);
    expect(freshRecords[0].id).toBe('c_new');
  });

  it('reconciles server response with locally confirmed records, preventing stale 304 overwrite', () => {
    const storage = new MemoryStorage();
    const ledger = new ConfirmedMutationLedger({
      storage,
      reconciliationWindowMs: 1000 * 60 * 60, // 1 hour
    });

    const now = Date.now();
    ledger.record({
      id: 'chk_local_confirmed',
      timestamp: now,
      userId: 'u123',
      type: 'checkin',
    });

    // Stale server list returned by 304 / SWR cache lacks chk_local_confirmed
    const staleServerList = [
      { id: 'chk_server_1', timestamp: now - 3600000, userId: 'u123', type: 'checkout' },
    ];

    const result = ledger.reconcileList(staleServerList, {
      userId: 'u123',
      sortByTimestamp: true,
    });

    expect(result.mergedCount).toBe(1);
    expect(result.list.length).toBe(2);
    expect(result.list[0].id).toBe('chk_server_1');
    expect(result.list[1].id).toBe('chk_local_confirmed');

    // Does not merge if userId does not match
    const diffUserResult = ledger.reconcileList(staleServerList, {
      userId: 'other_user',
    });
    expect(diffUserResult.mergedCount).toBe(0);
    expect(diffUserResult.list.length).toBe(1);
  });

  it('deterministically resolves latest entity by timestamp', () => {
    const items = [
      { id: '1', timestamp: '2026-10-17T08:00:00.000Z', val: 'first' },
      { id: '2', timestamp: '2026-10-17T12:00:00.000Z', val: 'latest' },
      { id: '3', timestamp: '2026-10-17T10:00:00.000Z', val: 'middle' },
    ];

    const latest = getLatestEntityByTimestamp(items);
    expect(latest?.id).toBe('2');
    expect(latest?.val).toBe('latest');

    expect(getLatestEntityByTimestamp([])).toBeNull();
  });

  it('safely handles legacy cache storage purge in environments without caches', async () => {
    const purged = await purgeLegacyCacheStorage(['app-v2-api-cache', 'old-cache']);
    expect(purged).toEqual([]);
  });
});
