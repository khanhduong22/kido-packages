import { test, expect } from 'bun:test';
import {
  ConflictResolver,
  DefaultNetworkDetector,
  ISyncRemoteAdapter,
  MemoryOutboxStorage,
  OfflinePOSStore,
  OutboxQueue,
  SyncEngine,
  SyncPushResult,
  compareUUIDv7,
  isValidUUIDv7,
  uuidv7,
  uuidv7Timestamp,
} from './index';

// ==========================================
// TEST SUITE 1: UUIDv7 RFC 9562 & MONOTONICITY
// ==========================================

test('UUIDv7: generates valid RFC 9562 UUIDv7 format with correct version and variant', () => {
  const id = uuidv7();
  expect(isValidUUIDv7(id), `Generated ID "${id}" should be a valid UUIDv7`).toBeTruthy();

  // Check version field is 7
  const parts = id.split('-');
  expect(parts.length).toBe(5);
  expect(parts[2][0], 'Version must be 7').toBe('7');

  // Check variant is 8, 9, a, or b (RFC 4122/9562 variant 10xx)
  const variantChar = parts[3][0].toLowerCase();
  expect(['8', '9', 'a', 'b'].includes(variantChar), `Variant char must be one of 8, 9, a, b. Got: ${variantChar}`).toBeTruthy();
});

test('UUIDv7: timestamp extraction matches current time and respects custom timestamp', () => {
  const customTime = 1700000000000; // Fixed timestamp
  const idWithCustom = uuidv7(customTime);
  const extracted = uuidv7Timestamp(idWithCustom);
  expect(extracted).toBe(customTime);

  const now = Date.now();
  const currentId = uuidv7();
  const currentExtracted = uuidv7Timestamp(currentId);
  expect(Math.abs(currentExtracted - now) <= 100, `Extracted timestamp ${currentExtracted} should be close to now ${now}`).toBeTruthy();
});

test('UUIDv7: generates strictly monotonic increasing IDs in rapid succession', () => {
  const ids: string[] = [];
  for (let i = 0; i < 50; i++) {
    ids.push(uuidv7());
  }

  for (let i = 1; i < ids.length; i++) {
    const prev = ids[i - 1];
    const curr = ids[i];
    const cmp = compareUUIDv7(prev, curr);
    expect(cmp, `Expected prev (${prev}) < curr (${curr}) for monotonic sequence`).toBe(-1);
  }
});

// ==========================================
// TEST SUITE 2: OUTBOX QUEUE & FIFO ORDERING
// ==========================================

test('OutboxQueue: enqueues mutations and preserves chronological order', async () => {
  const storage = new MemoryOutboxStorage();
  const queue = new OutboxQueue(storage);

  const t1 = 1700000000000;
  const t2 = 1700000001000;
  const t3 = 1700000002000;

  // Insert out of order
  await queue.enqueue({
    entityType: 'ORDER',
    action: 'CREATE',
    payload: { orderNo: 2 },
    timestamp: t2,
  });
  await queue.enqueue({
    entityType: 'ORDER',
    action: 'CREATE',
    payload: { orderNo: 1 },
    timestamp: t1,
  });
  await queue.enqueue({
    entityType: 'ORDER',
    action: 'CREATE',
    payload: { orderNo: 3 },
    timestamp: t3,
  });

  const pending = await queue.getPending();
  expect(pending.length).toBe(3);
  expect(pending[0].payload.orderNo).toBe(1);
  expect(pending[1].payload.orderNo).toBe(2);
  expect(pending[2].payload.orderNo).toBe(3);
});

test('OutboxQueue: transitions mutation states (PENDING -> SYNCING -> SYNCED / FAILED)', async () => {
  const queue = new OutboxQueue(new MemoryOutboxStorage());

  const m1 = await queue.enqueue({
    entityType: 'PRODUCT',
    action: 'UPDATE',
    payload: { price: 50000 },
  });

  expect(m1.status).toBe('PENDING');
  expect(m1.retryCount).toBe(0);

  // Mark syncing
  await queue.markSyncing([m1.id]);
  let updated = await queue.getById(m1.id);
  expect(updated?.status).toBe('SYNCING');
  expect(updated?.lastAttemptAt !== undefined).toBeTruthy();

  // Mark failed (retryable)
  await queue.markFailed(m1.id, 'Network timeout', false);
  updated = await queue.getById(m1.id);
  expect(updated?.status).toBe('PENDING');
  expect(updated?.retryCount).toBe(1);
  expect(updated?.error).toBe('Network timeout');

  // Mark synced
  await queue.markSynced(m1.id, 42);
  updated = await queue.getById(m1.id);
  expect(updated?.status).toBe('SYNCED');
  expect(updated?.version).toBe(42);
  expect(updated?.error).toBe(undefined);
});

test('OutboxQueue: statistics summary and purging synced records', async () => {
  const queue = new OutboxQueue(new MemoryOutboxStorage());

  const m1 = await queue.enqueue({ entityType: 'A', action: 'CREATE', payload: {}, timestamp: 1000 });
  const m2 = await queue.enqueue({ entityType: 'B', action: 'CREATE', payload: {}, timestamp: 1000 });
  await queue.markSynced(m1.id);

  let stats = await queue.getStats();
  expect(stats.synced).toBe(1);
  expect(stats.pending).toBe(1);
  expect(stats.total).toBe(2);

  // Purge synced
  const purged = await queue.purgeSynced(0); // purge all past synced
  expect(purged).toBe(1);

  stats = await queue.getStats();
  expect(stats.synced).toBe(0);
  expect(stats.pending).toBe(1);
  expect(stats.total).toBe(1);
});

// ==========================================
// TEST SUITE 3: SYNC ENGINE & EXPONENTIAL BACKOFF
// ==========================================

test('SyncEngine: performs batch push to remote adapter when online', async () => {
  const storage = new MemoryOutboxStorage();
  const queue = new OutboxQueue(storage);
  const network = new DefaultNetworkDetector({ initialOnline: true });

  await queue.enqueue({ entityType: 'USER', action: 'CREATE', payload: { name: 'Alice' } });
  await queue.enqueue({ entityType: 'USER', action: 'CREATE', payload: { name: 'Bob' } });

  const pushedBatches: string[][] = [];
  const mockRemote: ISyncRemoteAdapter = {
    async push(mutations) {
      pushedBatches.push(mutations.map((m) => m.id));
      return mutations.map((m) => ({
        mutationId: m.id,
        success: true,
        serverVersion: 10,
      }));
    },
  };

  const engine = new SyncEngine({
    storage,
    remote: mockRemote,
    networkDetector: network,
    batchSize: 10,
  });

  const results = await engine.syncNow();
  expect(results.length).toBe(2);
  expect(pushedBatches.length).toBe(1);
  expect(pushedBatches[0].length).toBe(2);

  const remainingPending = await storage.getPending();
  expect(remainingPending.length).toBe(0);

  const stats = await queue.getStats();
  expect(stats.synced).toBe(2);
  expect(stats.pending).toBe(0);
});

test('SyncEngine: pauses sync when offline and resumes when reconnected', async () => {
  const storage = new MemoryOutboxStorage();
  const queue = new OutboxQueue(storage);
  const network = new DefaultNetworkDetector({ initialOnline: false });

  await queue.enqueue({ entityType: 'ITEM', action: 'CREATE', payload: {} });

  let pushCalled = false;
  const mockRemote: ISyncRemoteAdapter = {
    async push(mutations) {
      pushCalled = true;
      return mutations.map((m) => ({ mutationId: m.id, success: true }));
    },
  };

  const engine = new SyncEngine({
    storage,
    remote: mockRemote,
    networkDetector: network,
  });

  // Offline: should return empty and not call push
  const offlineResults = await engine.syncNow();
  expect(offlineResults.length).toBe(0);
  expect(pushCalled).toBe(false);

  // Switch to online
  network.setOnline(true);
  const onlineResults = await engine.syncNow();
  expect(onlineResults.length).toBe(1);
  expect(pushCalled).toBe(true);
});

test('SyncEngine: exponential backoff calculation and retry handling on remote failure', async () => {
  const storage = new MemoryOutboxStorage();
  const queue = new OutboxQueue(storage);
  const network = new DefaultNetworkDetector({ initialOnline: true });

  const m = await queue.enqueue({ entityType: 'PAYMENT', action: 'CREATE', payload: {} });

  const mockRemote: ISyncRemoteAdapter = {
    async push(mutations) {
      return mutations.map((item) => ({
        mutationId: item.id,
        success: false,
        error: '503 Service Unavailable',
      }));
    },
  };

  const engine = new SyncEngine({
    storage,
    remote: mockRemote,
    networkDetector: network,
    initialBackoffMs: 1000,
    maxBackoffMs: 16000,
    backoffMultiplier: 2,
    maxRetries: 3,
  });

  // Check exponential backoff delays
  const b0 = engine.calculateBackoff(0);
  expect(b0 >= 1000 && b0 <= 1200, `Expected ~1000ms delay, got ${b0}`).toBeTruthy();
  const b1 = engine.calculateBackoff(1);
  expect(b1 >= 2000 && b1 <= 2400, `Expected ~2000ms delay, got ${b1}`).toBeTruthy();
  const b2 = engine.calculateBackoff(2);
  expect(b2 >= 4000 && b2 <= 4800, `Expected ~4000ms delay, got ${b2}`).toBeTruthy();
  const b5 = engine.calculateBackoff(5);
  expect(b5 <= 18000, `Expected capped delay around maxBackoff, got ${b5}`).toBeTruthy();

  // First failed sync: retryCount becomes 1
  await engine.syncNow();
  let item = await queue.getById(m.id);
  expect(item?.retryCount).toBe(1);
  expect(item?.status).toBe('PENDING');

  // Second failed sync: retryCount becomes 2
  await engine.syncNow();
  item = await queue.getById(m.id);
  expect(item?.retryCount).toBe(2);

  // Third failed sync: reaches maxRetries (3), marks terminal FAILED
  await engine.syncNow();
  item = await queue.getById(m.id);
  expect(item?.retryCount).toBe(3);
  expect(item?.status).toBe('FAILED');
});

// ==========================================
// TEST SUITE 4: CONFLICT RESOLVER (LWW, VECTOR CLOCK, APPEND-ONLY)
// ==========================================

test('ConflictResolver: Last-Write-Wins resolves based on newer timestamp and version', () => {
  const local = {
    id: 'entity-1',
    data: { title: 'Local Version' },
    version: 1,
    updatedAt: 2000,
  };
  const remote = {
    id: 'entity-1',
    data: { title: 'Remote Version' },
    version: 2,
    updatedAt: 1000,
  };

  // Local timestamp is newer (2000 > 1000), local wins
  const res1 = ConflictResolver.resolve(local, remote, 'LAST_WRITE_WINS');
  expect(res1.winner).toBe('local');
  expect(res1.entity.data.title).toBe('Local Version');
  expect(res1.entity.version).toBe(3); // Bumped version

  // Remote timestamp is newer (3000 > 2000), remote wins
  const remoteNewer = { ...remote, updatedAt: 3000 };
  const res2 = ConflictResolver.resolve(local, remoteNewer, 'LAST_WRITE_WINS');
  expect(res2.winner).toBe('remote');
  expect(res2.entity.data.title).toBe('Remote Version');
});

test('ConflictResolver: Vector Clocks detects dominance and concurrent edits', () => {
  // Local dominates: [nodeA: 2, nodeB: 1] > [nodeA: 1, nodeB: 1]
  const rel1 = ConflictResolver.compareVectorClocks(
    { nodeA: 2, nodeB: 1 },
    { nodeA: 1, nodeB: 1 }
  );
  expect(rel1).toBe('LOCAL_DOMINATES');

  // Remote dominates: [nodeA: 1, nodeB: 1] < [nodeA: 1, nodeB: 2]
  const rel2 = ConflictResolver.compareVectorClocks(
    { nodeA: 1, nodeB: 1 },
    { nodeA: 1, nodeB: 2 }
  );
  expect(rel2).toBe('REMOTE_DOMINATES');

  // Concurrent: [nodeA: 2, nodeB: 1] vs [nodeA: 1, nodeB: 2]
  const rel3 = ConflictResolver.compareVectorClocks(
    { nodeA: 2, nodeB: 1 },
    { nodeA: 1, nodeB: 2 }
  );
  expect(rel3).toBe('CONCURRENT');

  // Vector clock merge
  const merged = ConflictResolver.mergeVectorClocks(
    { nodeA: 2, nodeB: 1, nodeC: 0 },
    { nodeA: 1, nodeB: 3, nodeC: 5 }
  );
  expect(merged).toStrictEqual({ nodeA: 2, nodeB: 3, nodeC: 5 });
});

test('ConflictResolver: Append-Only preserves financial entries and creates compensating adjustments', () => {
  const localFinancial = {
    id: 'inv-101',
    isFinancial: true,
    data: { amount: 150000, customer: 'Nguyen Van A' },
    version: 1,
    updatedAt: 1000,
  };
  const remoteFinancial = {
    id: 'inv-101',
    isFinancial: true,
    data: { amount: 120000, customer: 'Nguyen Van A' },
    version: 2,
    updatedAt: 1500,
  };

  const res = ConflictResolver.resolve(localFinancial, remoteFinancial);
  expect(res.isAppendOnly).toBe(true);
  expect(res.winner).toBe('merged');

  // Must generate supplementary adjustment record for the 30,000 VND delta
  expect(res.supplementaryRecords && res.supplementaryRecords.length === 1).toBeTruthy();
  if (!res.supplementaryRecords) throw new Error('Expected supplementaryRecords');
  const adj = res.supplementaryRecords[0];
  expect(adj.isFinancial).toBe(true);
  expect((adj.data as Record<string, unknown>).adjustmentDelta).toBe(30000);
});

// ==========================================
// TEST SUITE 5: OFFLINE POS STORE & RECEIPT & VIETQR
// ==========================================

test('OfflinePOSStore: creates order offline, checks stock reservation, and formats K80 receipt', async () => {
  const queue = new OutboxQueue(new MemoryOutboxStorage());
  const store = new OfflinePOSStore(queue);

  store.registerProduct({
    id: 'prod-tra-sua',
    name: 'Tra Sua Oolong Nuong',
    price: 35000,
    stock: 10,
    sku: 'TS-01',
  });

  store.registerProduct({
    id: 'prod-banh-ngot',
    name: 'Banh Croissant Bo Phap',
    price: 25000,
    stock: 5,
    sku: 'BC-01',
  });

  // Verify initial stock
  expect(store.getAvailableStock('prod-tra-sua')).toBe(10);

  // Create order
  const order = await store.createOrder({
    items: [
      { productId: 'prod-tra-sua', quantity: 2 },
      { productId: 'prod-banh-ngot', quantity: 1, discount: 5000 },
    ],
    cashierId: 'THU_NGAN_01',
  });

  expect(order.id).toBeTruthy();
  expect(order.items.length).toBe(2);
  // Tra sua: 2 * 35k = 70k. Banh: 25k - 5k = 20k. Subtotal = 90k
  expect(order.subtotal).toBe(90000);
  // VAT 8%: 90k * 0.08 = 7,200 đ
  expect(order.taxAmount).toBe(7200);
  expect(order.totalAmount).toBe(97200);
  expect(order.paymentStatus).toBe('UNPAID');

  // Verify stock reservation deducted from available stock
  expect(store.getAvailableStock('prod-tra-sua')).toBe(8);
  expect(store.getAvailableStock('prod-banh-ngot')).toBe(4);

  // Verify outbox mutation was automatically enqueued
  const pending = await queue.getPending();
  expect(pending.length).toBe(1);
  expect(pending[0].entityType).toBe('ORDER');
  expect(pending[0].action).toBe('CREATE');

  // Verify K80 Thermal Receipt
  const receipt = store.printK80Receipt(order.id);
  expect(receipt.includes('KT SMART RETAIL STORE')).toBeTruthy();
  expect(receipt.includes('Tra Sua Oolong Nuong')).toBeTruthy();
  expect(receipt.includes('97.200 đ')).toBeTruthy();
  expect(receipt.includes('HÓA ĐƠN THANH TOÁN (K80)')).toBeTruthy();
  expect(receipt.includes(order.orderCode)).toBeTruthy();
});

test('OfflinePOSStore: handles offline VietQR deposits and enqueues financial ledger mutations', async () => {
  const queue = new OutboxQueue(new MemoryOutboxStorage());
  const store = new OfflinePOSStore(queue);

  store.registerProduct({
    id: 'prod-combo',
    name: 'Combo An Sang',
    price: 100000,
    stock: 20,
  });

  const order = await store.createOrder({
    items: [{ productId: 'prod-combo', quantity: 1 }],
  });

  // Total amount: 100,000 + 8% VAT = 108,000 đ
  expect(order.totalAmount).toBe(108000);

  // Customer deposits 50,000 VND via VietQR transfer
  const updatedOrder = await store.receiveVietQrDeposit(
    order.id,
    50000,
    'TXN_VIETQR_998877',
    'Deposit 50k via VietQR'
  );

  expect(updatedOrder.depositAmount).toBe(50000);
  expect(updatedOrder.paymentStatus).toBe('PARTIALLY_PAID');

  // Customer pays remaining 58,000 VND
  const fullyPaidOrder = await store.receiveVietQrDeposit(
    order.id,
    58000,
    'TXN_VIETQR_998878',
    'Final settlement 58k'
  );

  expect(fullyPaidOrder.depositAmount).toBe(108000);
  expect(fullyPaidOrder.paymentStatus).toBe('PAID');

  // Check outbox queue mutations: 1 ORDER CREATE + 2 FINANCIAL_TRANSACTION CREATE
  const allMutations = await queue.list();
  expect(allMutations.length).toBe(3);
  expect(allMutations[0].entityType).toBe('ORDER');
  expect(allMutations[1].entityType).toBe('FINANCIAL_TRANSACTION');
  expect(allMutations[1].isFinancial).toBe(true);
  expect(allMutations[2].entityType).toBe('FINANCIAL_TRANSACTION');
  expect(allMutations[2].isFinancial).toBe(true);
});
