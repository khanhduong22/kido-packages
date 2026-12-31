import { test, expect } from 'bun:test';
import { z } from 'zod';
import {
  createIdempotentHandler,
  createMetricsMiddleware,
  createTracingMiddleware,
  DeadLetterQueue,
  enqueuePrismaOutboxEvent,
  EventBus,
  getPrismaOutboxStats,
  InMemoryDLQStorage,
  InMemoryEventBusDriver,
  InMemoryIdempotencyStorage,
  InMemoryOutboxStorage,
  OutboxDispatcher,
  PrismaOutboxStorage,
  RedisClientLike,
  RedisEventBusDriver,
  replayFailedPrismaOutboxEvents,
  TransactionalOutbox,
  type PrismaOutboxClientLike,
  type PrismaOutboxEventRecord,
} from './index';

test('1. EventBus - basic publish and subscribe with default InMemory driver', async () => {
  const bus = new EventBus();
  const received: Array<{ orderId: string; amount: number }> = [];

  const unsubscribe = await bus.subscribe<{ orderId: string; amount: number }>(
    'order.created',
    (event) => {
      received.push(event.payload);
    }
  );

  const published = await bus.publish('order.created', {
    orderId: 'ORD-101',
    amount: 250000,
  });

  expect(received.length).toBe(1);
  expect(received[0].orderId).toBe('ORD-101');
  expect(received[0].amount).toBe(250000);
  expect(published.name).toBe('order.created');
  expect(published.id).toBeTruthy();
  expect(published.metadata.timestamp > 0).toBeTruthy();
  expect(published.version).toBe(1);

  await unsubscribe();
  await bus.close();
});

test('2. EventBus - strongly-typed topic with Zod schema validation', async () => {
  const bus = new EventBus();

  const PaymentSchema = z.object({
    paymentId: z.string(),
    amount: z.number().positive(),
    method: z.enum(['VIETQR', 'MOMO', 'CASH']),
  });

  const PaymentTopic = bus.defineTopic('payment.processed', PaymentSchema);

  let receivedPayload: z.infer<typeof PaymentSchema> | null = null;
  await bus.subscribe(PaymentTopic, (event) => {
    receivedPayload = event.payload;
  });

  // Valid payload succeeds
  await bus.publish(PaymentTopic, {
    paymentId: 'PAY-888',
    amount: 150000,
    method: 'VIETQR',
  });

  const result = receivedPayload as z.infer<typeof PaymentSchema> | null;
  expect(result).toBeTruthy();
  if (!result) throw new Error('Expected received payment payload');
  expect(result.paymentId).toBe('PAY-888');

  // Invalid payload throws validation error
  await expect(async () => {
    await bus.publish(PaymentTopic, {
      paymentId: 'PAY-999',
      amount: -500, // Invalid: must be positive
      method: 'BITCOIN' as any, // Invalid: not in enum
    });
  }).rejects.toThrow(z.ZodError);

  await bus.close();
});

test('3. EventBus - topic wildcard matching (* and #)', async () => {
  const bus = new EventBus();
  const singleWildcardReceived: string[] = [];
  const multiWildcardReceived: string[] = [];

  // Single wildcard matches 1 token
  await bus.subscribe('order.*', (event) => {
    singleWildcardReceived.push(event.name);
  });

  // Multi wildcard matches multiple tokens
  await bus.subscribe('order.#', (event) => {
    multiWildcardReceived.push(event.name);
  });

  await bus.publish('order.created', { id: 1 });
  await bus.publish('order.food.created', { id: 2 });

  // 'order.*' matches 'order.created', but NOT 'order.food.created'
  expect(singleWildcardReceived).toStrictEqual(['order.created']);

  // 'order.#' matches both 'order.created' and 'order.food.created'
  expect(multiWildcardReceived).toStrictEqual([
    'order.created',
    'order.food.created',
  ]);

  await bus.close();
});

test('4. EventBus - unsubscribe and once option', async () => {
  const bus = new EventBus();
  let normalCount = 0;
  let onceCount = 0;

  const unsubscribe = await bus.subscribe('notification.send', () => {
    normalCount++;
  });

  await bus.subscribe(
    'notification.send',
    () => {
      onceCount++;
    },
    { once: true }
  );

  // First publish
  await bus.publish('notification.send', { msg: 'First' });
  expect(normalCount).toBe(1);
  expect(onceCount).toBe(1);

  // Second publish: once listener should not trigger
  await bus.publish('notification.send', { msg: 'Second' });
  expect(normalCount).toBe(2);
  expect(onceCount).toBe(1);

  // Unsubscribe normal listener
  await unsubscribe();
  await bus.publish('notification.send', { msg: 'Third' });
  expect(normalCount).toBe(2);

  await bus.close();
});

test('5. EventBus - middleware pipeline (tracing and metrics)', async () => {
  const metricsMiddleware = createMetricsMiddleware();
  const tracingMiddleware = createTracingMiddleware({ serviceName: 'order-api' });

  const bus = new EventBus({
    middlewares: [tracingMiddleware, metricsMiddleware],
  });

  let capturedTraceId: string | undefined;
  let capturedCorrelationId: string | undefined;
  let capturedSource: string | undefined;

  await bus.subscribe('inventory.reserved', (event) => {
    capturedTraceId = event.metadata.traceId;
    capturedCorrelationId = event.metadata.correlationId;
    capturedSource = event.metadata.source;
  });

  await bus.publish('inventory.reserved', { sku: 'BURGER-01', qty: 2 });

  // Assert tracing propagation
  expect(capturedTraceId).toBeTruthy();
  expect(capturedCorrelationId).toBeTruthy();
  expect(capturedSource).toBe('order-api');
  expect(capturedTraceId).toBe(capturedCorrelationId);

  // Assert metrics
  const stats = metricsMiddleware.getMetrics();
  expect(stats.publishedCount).toBe(1);
  expect(stats.consumedCount).toBe(1);
  expect(stats.errorCount).toBe(0);
  expect(stats.byTopic['inventory.reserved'].published).toBe(1);
  expect(stats.byTopic['inventory.reserved'].consumed).toBe(1);

  await bus.close();
});

test('6. Transactional Outbox - records events during business transaction', async () => {
  const storage = new InMemoryOutboxStorage();
  const outbox = new TransactionalOutbox(storage);

  const mockDbTransaction = { txId: 'tx-999' };

  const record = await outbox.saveEvent(
    'order.created',
    { orderId: 'ORD-555', total: 120000 },
    {
      metadata: { userId: 'user-42' },
      maxRetries: 3,
    },
    mockDbTransaction
  );

  expect(record.id).toBeTruthy();
  expect(record.eventName).toBe('order.created');
  expect(record.status).toBe('PENDING');
  expect(record.retryCount).toBe(0);
  expect(record.metadata.userId).toBe('user-42');

  const pending = await storage.fetchPending(10);
  expect(pending.length).toBe(1);
  expect(pending[0].id).toBe(record.id);
});

test('7. Transactional Outbox - Dispatcher polls and delivers pending events to EventBus', async () => {
  const storage = new InMemoryOutboxStorage();
  const outbox = new TransactionalOutbox(storage);
  const bus = new EventBus();

  const dispatchedEvents: unknown[] = [];
  await bus.subscribe('order.placed', (event) => {
    dispatchedEvents.push(event.payload);
  });

  // Save 2 events to Outbox
  await outbox.saveEvent('order.placed', { orderId: 'ORD-1' });
  await outbox.saveEvent('order.placed', { orderId: 'ORD-2' });

  const dispatcher = new OutboxDispatcher({
    storage,
    eventBus: bus,
    batchSize: 10,
  });

  const count = await dispatcher.pollOnce();
  expect(count).toBe(2);
  expect(dispatchedEvents.length).toBe(2);

  // All events should now be marked as PUBLISHED
  const remainingPending = await storage.fetchPending(10);
  expect(remainingPending.length).toBe(0);

  const allRecords = await storage.getAll();
  expect(allRecords.every((r) => r.status === 'PUBLISHED')).toBeTruthy();

  await bus.close();
});

test('8. Transactional Outbox - handles retries with exponential backoff on dispatch failure', async () => {
  const storage = new InMemoryOutboxStorage();
  const outbox = new TransactionalOutbox(storage);
  const bus = new EventBus();

  // Subscribe a failing handler to simulate transient failure
  await bus.subscribe('order.failing', () => {
    throw new Error('Downstream network timeout');
  });

  const record = await outbox.saveEvent(
    'order.failing',
    { orderId: 'FAIL-1' },
    { maxRetries: 3 }
  );

  const dispatcher = new OutboxDispatcher({
    storage,
    eventBus: bus,
    backoffFactorMs: 1000,
    maxRetries: 3,
  });

  // 1st attempt fails
  const published = await dispatcher.pollOnce();
  expect(published).toBe(0);

  const updatedRecord = await storage.getById(record.id);
  expect(updatedRecord).toBeTruthy();
  if (!updatedRecord) throw new Error('Expected updated outbox record');
  expect(updatedRecord.status).toBe('PENDING');
  expect(updatedRecord.retryCount).toBe(1);
  expect(updatedRecord.lastError).toBe('Downstream network timeout');
  expect(updatedRecord.nextRetryAt).toBeTruthy();
  if (!updatedRecord.nextRetryAt) throw new Error('Expected nextRetryAt timestamp');
  // nextRetryAt should be set in the future (backoffFactorMs * 2^0 = 1000ms)
  expect(updatedRecord.nextRetryAt.getTime() > Date.now()).toBeTruthy();

  await bus.close();
});

test('9. Transactional Outbox & DLQ - routes to DLQ when max retries exceeded', async () => {
  const storage = new InMemoryOutboxStorage();
  const outbox = new TransactionalOutbox(storage);
  const dlq = new DeadLetterQueue();
  const bus = new EventBus();

  await bus.subscribe('order.fatal', () => {
    throw new Error('Fatal unrecoverable error');
  });

  // Max retries set to 1
  await outbox.saveEvent('order.fatal', { id: 'FATAL-1' }, { maxRetries: 1 });

  const dispatcher = new OutboxDispatcher({
    storage,
    eventBus: bus,
    dlq,
    maxRetries: 1,
  });

  await dispatcher.pollOnce();

  // Storage should mark as FAILED
  const allRecords = await storage.getAll();
  expect(allRecords[0].status).toBe('FAILED');

  // DLQ should have received the record
  const dlqRecords = await dlq.list();
  expect(dlqRecords.length).toBe(1);
  expect(dlqRecords[0].failureReason).toBe('Fatal unrecoverable error');
  expect(dlqRecords[0].topic).toBe('order.fatal');
  expect(dlqRecords[0].status).toBe('QUEUED');

  await bus.close();
});

test('10. Idempotent Consumer - prevents duplicate processing of same event', async () => {
  const idempotencyStorage = new InMemoryIdempotencyStorage();
  let executionCount = 0;
  let duplicateNotified = 0;

  const rawHandler = async (_event: { id: string; payload: { item: string } }) => {
    executionCount++;
  };

  const protectedHandler = createIdempotentHandler<{ item: string }>({
    consumerName: 'order-service',
    storage: idempotencyStorage,
    handler: rawHandler as any,
    onDuplicate: () => {
      duplicateNotified++;
    },
  });

  const eventEnvelope = {
    id: 'evt-uuid-12345',
    name: 'item.purchased',
    payload: { item: 'Laptop' },
    metadata: { timestamp: Date.now() },
    version: 1,
  };

  // First execution: handler executes
  await protectedHandler(eventEnvelope);
  expect(executionCount).toBe(1);
  expect(duplicateNotified).toBe(0);

  // Second execution (duplicate event): handler skipped!
  await protectedHandler(eventEnvelope);
  expect(executionCount).toBe(1);
  expect(duplicateNotified).toBe(1);

  // Different consumer name processes independently
  const emailConsumerHandler = createIdempotentHandler<{ item: string }>({
    consumerName: 'email-notifier',
    storage: idempotencyStorage,
    handler: rawHandler as any,
  });

  await emailConsumerHandler(eventEnvelope);
  expect(executionCount).toBe(2);
});

test('11. Idempotent Consumer - does NOT mark processed if handler throws error', async () => {
  const idempotencyStorage = new InMemoryIdempotencyStorage();
  let attempts = 0;

  const flakyHandler = async () => {
    attempts++;
    if (attempts === 1) {
      throw new Error('Temporary database deadlock');
    }
  };

  const protectedHandler = createIdempotentHandler({
    consumerName: 'inventory-worker',
    storage: idempotencyStorage,
    handler: flakyHandler,
  });

  const eventEnvelope = {
    id: 'evt-flaky-99',
    name: 'stock.deduct',
    payload: {},
    metadata: { timestamp: Date.now() },
    version: 1,
  };

  // 1st attempt throws
  await expect((async () => {
    await protectedHandler(eventEnvelope);
  })()).rejects.toThrow(/Temporary database deadlock/);

  expect(attempts).toBe(1);
  // Not marked as processed
  const isProcessed = await idempotencyStorage.isProcessed('evt-flaky-99', 'inventory-worker');
  expect(isProcessed).toBe(false);

  // 2nd retry attempt succeeds and marks as processed
  await protectedHandler(eventEnvelope);
  expect(attempts).toBe(2);
  const isNowProcessed = await idempotencyStorage.isProcessed('evt-flaky-99', 'inventory-worker');
  expect(isNowProcessed).toBe(true);
});

test('12. Dead Letter Queue - supports replay/redrive to EventBus', async () => {
  const dlq = new DeadLetterQueue();
  const bus = new EventBus();

  const replayedEvents: unknown[] = [];
  await bus.subscribe('payment.refund', (event) => {
    replayedEvents.push(event.payload);
  });

  // Enqueue a failed event into DLQ
  const record = await dlq.sendToDLQ({
    event: {
      id: 'refund-evt-01',
      name: 'payment.refund',
      payload: { refundId: 'REF-1', amount: 50000 },
      metadata: { timestamp: Date.now() },
      version: 1,
    },
    error: new Error('Bank gateway unavailable'),
    topic: 'payment.refund',
    retryCount: 3,
    consumerName: 'refund-processor',
  });

  expect(record.status).toBe('QUEUED');

  // Trigger Replay
  const success = await dlq.replay(record.id, bus);
  expect(success).toBe(true);
  expect(replayedEvents.length).toBe(1);
  // @ts-expect-error cast payload
  expect(replayedEvents[0].refundId).toBe('REF-1');

  // Record status should be updated to REPLAYED
  const updated = await dlq.getById(record.id);
  expect(updated?.status).toBe('REPLAYED');

  // Replaying again returns false
  const repeat = await dlq.replay(record.id, bus);
  expect(repeat).toBe(false);

  await bus.close();
});

test('13. RedisEventBusDriver - mock Redis client verifies XADD and XREADGROUP stream operations', async () => {
  const xaddCalls: Array<{ key: string; args: unknown[] }> = [];
  const xackCalls: Array<{ key: string; group: string; ids: string[] }> = [];

  const mockRedisClient: RedisClientLike = {
    xadd: async (key: string, ...args: unknown[]) => {
      xaddCalls.push({ key, args });
      return '1700000000000-0';
    },
    xgroup: async () => 'OK',
    xreadgroup: async () => {
      // Simulate 1 batch then null to avoid endless polling loop in test
      if (xackCalls.length === 0) {
        return [
          [
            'eventbus:stream:audit.log',
            [
              [
                '1700000000000-0',
                [
                  'event',
                  JSON.stringify({
                    id: '123e4567-e89b-12d3-a456-426614174000',
                    name: 'audit.log',
                    payload: { action: 'USER_LOGIN' },
                    metadata: { timestamp: Date.now() },
                    version: 1,
                  }),
                ],
              ],
            ],
          ],
        ];
      }
      return null;
    },
    xack: async (key: string, group: string, ...ids: string[]) => {
      xackCalls.push({ key, group, ids });
      return 1;
    },
    disconnect: () => {},
  };

  const redisDriver = new RedisEventBusDriver({
    client: mockRedisClient,
    streamPrefix: 'eventbus:stream:',
    blockTimeoutMs: 10,
  });

  const bus = new EventBus({ driver: redisDriver });
  expect(bus.getDriverName()).toBe('redis-streams');

  // Test publishing
  await bus.publish('audit.log', { action: 'USER_LOGIN' });
  expect(xaddCalls.length).toBe(1);
  expect(xaddCalls[0].key).toBe('eventbus:stream:audit.log');

  // Test subscription & ACK
  let receivedAction = '';
  const unsubscribe = await bus.subscribe(
    'audit.log',
    (event) => {
      // @ts-expect-error cast payload
      receivedAction = event.payload.action;
    },
    { once: true }
  );

  // Wait a tick for background polling loop
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(receivedAction).toBe('USER_LOGIN');
  expect(xackCalls.length).toBe(1);
  expect(xackCalls[0].ids[0]).toBe('1700000000000-0');

  await unsubscribe();
  await bus.close();
});

function createMockPrismaOutboxClient() {
  const rows = new Map<string, PrismaOutboxEventRecord>();
  let seq = 0;

  const client: PrismaOutboxClientLike = {
    outboxEvent: {
      upsert: async (args) => {
        const where = args.where as { idempotencyKey: string };
        const existing = Array.from(rows.values()).find(
          (r) => r.idempotencyKey === where.idempotencyKey
        );
        if (existing) return existing;
        const data = args.create as Record<string, unknown>;
        const now = new Date();
        const record: PrismaOutboxEventRecord = {
          id: typeof data.id === 'string' ? data.id : `obx_${++seq}`,
          aggregateType: String(data.aggregateType),
          aggregateId: String(data.aggregateId),
          eventType: String(data.eventType),
          idempotencyKey: String(data.idempotencyKey),
          payload: data.payload,
          ...(data.traceparent !== undefined
            ? { traceparent: data.traceparent as string | null }
            : {}),
          status: String(data.status ?? 'PENDING'),
          attempts: 0,
          lastError: null,
          lockedAt: null,
          processedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        rows.set(record.id, record);
        return record;
      },
      findUnique: async (args) => {
        const where = args.where as { idempotencyKey?: string; id?: string };
        if (where.id) return rows.get(where.id) ?? null;
        return (
          Array.from(rows.values()).find(
            (r) => r.idempotencyKey === where.idempotencyKey
          ) ?? null
        );
      },
      findMany: async (args) => {
        const where = args.where as {
          status?: string;
          OR?: Array<{ status?: string; lockedAt?: { lt: Date } }>;
        };
        const take = typeof args.take === 'number' ? args.take : 50;
        return Array.from(rows.values())
          .filter((r) => {
            if (where.status) return r.status === where.status;
            if (where.OR) {
              return where.OR.some((clause) => {
                if (clause.status === 'PENDING') return r.status === 'PENDING';
                if (clause.status === 'PROCESSING' && clause.lockedAt) {
                  return r.status === 'PROCESSING' && !!r.lockedAt && r.lockedAt < clause.lockedAt.lt;
                }
                return false;
              });
            }
            return true;
          })
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .slice(0, take);
      },
      update: async (args) => {
        const where = args.where as { id: string };
        const data = args.data as Record<string, unknown>;
        const existing = rows.get(where.id);
        if (!existing) throw new Error(`Missing row ${where.id}`);
        const inc = (data.attempts as { increment?: number } | undefined)?.increment;
        const updated: PrismaOutboxEventRecord = {
          ...existing,
          ...(data.status !== undefined ? { status: String(data.status) } : {}),
          ...(inc !== undefined ? { attempts: existing.attempts + inc } : {}),
          ...(data.lastError !== undefined ? { lastError: data.lastError as string | null } : {}),
          ...(data.lockedAt !== undefined ? { lockedAt: data.lockedAt as Date | null } : {}),
          ...(data.processedAt !== undefined ? { processedAt: data.processedAt as Date | null } : {}),
          updatedAt: new Date(),
        };
        rows.set(updated.id, updated);
        return updated;
      },
      updateMany: async (args) => {
        const where = args.where as { id?: string; status?: string };
        const data = args.data as Record<string, unknown>;
        let count = 0;
        for (const [id, row] of rows.entries()) {
          if (where.id && row.id !== where.id) continue;
          if (where.status && row.status !== where.status) continue;
          rows.set(id, {
            ...row,
            ...(data.status !== undefined ? { status: String(data.status) } : {}),
            ...(data.attempts !== undefined ? { attempts: Number(data.attempts) } : {}),
            ...(data.lockedAt !== undefined ? { lockedAt: data.lockedAt as Date | null } : {}),
            ...(data.lastError !== undefined ? { lastError: data.lastError as string | null } : {}),
            updatedAt: new Date(),
          });
          count++;
        }
        return { count };
      },
      groupBy: async () => {
        const counts = new Map<string, number>();
        for (const row of rows.values()) {
          counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
        }
        return Array.from(counts.entries()).map(([status, all]) => ({
          status,
          _count: { _all: all },
        }));
      },
    },
  };

  return { client, rows };
}

test('14. Prisma Outbox - idempotent enqueue with traceparent and P2002 race fallback', async () => {
  const { client, rows } = createMockPrismaOutboxClient();
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  const first = await enqueuePrismaOutboxEvent(client, {
    aggregateType: 'order',
    aggregateId: 'ord-1',
    eventType: 'order.created',
    idempotencyKey: '  ord-1:created  ',
    payload: { total: 100 },
    traceparent,
  });
  const second = await enqueuePrismaOutboxEvent(client, {
    aggregateType: 'order',
    aggregateId: 'ord-1',
    eventType: 'order.created',
    idempotencyKey: 'ord-1:created',
    payload: { total: 100 },
  });

  expect(first?.id).toBeTruthy();
  expect(first?.idempotencyKey).toBe('ord-1:created');
  expect(first?.traceparent).toBe(traceparent);
  expect(second?.id).toBe(first?.id);
  expect(rows.size).toBe(1);

  // Simulate concurrent P2002 unique violation inside upsert
  const racedRecord = first as PrismaOutboxEventRecord;
  const raceClient: PrismaOutboxClientLike = {
    outboxEvent: {
      upsert: async () => {
        const err = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        throw err;
      },
      findUnique: async () => racedRecord,
    },
  };
  const recovered = await enqueuePrismaOutboxEvent(raceClient, {
    aggregateType: 'order',
    aggregateId: 'ord-1',
    eventType: 'order.created',
    idempotencyKey: 'ord-1:created',
    payload: { total: 100 },
  });
  expect(recovered?.id).toBe(racedRecord.id);

  // Fallback when delegate lacks upsert
  const fallbackClient: PrismaOutboxClientLike = {
    outboxEvent: {
      findUnique: async () => null,
      create: async (args) => {
        const data = args.data as Record<string, unknown>;
        return {
          id: 'obx_fallback',
          aggregateType: String(data.aggregateType),
          aggregateId: String(data.aggregateId),
          eventType: String(data.eventType),
          idempotencyKey: String(data.idempotencyKey),
          payload: data.payload,
          status: 'PENDING',
          attempts: 0,
          lastError: null,
          lockedAt: null,
          processedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      },
    },
  };
  const created = await enqueuePrismaOutboxEvent(fallbackClient, {
    aggregateType: 'lead',
    aggregateId: 'lead-1',
    eventType: 'lead.created',
    idempotencyKey: 'lead-1:created',
    payload: {},
  });
  expect(created?.id).toBe('obx_fallback');
});

test('15. Prisma Outbox - stats aggregation (groupBy & count fallback) and failed replay', async () => {
  const { client, rows } = createMockPrismaOutboxClient();
  const base = new Date();
  rows.set('a', {
    id: 'a',
    aggregateType: 'invoice',
    aggregateId: 'inv-1',
    eventType: 'invoice.paid',
    idempotencyKey: 'inv-1:paid',
    payload: {},
    status: 'PENDING',
    attempts: 0,
    lastError: null,
    lockedAt: null,
    processedAt: null,
    createdAt: base,
    updatedAt: base,
  });
  rows.set('b', {
    id: 'b',
    aggregateType: 'invoice',
    aggregateId: 'inv-2',
    eventType: 'invoice.paid',
    idempotencyKey: 'inv-2:paid',
    payload: {},
    status: 'FAILED',
    attempts: 5,
    lastError: 'nats timeout',
    lockedAt: null,
    processedAt: null,
    createdAt: base,
    updatedAt: base,
  });
  rows.set('c', {
    id: 'c',
    aggregateType: 'invoice',
    aggregateId: 'inv-3',
    eventType: 'invoice.paid',
    idempotencyKey: 'inv-3:paid',
    payload: {},
    status: 'PROCESSED',
    attempts: 1,
    lastError: null,
    lockedAt: null,
    processedAt: base,
    createdAt: base,
    updatedAt: base,
  });

  const stats = await getPrismaOutboxStats(client);
  expect(stats.counts).toEqual({
    PENDING: 1,
    PROCESSING: 0,
    PROCESSED: 1,
    FAILED: 1,
    total: 3,
  });
  expect(stats.recentFailed.length).toBe(1);

  const countFallbackStats = await getPrismaOutboxStats({
    outboxEvent: {
      count: async (args) => {
        const status = (args?.where as { status?: string } | undefined)?.status;
        return status === 'FAILED' ? 2 : 1;
      },
    },
  });
  expect(countFallbackStats.counts).toEqual({
    PENDING: 1,
    PROCESSING: 1,
    PROCESSED: 1,
    FAILED: 2,
    total: 5,
  });

  const replayedCount = await replayFailedPrismaOutboxEvents(client, 'b');
  expect(replayedCount).toBe(1);
  expect(rows.get('b')?.status).toBe('PENDING');
  expect(rows.get('b')?.attempts).toBe(0);
  expect(rows.get('b')?.lastError).toBeNull();
});

test('16. PrismaOutboxStorage - integrates with TransactionalOutbox and OutboxDispatcher', async () => {
  const { client, rows } = createMockPrismaOutboxClient();
  const storage = new PrismaOutboxStorage({
    client,
    defaultAggregateType: 'contract',
    maxRetries: 2,
  });
  const outbox = new TransactionalOutbox(storage);
  const bus = new EventBus();

  const received: Array<{ eventName: string; traceparent?: unknown }> = [];
  await bus.subscribe('contract.settled', (event) => {
    received.push({ eventName: event.name, traceparent: event.metadata.traceparent });
  });

  await outbox.saveEvent(
    'contract.settled',
    { contractId: 'ct-42' },
    {
      metadata: {
        aggregateId: 'ct-42',
        traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
      },
    },
    client
  );

  // Add a stale PROCESSING row to ensure recovery works
  const staleTime = new Date(Date.now() - 120_000);
  rows.set('stale-1', {
    id: 'stale-1',
    aggregateType: 'contract',
    aggregateId: 'ct-99',
    eventType: 'contract.settled',
    idempotencyKey: 'ct-99:settled',
    payload: { contractId: 'ct-99' },
    status: 'PROCESSING',
    attempts: 0,
    lastError: null,
    lockedAt: staleTime,
    processedAt: null,
    createdAt: staleTime,
    updatedAt: staleTime,
  });

  const dispatcher = new OutboxDispatcher({ storage, eventBus: bus, batchSize: 10 });
  const dispatched = await dispatcher.pollOnce();
  expect(dispatched).toBe(2);
  expect(received.length).toBe(2);

  const statsAfter = await storage.getStats();
  expect(statsAfter.counts.PROCESSED).toBe(2);
  expect(statsAfter.counts.PENDING).toBe(0);

  await bus.close();
});
