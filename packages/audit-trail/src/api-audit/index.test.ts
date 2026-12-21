import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'bun:test';
import { Hono } from 'hono';
import {
  ApiAuditService,
  FileAuditStorageAdapter,
  createAuditLogsRouter,
  honoAuditMiddleware,
  sanitizePayload,
} from '../index';

describe('1. Sanitizer Engine (sanitizePayload)', () => {
  it('should return null for null or undefined input', () => {
    expect(sanitizePayload(null)).toBe(null);
    expect(sanitizePayload(undefined)).toBe(null);
  });

  it('should pass through primitive types untouched', () => {
    expect(sanitizePayload('hello')).toBe('hello');
    expect(sanitizePayload(12345)).toBe(12345);
    expect(sanitizePayload(true)).toBe(true);
  });

  it('should redact sensitive keys (password, token, authorization, secret, etc.)', () => {
    const raw = {
      username: 'johndoe',
      password: 'super-secret-password',
      accessToken: 'jwt.token.abc',
      refreshToken: 'refresh.token.xyz',
      authorization: 'Bearer secret-jwt',
      privateKey: '-----BEGIN RSA PRIVATE KEY-----',
      apiKey: 'sk-1234567890',
      nested: {
        secret: 'hidden_value',
        publicNote: 'visible',
      },
    };

    const sanitized = sanitizePayload(raw);

    expect(sanitized.username).toBe('johndoe');
    expect(sanitized.password).toBe('[REDACTED]');
    expect(sanitized.accessToken).toBe('[REDACTED]');
    expect(sanitized.refreshToken).toBe('[REDACTED]');
    expect(sanitized.authorization).toBe('[REDACTED]');
    expect(sanitized.privateKey).toBe('[REDACTED]');
    expect(sanitized.apiKey).toBe('[REDACTED]');
    expect(sanitized.nested.secret).toBe('[REDACTED]');
    expect(sanitized.nested.publicNote).toBe('visible');
  });

  it('should prevent circular reference crashes', () => {
    const obj: any = { name: 'circular-test' };
    obj.self = obj;

    const sanitized = sanitizePayload(obj);
    expect(sanitized.name).toBe('circular-test');
    expect(sanitized.self).toBe('[CIRCULAR_REFERENCE]');
  });

  it('should cap recursive depth at 5 ([NESTED_TOO_DEEP])', () => {
    const deepObj = {
      l1: {
        l2: {
          l3: {
            l4: {
              l5: {
                l6: {
                  val: 'too deep',
                },
              },
            },
          },
        },
      },
    };

    const sanitized = sanitizePayload(deepObj);
    expect(sanitized.l1.l2.l3.l4.l5.l6).toBe('[NESTED_TOO_DEEP]');
  });

  it('should slice large arrays to at most 20 elements', () => {
    const largeArray = Array.from({ length: 50 }, (_, i) => ({ index: i }));
    const sanitized = sanitizePayload(largeArray);

    expect(Array.isArray(sanitized)).toBe(true);
    expect(sanitized.length).toBe(20);
    expect(sanitized[0].index).toBe(0);
    expect(sanitized[19].index).toBe(19);
  });

  it('should clamp payloads exceeding 2KB with _truncated and preview', () => {
    const hugePayload = {
      description: 'A'.repeat(3000),
    };

    const sanitized = sanitizePayload(hugePayload, { maxBytes: 2048 });
    expect(sanitized._truncated).toBe(true);
    expect(typeof sanitized.preview).toBe('string');
    expect(sanitized.preview.endsWith('...')).toBe(true);
  });
});

describe('2. ApiAuditService & Batching Engine', () => {
  it('should enqueue log entries and auto-assign id and createdAt', async () => {
    const service = new ApiAuditService({ flushIntervalMs: 0 });

    await service.enqueueLog({
      method: 'GET',
      endpoint: '/api/v1/users',
      statusCode: 200,
      durationMs: 15,
      userId: 'user_123',
    });

    const res = await service.getAuditLogs();
    expect(res.total).toBe(1);
    expect(res.logs[0].id).toBeTruthy();
    expect(res.logs[0].createdAt).toBeTruthy();
    expect(res.logs[0].method).toBe('GET');
    expect(res.logs[0].endpoint).toBe('/api/v1/users');
    expect(res.logs[0].userId).toBe('user_123');

    await service.destroy();
  });

  it('should filter logs by userId, endpoint, method, and statusCode', async () => {
    const service = new ApiAuditService({ flushIntervalMs: 0 });

    await service.enqueueLog({
      method: 'GET',
      endpoint: '/api/v1/users',
      statusCode: 200,
      durationMs: 10,
      userId: 'user_alice',
    });

    await service.enqueueLog({
      method: 'POST',
      endpoint: '/api/v1/orders',
      statusCode: 201,
      durationMs: 45,
      userId: 'user_bob',
    });

    await service.enqueueLog({
      method: 'GET',
      endpoint: '/api/v1/orders/123',
      statusCode: 404,
      durationMs: 5,
      userId: 'user_bob',
    });

    // Filter by userId
    const aliceLogs = await service.getAuditLogs({ userId: 'user_alice' });
    expect(aliceLogs.total).toBe(1);
    expect(aliceLogs.logs[0].userId).toBe('user_alice');

    // Filter by endpoint substring
    const orderLogs = await service.getAuditLogs({ endpoint: 'orders' });
    expect(orderLogs.total).toBe(2);

    // Filter by method
    const postLogs = await service.getAuditLogs({ method: 'POST' });
    expect(postLogs.total).toBe(1);
    expect(postLogs.logs[0].method).toBe('POST');

    // Filter by statusCode
    const notFoundLogs = await service.getAuditLogs({ statusCode: 404 });
    expect(notFoundLogs.total).toBe(1);
    expect(notFoundLogs.logs[0].statusCode).toBe(404);

    await service.destroy();
  });

  it('should paginate logs with limit and offset', async () => {
    const service = new ApiAuditService({ flushIntervalMs: 0 });

    for (let i = 1; i <= 10; i++) {
      await service.enqueueLog({
        method: 'GET',
        endpoint: `/api/item/${i}`,
        statusCode: 200,
        durationMs: i * 2,
      });
    }

    const page1 = await service.getAuditLogs({ limit: 4, offset: 0 });
    expect(page1.total).toBe(10);
    expect(page1.limit).toBe(4);
    expect(page1.offset).toBe(0);
    expect(page1.logs.length).toBe(4);

    const page2 = await service.getAuditLogs({ limit: 4, offset: 4 });
    expect(page2.total).toBe(10);
    expect(page2.logs.length).toBe(4);

    await service.destroy();
  });

  it('should auto-flush when queue length hits threshold', async () => {
    const flushedBatches: any[][] = [];
    const storageAdapter = {
      saveBatch: async (batch: any[]) => {
        flushedBatches.push(batch);
      },
    };

    const service = new ApiAuditService({
      flushThreshold: 5,
      flushIntervalMs: 0,
      storageAdapter,
    });

    for (let i = 0; i < 5; i++) {
      await service.enqueueLog({
        method: 'POST',
        endpoint: `/api/batch/${i}`,
        statusCode: 200,
        durationMs: 10,
      });
    }

    // Wait a tick for microtask
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(flushedBatches.length >= 1).toBeTruthy();
    expect(flushedBatches[0].length).toBe(5);

    await service.destroy();
  });

  it('should re-queue items on storage adapter flush failure', async () => {
    let failOnce = true;
    let errorCaught: any = null;

    const storageAdapter = {
      saveBatch: async (_batch: any[]) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('Database temporarily unavailable');
        }
      },
    };

    const service = new ApiAuditService({
      flushIntervalMs: 0,
      storageAdapter,
      onFlushError: (err) => {
        errorCaught = err;
      },
    });

    await service.enqueueLog({
      method: 'POST',
      endpoint: '/api/fail-test',
      statusCode: 200,
      durationMs: 12,
    });

    // First flush fails
    const count1 = await service.flushLogs();
    expect(count1).toBe(0);
    expect(errorCaught).toBeTruthy();
    expect(service.getQueueLength()).toBe(1);

    // Second flush succeeds
    const count2 = await service.flushLogs();
    expect(count2).toBe(1);
    expect(service.getQueueLength()).toBe(0);

    await service.destroy();
  });

  it('should support atomic FileAuditStorageAdapter persistence', async () => {
    const testFilePath = path.join(__dirname, '../.test-data/audit_logs.json');
    if (fs.existsSync(testFilePath)) {
      fs.unlinkSync(testFilePath);
    }

    const fileAdapter = new FileAuditStorageAdapter(testFilePath);
    const service = new ApiAuditService({
      flushIntervalMs: 0,
      storageAdapter: fileAdapter,
    });

    await service.enqueueLog({
      method: 'PUT',
      endpoint: '/api/settings',
      statusCode: 200,
      durationMs: 25,
      userId: 'admin_user',
    });

    await service.flushLogs();

    expect(fs.existsSync(testFilePath)).toBe(true);
    const queryRes = await fileAdapter.query({ userId: 'admin_user' });
    expect(queryRes.total).toBe(1);
    expect(queryRes.logs[0].endpoint).toBe('/api/settings');

    await fileAdapter.clear();
    const afterClear = await fileAdapter.query({});
    expect(afterClear.total).toBe(0);

    // Cleanup
    if (fs.existsSync(testFilePath)) {
      fs.unlinkSync(testFilePath);
      fs.rmdirSync(path.dirname(testFilePath));
    }

    await service.destroy();
  });
});

describe('3. Hono Middleware & Sub-Router Integration', () => {
  it('should capture normal HTTP requests with sanitized payload and status code', async () => {
    const service = new ApiAuditService({ flushIntervalMs: 0 });
    const app = new Hono();

    app.use('*', honoAuditMiddleware(service));

    app.post('/api/login', async (c) => {
      const body = await c.req.json();
      return c.json({ success: true, user: body.username }, 201);
    });

    const res = await app.request('/api/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-user-id': 'user_99',
        'user-agent': 'Antigravity-Audit-Tester/1.0',
      },
      body: JSON.stringify({
        username: 'alice',
        password: 'my-super-secret-password',
      }),
    });

    expect(res.status).toBe(201);

    const logs = await service.getAuditLogs();
    expect(logs.total).toBe(1);
    const log = logs.logs[0];
    expect(log.endpoint).toBe('/api/login');
    expect(log.method).toBe('POST');
    expect(log.statusCode).toBe(201);
    expect(log.userId).toBe('user_99');
    expect(log.durationMs >= 0).toBeTruthy();
    expect(log.payload.username).toBe('alice');
    expect(log.payload.password).toBe('[REDACTED]');
    expect(log.errorMessage).toBe(null);

    await service.destroy();
  });

  it('should capture error requests with error status and errorMessage', async () => {
    const service = new ApiAuditService({ flushIntervalMs: 0 });
    const app = new Hono();

    app.use('*', honoAuditMiddleware(service));

    app.get('/api/broken', () => {
      const err = new Error('Database connection timeout');
      (err as any).status = 503;
      throw err;
    });

    // App error handler
    app.onError((err, c) => {
      return c.json({ error: err.message }, 503);
    });

    const res = await app.request('/api/broken', {
      method: 'GET',
    });

    expect(res.status).toBe(503);

    const logs = await service.getAuditLogs();
    expect(logs.total).toBe(1);
    const log = logs.logs[0];
    expect(log.statusCode).toBe(503);
    expect(log.errorMessage).toBe('Database connection timeout');

    await service.destroy();
  });

  it('should skip excluded paths like /health and /metrics', async () => {
    const service = new ApiAuditService({ flushIntervalMs: 0 });
    const app = new Hono();

    app.use('*', honoAuditMiddleware(service));

    app.get('/health', (c) => c.text('OK'));
    app.get('/api/health', (c) => c.text('OK'));

    await app.request('/health');
    await app.request('/api/health');

    const logs = await service.getAuditLogs();
    expect(logs.total).toBe(0);

    await service.destroy();
  });

  it('should provide operational endpoints via createAuditLogsRouter', async () => {
    const service = new ApiAuditService({ flushIntervalMs: 0 });
    const app = new Hono();

    app.use('*', honoAuditMiddleware(service, { excludePaths: ['/audit'] }));
    app.route('/audit', createAuditLogsRouter(service));

    app.get('/api/data', (c) => c.json({ val: 42 }));

    // Generate 2 sample requests
    await app.request('/api/data');
    await app.request('/api/data');

    // Query audit router
    const listRes = await app.request('/audit');
    expect(listRes.status).toBe(200);
    const listData = await listRes.json();
    expect(listData.total).toBe(2);

    // Query stats
    const statsRes = await app.request('/audit/stats');
    expect(statsRes.status).toBe(200);
    const statsData = await statsRes.json();
    expect(statsData.inMemoryCount).toBe(2);
    expect(statsData.healthy).toBe(true);

    // Clear logs
    const clearRes = await app.request('/audit/clear', { method: 'DELETE' });
    expect(clearRes.status).toBe(200);

    // Verify empty
    const afterClearRes = await app.request('/audit');
    const afterClearData = await afterClearRes.json();
    expect(afterClearData.total).toBe(0);

    await service.destroy();
  });
});
