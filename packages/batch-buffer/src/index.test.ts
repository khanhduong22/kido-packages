import { describe, it, beforeEach, afterEach, expect } from 'bun:test';
import {
  HybridBatcher,
  MemoryBackend,
  RedisBackend,
  MockRedisClient,
  BufferedAuditStorageAdapter,
  BatchBufferOverflowError,
  BatchBufferShutdownError,
} from './index';
import {
  MemoryStorageAdapter,
  AuditEntry,
  GENESIS_HASH,
  createAuditEntry,
} from '@kido/audit-trail';

// Helper sleep function
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('@kido/batch-buffer Test Suite', () => {
  // ---------------------------------------------------------------------------
  // 1. Dual Trigger: Size Trigger & Time Window Trigger
  // ---------------------------------------------------------------------------
  describe('1. Dual Trigger (Size + Time Window)', () => {
    it('1.1 should immediately flush when buffer hits maxBatchSize (50 items)', async () => {
      const flushedBatches: string[][] = [];

      const batcher = new HybridBatcher<string>({
        maxBatchSize: 50,
        maxWaitMs: 10000, // 10 seconds - will not trigger by time in this test
        flusher: (batch) => {
          flushedBatches.push(batch);
        },
      });

      // Push 49 items: size trigger should NOT fire yet
      for (let i = 1; i <= 49; i++) {
        await batcher.push(`item-${i}`);
      }

      expect(flushedBatches.length).toBe(0);
      expect(await batcher.size()).toBe(49);

      // Push 50th item: size trigger MUST fire immediately
      await batcher.push('item-50');

      // Wait brief microtask for async flush
      await sleep(10);

      expect(flushedBatches.length).toBe(1);
      expect(flushedBatches[0].length).toBe(50);
      expect(flushedBatches[0][0]).toBe('item-1');
      expect(flushedBatches[0][49]).toBe('item-50');
      expect(await batcher.size()).toBe(0);

      await batcher.shutdown();
    });

    it('1.2 should flush multiple consecutive batches when large bulk items are inserted', async () => {
      const flushedBatches: number[][] = [];

      const batcher = new HybridBatcher<number>({
        maxBatchSize: 50,
        maxWaitMs: 10000,
        flusher: (batch) => {
          flushedBatches.push(batch);
        },
      });

      // Bulk push 125 items
      const items = Array.from({ length: 125 }, (_, i) => i + 1);
      await batcher.pushMany(items);

      await sleep(20);

      // Should have flushed 2 batches of 50 = 100 items, leaving 25 items in queue
      expect(flushedBatches.length).toBe(2);
      expect(flushedBatches[0].length).toBe(50);
      expect(flushedBatches[1].length).toBe(50);
      expect(await batcher.size()).toBe(25);

      // Drain remaining 25 items
      await batcher.drain();
      expect(flushedBatches.length).toBe(3);
      expect(flushedBatches[2].length).toBe(25);
      expect(await batcher.size()).toBe(0);

      await batcher.shutdown();
    });

    it('1.3 should flush automatically when maxWaitMs expires even with few items (anti-stale data)', async () => {
      const flushedBatches: string[][] = [];

      const batcher = new HybridBatcher<string>({
        maxBatchSize: 50,
        maxWaitMs: 80, // Short 80ms window for testing
        flusher: (batch) => {
          flushedBatches.push(batch);
        },
      });

      // Push only 3 items (< 50)
      await batcher.push('low-traffic-item-1');
      await batcher.push('low-traffic-item-2');
      await batcher.push('low-traffic-item-3');

      expect(flushedBatches.length).toBe(0);
      expect(await batcher.size()).toBe(3);

      // Wait for time window trigger to fire
      await sleep(150);

      expect(flushedBatches.length).toBe(1);
      expect(flushedBatches[0].length).toBe(3);
      expect(flushedBatches[0]).toStrictEqual([
        'low-traffic-item-1',
        'low-traffic-item-2',
        'low-traffic-item-3',
      ]);
      expect(await batcher.size()).toBe(0);

      await batcher.shutdown();
    });

    it('1.4 should reset timer window after each flush to prevent premature time flush', async () => {
      const flushTimestamps: number[] = [];

      const batcher = new HybridBatcher<number>({
        maxBatchSize: 5,
        maxWaitMs: 100,
        flusher: () => {
          flushTimestamps.push(Date.now());
        },
      });

      // Push 5 items to trigger SIZE flush
      await batcher.pushMany([1, 2, 3, 4, 5]);
      await sleep(10);
      expect(flushTimestamps.length).toBe(1);

      // Push 1 item: timer starts fresh at ~t=10ms, should fire at ~t=110ms
      await batcher.push(6);
      await sleep(50); // t=60ms (not yet 100ms)
      expect(flushTimestamps.length).toBe(1);

      await sleep(80); // t=140ms (now 100ms has elapsed since push(6))
      expect(flushTimestamps.length).toBe(2);

      await batcher.shutdown();
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Concurrency Mutex & Flush Lock (No Overlapping / Duplicate Writes)
  // ---------------------------------------------------------------------------
  describe('2. Concurrency Mutex & Flush Lock', () => {
    it('2.1 should guarantee that only ONE flush runs at any time even under concurrent pressure', async () => {
      let activeFlushes = 0;
      let maxConcurrentFlushes = 0;
      const flushedItems: number[] = [];

      const batcher = new HybridBatcher<number>({
        maxBatchSize: 10,
        maxWaitMs: 50,
        flusher: async (batch) => {
          activeFlushes++;
          maxConcurrentFlushes = Math.max(maxConcurrentFlushes, activeFlushes);

          // Simulate realistic async DB Bulk Insert latency
          await sleep(30);

          flushedItems.push(...batch);
          activeFlushes--;
        },
      });

      // Concurrently push 50 items and trigger multiple manual flush calls
      await Promise.all([
        (async () => {
          for (let i = 0; i < 25; i++) {
            await batcher.push(i);
          }
        })(),
        (async () => {
          for (let i = 25; i < 50; i++) {
            await batcher.push(i);
          }
        })(),
        batcher.flush(),
        batcher.flush(),
      ]);

      await batcher.drain();

      // Mutex lock assertion: concurrent flushes MUST NEVER exceed 1
      expect(maxConcurrentFlushes).toBe(1);
      expect(activeFlushes).toBe(0);

      // Verify all 50 items were flushed without loss
      expect(flushedItems.length).toBe(50);
      expect(new Set(flushedItems).size).toBe(50);

      await batcher.shutdown();
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Backpressure Guard (DROP_OLDEST, DROP_NEWEST, THROW_ERROR)
  // ---------------------------------------------------------------------------
  describe('3. Backpressure Guard', () => {
    it('3.1 should evict oldest items when policy is DROP_OLDEST on queue overflow', async () => {
      let backpressureEventFired = false;
      let droppedByEvent = 0;

      const batcher = new HybridBatcher<number>({
        maxBatchSize: 100, // Large so size trigger doesn't flush automatically
        maxWaitMs: 10000,
        maxQueueCapacity: 5,
        backpressurePolicy: 'DROP_OLDEST',
        onBackpressure: (dropped, policy) => {
          backpressureEventFired = true;
          droppedByEvent = dropped;
          expect(policy).toBe('DROP_OLDEST');
        },
        flusher: () => {},
      });

      // Push 5 items (queue full: [1, 2, 3, 4, 5])
      await batcher.pushMany([1, 2, 3, 4, 5]);
      expect(await batcher.size()).toBe(5);

      // Push 3 more items: items 1, 2, 3 must be evicted, queue has [4, 5, 6, 7, 8]
      await batcher.pushMany([6, 7, 8]);
      expect(await batcher.size()).toBe(5);

      const remaining = await batcher.peek();
      expect(remaining).toStrictEqual([4, 5, 6, 7, 8]);
      expect(backpressureEventFired).toBe(true);
      expect(droppedByEvent).toBe(3);

      const metrics = batcher.getMetrics();
      expect(metrics.droppedItemsCount).toBe(3);

      await batcher.shutdown();
    });

    it('3.2 should reject incoming newest items when policy is DROP_NEWEST on queue overflow', async () => {
      let backpressureEventFired = false;

      const batcher = new HybridBatcher<number>({
        maxBatchSize: 100,
        maxWaitMs: 10000,
        maxQueueCapacity: 5,
        backpressurePolicy: 'DROP_NEWEST',
        onBackpressure: (dropped, policy) => {
          backpressureEventFired = true;
          expect(dropped).toBe(3);
          expect(policy).toBe('DROP_NEWEST');
        },
        flusher: () => {},
      });

      // Fill buffer to capacity
      await batcher.pushMany([1, 2, 3, 4, 5]);

      // Try pushing 3 more items: they must be rejected
      await batcher.pushMany([6, 7, 8]);

      expect(await batcher.size()).toBe(5);
      const remaining = await batcher.peek();
      expect(remaining).toStrictEqual([1, 2, 3, 4, 5]);
      expect(backpressureEventFired).toBe(true);

      const metrics = batcher.getMetrics();
      expect(metrics.droppedItemsCount).toBe(3);

      await batcher.shutdown();
    });

    it('3.3 should throw BatchBufferOverflowError when policy is THROW_ERROR on queue overflow', async () => {
      const batcher = new HybridBatcher<number>({
        maxBatchSize: 100,
        maxWaitMs: 10000,
        maxQueueCapacity: 5,
        backpressurePolicy: 'THROW_ERROR',
        flusher: () => {},
      });

      await batcher.pushMany([1, 2, 3, 4, 5]);

      let thrown: unknown;
      try {
        await batcher.push(6);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(BatchBufferOverflowError);
      const overflowErr = thrown as BatchBufferOverflowError;
      expect(overflowErr.capacity).toBe(5);
      expect(overflowErr.currentSize).toBe(5);

      const metrics = batcher.getMetrics();
      expect(metrics.droppedItemsCount).toBe(1);
      expect(metrics.errorCount).toBe(1);

      await batcher.shutdown();
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Graceful Shutdown & Drain
  // ---------------------------------------------------------------------------
  describe('4. Graceful Shutdown & Drain', () => {
    it('4.1 should drain all pending items cleanly upon shutdown without losing any record', async () => {
      const flushed: number[] = [];

      const batcher = new HybridBatcher<number>({
        maxBatchSize: 10,
        maxWaitMs: 30000, // Long window
        flusher: (batch) => {
          flushed.push(...batch);
        },
      });

      // Push 25 items (not a multiple of 10)
      for (let i = 1; i <= 25; i++) {
        await batcher.push(i);
      }

      await sleep(10);
      // Batches 1 and 2 (20 items) flushed by size; 5 items pending in buffer
      expect(await batcher.size()).toBe(5);

      // Perform graceful shutdown
      await batcher.shutdown();

      // Buffer must be empty and all 25 items received by flusher
      expect(await batcher.size()).toBe(0);
      expect(flushed.length).toBe(25);
      expect(flushed[24]).toBe(25);
      expect(batcher.getStatus()).toBe('stopped');

      // Subsequent pushes should be rejected
      await expect(batcher.push(26)).rejects.toBeInstanceOf(BatchBufferShutdownError);
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Telemetry Metrics
  // ---------------------------------------------------------------------------
  describe('5. Telemetry Metrics', () => {
    it('5.1 should accurately track flushedBatchesCount, flushedItemsCount, and lastFlushDurationMs', async () => {
      const batcher = new HybridBatcher<string>({
        maxBatchSize: 10,
        maxWaitMs: 10000,
        flusher: async () => {
          await sleep(5);
        },
      });

      await batcher.pushMany(Array.from({ length: 30 }, (_, i) => `item-${i}`));
      await sleep(25);

      const metrics = batcher.getMetrics();
      expect(metrics.flushedBatchesCount).toBe(3);
      expect(metrics.flushedItemsCount).toBe(30);
      expect(metrics.errorCount).toBe(0);
      expect(metrics.droppedItemsCount).toBe(0);
      expect(typeof metrics.lastFlushTimestamp === 'number').toBeTruthy();
      expect(metrics.lastFlushDurationMs !== null && metrics.lastFlushDurationMs >= 0).toBeTruthy();

      batcher.resetMetrics();
      const resetSnapshot = batcher.getMetrics();
      expect(resetSnapshot.flushedBatchesCount).toBe(0);
      expect(resetSnapshot.flushedItemsCount).toBe(0);

      await batcher.shutdown();
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Storage Backends: MemoryBackend & RedisBackend
  // ---------------------------------------------------------------------------
  describe('6. Storage Backends (Memory & Redis)', () => {
    it('6.1 MemoryBackend should handle FIFO popBatch, peek, dropOldest, and clear properly', async () => {
      const backend = new MemoryBackend<string>({ compactionThreshold: 4 });

      backend.push(['a', 'b', 'c', 'd', 'e']);
      expect(backend.size()).toBe(5);

      const peeked = backend.peek(2);
      expect(peeked).toStrictEqual(['a', 'b']);
      expect(backend.size()).toBe(5);

      const batch = backend.popBatch(3);
      expect(batch).toStrictEqual(['a', 'b', 'c']);
      expect(backend.size()).toBe(2);

      backend.dropOldest(1);
      expect(backend.size()).toBe(1);
      expect(backend.peek()).toStrictEqual(['e']);

      backend.clear();
      expect(backend.size()).toBe(0);
    });

    it('6.2 RedisBackend with MockRedisClient should perform atomic batch popping and list operations', async () => {
      const mockClient = new MockRedisClient();
      const redisBackend = new RedisBackend<string>({
        client: mockClient,
        queueKey: 'test:audit:queue',
        useLuaScript: true,
      });

      await redisBackend.push(['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5']);
      expect(await redisBackend.size()).toBe(5);

      const peekItems = await redisBackend.peek(3);
      expect(peekItems).toStrictEqual(['msg-1', 'msg-2', 'msg-3']);

      // Atomic pop batch of 3
      const popped = await redisBackend.popBatch(3);
      expect(popped).toStrictEqual(['msg-1', 'msg-2', 'msg-3']);
      expect(await redisBackend.size()).toBe(2);

      // Remaining items
      const remaining = await redisBackend.popBatch(10);
      expect(remaining).toStrictEqual(['msg-4', 'msg-5']);
      expect(await redisBackend.size()).toBe(0);

      await redisBackend.clear();
    });

    it('6.3 HybridBatcher should operate seamlessly with RedisBackend', async () => {
      const mockClient = new MockRedisClient();
      const redisBackend = new RedisBackend<number>({
        client: mockClient,
        queueKey: 'distributed:jobs',
      });

      const flushed: number[] = [];
      const batcher = new HybridBatcher<number>({
        backend: redisBackend,
        maxBatchSize: 5,
        maxWaitMs: 10000,
        flusher: (batch) => {
          flushed.push(...batch);
        },
      });

      await batcher.pushMany([10, 20, 30, 40, 50]);
      await sleep(15);

      expect(flushed.length).toBe(5);
      expect(flushed).toStrictEqual([10, 20, 30, 40, 50]);
      expect(await batcher.size()).toBe(0);

      await batcher.shutdown();
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Error Handling & Retry Logic
  // ---------------------------------------------------------------------------
  describe('7. Error Recovery & Retry Strategy', () => {
    it('7.1 should retry failed flushes when retryOnFailure is enabled and succeed on recovery', async () => {
      let attempts = 0;

      const batcher = new HybridBatcher<string>({
        maxBatchSize: 2,
        maxWaitMs: 10000,
        retryOnFailure: true,
        maxRetries: 2,
        retryDelayMs: 10,
        flusher: async () => {
          attempts++;
          if (attempts < 3) {
            throw new Error(`Transient DB connection drop (attempt ${attempts})`);
          }
        },
      });

      await batcher.pushMany(['log-1', 'log-2']);
      await sleep(50);

      expect(attempts).toBe(3);
      const metrics = batcher.getMetrics();
      expect(metrics.flushedBatchesCount).toBe(1);
      expect(metrics.errorCount).toBe(2); // 2 transient errors before success

      await batcher.shutdown();
    });

    it('7.2 should invoke onError handler when flush fails exhaustively', async () => {
      let caughtError: Error | null = null;
      let failedBatch: string[] = [];

      const batcher = new HybridBatcher<string>({
        maxBatchSize: 2,
        maxWaitMs: 10000,
        flusher: async () => {
          throw new Error('Downstream DB fatal disk error');
        },
        onError: (err, batch) => {
          caughtError = err;
          failedBatch = batch;
        },
      });

      await batcher.pushMany(['err-1', 'err-2']);
      await sleep(20);

      expect(caughtError !== null).toBeTruthy();
      expect((caughtError as Error).message).toBe('Downstream DB fatal disk error');
      expect(failedBatch).toStrictEqual(['err-1', 'err-2']);

      await batcher.shutdown();
    });
  });

  // ---------------------------------------------------------------------------
  // 8. BufferedAuditStorageAdapter with @kido/audit-trail
  // ---------------------------------------------------------------------------
  describe('8. BufferedAuditStorageAdapter (@kido/audit-trail)', () => {
    const dummyActor = {
      userId: 'usr_cashier_01',
      role: 'CASHIER',
      ipAddress: '192.168.1.100',
      userAgent: 'Sunmi-POS',
      branchId: 'BRANCH_D1',
    };

    it('8.1 should provide Read-Your-Own-Writes immediate visibility via getAll() and getById()', async () => {
      const underlyingStorage = new MemoryStorageAdapter();
      const bufferedAdapter = new BufferedAuditStorageAdapter(underlyingStorage, {
        maxBatchSize: 50,
        maxWaitMs: 30000, // Not flushed yet
      });

      const entry1 = createAuditEntry(
        {
          actor: dummyActor,
          action: 'ORDER_CREATE',
          entityId: 'ORD_001',
          payload: { totalAmount: 150000 },
        },
        GENESIS_HASH
      );

      const entry2 = createAuditEntry(
        {
          actor: dummyActor,
          action: 'PRICE_OVERRIDE',
          entityId: 'ORD_001',
          payload: { discount: 5000 },
        },
        entry1.currentHash
      );

      // Append 2 entries: they are buffered in memory and not yet flushed to underlying storage
      await bufferedAdapter.append(entry1);
      await bufferedAdapter.append(entry2);

      // Underlying storage should have 0 records
      expect(underlyingStorage.getAll().length).toBe(0);

      // But bufferedAdapter.getAll() should return all 2 records immediately!
      const visibleEntries = await bufferedAdapter.getAll();
      expect(visibleEntries.length).toBe(2);
      expect(visibleEntries[0].id).toBe(entry1.id);
      expect(visibleEntries[1].id).toBe(entry2.id);

      // getById() should also find pending buffered record
      const fetched = await bufferedAdapter.getById(entry2.id);
      expect(fetched !== null).toBeTruthy();
      expect(fetched?.id).toBe(entry2.id);

      // Flush to underlying storage
      await bufferedAdapter.flush();

      // Now underlying storage also has both records
      expect(underlyingStorage.getAll().length).toBe(2);

      await bufferedAdapter.shutdown();
    });

    it('8.2 should automatically flush batch of 50 audit entries to underlying storage upon reaching size trigger', async () => {
      const underlyingStorage = new MemoryStorageAdapter();
      const bufferedAdapter = new BufferedAuditStorageAdapter(underlyingStorage, {
        maxBatchSize: 50,
        maxWaitMs: 30000,
      });

      let prevHash = GENESIS_HASH;
      const entries: AuditEntry[] = [];
      for (let i = 1; i <= 50; i++) {
        const entry = createAuditEntry(
          {
            actor: dummyActor,
            action: 'ORDER_CREATE',
            entityId: `ORD_${i}`,
            payload: { itemIndex: i },
          },
          prevHash
        );
        entries.push(entry);
        prevHash = entry.currentHash;
      }

      // Append 50 entries
      await bufferedAdapter.appendBatch(entries);
      await sleep(15);

      // Must have flushed to underlying storage automatically!
      const persisted = underlyingStorage.getAll();
      expect(persisted.length).toBe(50);
      expect(persisted[0].entityId).toBe('ORD_1');
      expect(persisted[49].entityId).toBe('ORD_50');

      const metrics = bufferedAdapter.getMetrics();
      expect(metrics.flushedBatchesCount).toBe(1);
      expect(metrics.flushedItemsCount).toBe(50);

      await bufferedAdapter.shutdown();
    });
  });
});
