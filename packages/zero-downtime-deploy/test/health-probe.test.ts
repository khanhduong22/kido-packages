import { describe, expect, it } from 'bun:test';
import {
  buildStandardHealthPayload,
  computeHealthEtag,
  DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
  matchesIfNoneMatch,
  probeWithTimeout,
} from '../src/health-probe';

describe('@kido/zero-downtime-deploy/health-probe', () => {
  describe('probeWithTimeout', () => {
    it('exports a 1500ms default timeout', () => {
      expect(DEFAULT_HEALTH_PROBE_TIMEOUT_MS).toBe(1500);
    });

    it('resolves with the probe value before timeout', async () => {
      const value = await probeWithTimeout(Promise.resolve('ok' as const), 200, 'error' as const);
      expect(value).toBe('ok');
    });

    it('resolves to fallback when probe rejects', async () => {
      const value = await probeWithTimeout(
        Promise.reject(new Error('db down')),
        200,
        'error' as const
      );
      expect(value).toBe('error');
    });

    it('resolves to fallback when probe exceeds timeout', async () => {
      let slowTimer: ReturnType<typeof setTimeout> | undefined;
      const slow = new Promise<'ok'>((resolve) => {
        slowTimer = setTimeout(() => resolve('ok'), 200);
      });
      const started = Date.now();
      const value = await probeWithTimeout(slow, 25, 'error' as const);
      const elapsed = Date.now() - started;

      if (slowTimer) clearTimeout(slowTimer);
      expect(value).toBe('error');
      expect(elapsed).toBeLessThan(180);
    });

    it('clears the timeout timer in finally when probe settles quickly', async () => {
      const originalClearTimeout = globalThis.clearTimeout;
      let clearedCount = 0;
      globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
        clearedCount += 1;
        return originalClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const value = await probeWithTimeout(Promise.resolve('connected'), 5000, 'disconnected');
        expect(value).toBe('connected');
        expect(clearedCount).toBe(1);
      } finally {
        globalThis.clearTimeout = originalClearTimeout;
      }
    });

    it('returns undefined when omitted fallback times out or rejects', async () => {
      const timedOut = await probeWithTimeout(new Promise<string>(() => {}), 20);
      expect(timedOut).toBeUndefined();

      const rejected = await probeWithTimeout(Promise.reject(new Error('boom')), 200);
      expect(rejected).toBeUndefined();
    });
  });

  describe('computeHealthEtag', () => {
    it('returns a strong quoted SHA-1 hex ETag', () => {
      const etag = computeHealthEtag({ status: 'ok', database: 'ok' });
      expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    });

    it('ignores volatile fields and key order differences', () => {
      const a = computeHealthEtag({
        status: 'ok',
        service: 'api',
        database: 'ok',
        uptimeSeconds: 10,
        timestamp: '2026-01-01T00:00:00.000Z',
        time: '2026-01-01T00:00:00.000Z',
        dependencies: { valkeyCache: 'ok', nats: 'ok' },
      });
      const b = computeHealthEtag({
        dependencies: { nats: 'ok', valkeyCache: 'ok' },
        database: 'ok',
        service: 'api',
        status: 'ok',
        uptimeSeconds: 9999,
        uptime: 9999,
        timestamp: '2026-12-31T23:59:59.000Z',
        checkedAt: '2026-12-31T23:59:59.000Z',
      });

      expect(a).toBe(b);
    });

    it('changes when a stable status field changes', () => {
      const healthy = computeHealthEtag({ status: 'ok', database: 'ok', valkey: 'ok' });
      const degraded = computeHealthEtag({ status: 'degraded', database: 'error', valkey: 'ok' });
      expect(healthy).not.toBe(degraded);
    });
  });

  describe('matchesIfNoneMatch', () => {
    const etag = '"da39a3ee5e6b4b0d3255bfef95601890afd80709"';

    it('handles missing/empty headers, wildcards, weak prefixes, and comma lists', () => {
      expect(matchesIfNoneMatch(undefined, etag)).toBe(false);
      expect(matchesIfNoneMatch('', etag)).toBe(false);
      expect(matchesIfNoneMatch('   ', etag)).toBe(false);
      expect(matchesIfNoneMatch('*', etag)).toBe(true);
      expect(matchesIfNoneMatch(etag, etag)).toBe(true);
      expect(matchesIfNoneMatch(`W/${etag}`, etag)).toBe(true);
      expect(matchesIfNoneMatch(`"other", W/${etag}, "third"`, etag)).toBe(true);
      expect(matchesIfNoneMatch(`"other", "third"`, etag)).toBe(false);
      expect(matchesIfNoneMatch(etag, `W/${etag}`)).toBe(true);
    });
  });

  describe('buildStandardHealthPayload', () => {
    it('returns HTTP 200 ok for ok/connected DB status with stable ETag across ticks', () => {
      const first = buildStandardHealthPayload({
        service: 'nomadbay-api',
        mode: 'api',
        dbStatus: 'ok',
        dependencies: { valkeyCache: 'ok', valkeyState: 'ok', nats: 'ok' },
        uptimeSeconds: 12,
        timestamp: '2026-01-01T00:00:12.000Z',
      });
      const second = buildStandardHealthPayload({
        service: 'nomadbay-api',
        mode: 'api',
        dbStatus: 'ok',
        dependencies: { nats: 'ok', valkeyState: 'ok', valkeyCache: 'ok' },
        uptimeSeconds: 480,
        timestamp: '2026-01-01T00:08:00.000Z',
      });

      expect(first.status).toBe('ok');
      expect(first.httpStatus).toBe(200);
      expect(first.etag).toMatch(/^"[0-9a-f]{40}"$/);
      expect(first.etag).toBe(second.etag);
      expect(first.body.uptimeSeconds).toBe(12);
      expect(second.body.uptimeSeconds).toBe(480);

      const connected = buildStandardHealthPayload({
        service: 'limart-api',
        dbStatus: 'connected',
      });
      expect(connected.status).toBe('ok');
      expect(connected.httpStatus).toBe(200);
    });

    it('returns HTTP 503 degraded when DB is unhealthy', () => {
      const degraded = buildStandardHealthPayload({
        service: 'nomadbay-api',
        mode: 'worker',
        dbStatus: 'error',
        dependencies: { valkeyQueue: 'ok' },
      });

      expect(degraded.status).toBe('degraded');
      expect(degraded.httpStatus).toBe(503);
      expect(degraded.body.status).toBe('degraded');
      expect(degraded.body.database).toBe('error');
      expect(degraded.body.mode).toBe('worker');
    });
  });
});
