import { test, expect } from 'bun:test';
import {
  createNotificationScheduler,
  createValkeyZSetAdapter,
  HybridNotificationScheduler,
  InMemoryZSetStore,
  MAX_TIMEOUT_MS,
  ScheduledNotificationJob,
} from './index';

interface FakeTimerEntry {
  id: number;
  cb: () => void;
  delayMs: number;
  cleared: boolean;
}

function createFakeTimerHarness(initialNowMs = 1_700_000_000_000) {
  let nowMs = initialNowMs;
  let seq = 1;
  const timers = new Map<number, FakeTimerEntry>();

  const setTimeoutFn = (cb: () => void, ms: number) => {
    const id = seq++;
    timers.set(id, { id, cb, delayMs: ms, cleared: false });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (timerId: ReturnType<typeof setTimeout>) => {
    const numId = timerId as unknown as number;
    const entry = timers.get(numId);
    if (entry) {
      entry.cleared = true;
      timers.delete(numId);
    }
  };

  return {
    nowFn: () => nowMs,
    setNow: (nextNowMs: number) => {
      nowMs = nextNowMs;
    },
    advanceBy: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    setTimeoutFn,
    clearTimeoutFn,
    getActiveTimers: () => Array.from(timers.values()).filter((t) => !t.cleared),
    triggerActiveTimer: () => {
      const active = Array.from(timers.values()).filter((t) => !t.cleared);
      for (const t of active) {
        timers.delete(t.id);
        t.cb();
      }
    },
  };
}

test('HybridNotificationScheduler: O(1) bucket insertion, deduplication, and cancellation', async () => {
  const harness = createFakeTimerHarness(1_000_000);
  const fired: ScheduledNotificationJob<{ title: string }>[] = [];

  const scheduler = createNotificationScheduler<{ title: string }>({
    bucketResolutionMs: 1_000,
    nowFn: harness.nowFn,
    setTimeoutFn: harness.setTimeoutFn,
    clearTimeoutFn: harness.clearTimeoutFn,
    onFire: (job) => {
      fired.push(job);
    },
  });

  expect(scheduler instanceof HybridNotificationScheduler).toBeTruthy();
  expect(scheduler.getTelemetry().activeTimerArmed).toBe(false);
  expect(scheduler.getTelemetry().totalPendingJobs).toBe(0);

  // 1. Insert first job at T + 10_000ms (bucket 1010)
  const res1 = await scheduler.schedule({
    id: 'shift-reminder-1',
    fireAtMs: 1_010_200,
    tenantId: 'store-1',
    userId: 'staff-1',
    payload: { title: 'Ca sáng bắt đầu sau 15 phút' },
  });

  expect(res1.scheduled).toBe(true);
  expect(res1.deduplicated).toBe(false);
  expect(res1.bucketKey).toBe(1010);
  expect(scheduler.hasJob('shift-reminder-1')).toBe(true);
  expect(scheduler.getTelemetry().totalPendingJobs).toBe(1);
  expect(scheduler.getTelemetry().totalBuckets).toBe(1);
  expect(scheduler.getTelemetry().activeTimerArmed).toBe(true);
  expect(scheduler.getTelemetry().nextWakeupMs).toBe(1_010_200);
  expect(harness.getActiveTimers().length).toBe(1);

  // 2. Deduplicate/reschedule the SAME job ID to a later bucket T + 25_000ms (bucket 1025)
  const res2 = await scheduler.schedule({
    id: 'shift-reminder-1',
    fireAtMs: 1_025_500,
    tenantId: 'store-1',
    userId: 'staff-1',
    payload: { title: 'Ca sáng dời lịch sau 30 phút' },
  });

  expect(res2.deduplicated).toBe(true);
  expect(res2.bucketKey).toBe(1025);
  expect(scheduler.getTelemetry().totalPendingJobs).toBe(1);
  expect(scheduler.getTelemetry().totalBuckets).toBe(1);
  expect(scheduler.getTelemetry().nextWakeupMs).toBe(1_025_500);
  expect(scheduler.getJob('shift-reminder-1')?.payload.title).toBe('Ca sáng dời lịch sau 30 phút');
  // Still only 1 active setTimeout handle
  expect(harness.getActiveTimers().length).toBe(1);

  // 3. Cancel the job in O(1)
  const cancelled = await scheduler.cancel('shift-reminder-1');
  expect(cancelled).toBe(true);
  expect(scheduler.hasJob('shift-reminder-1')).toBe(false);
  expect(scheduler.getTelemetry().totalPendingJobs).toBe(0);
  expect(scheduler.getTelemetry().totalBuckets).toBe(0);
  expect(scheduler.getTelemetry().activeTimerArmed).toBe(false);
  expect(scheduler.getTelemetry().nextWakeupAt).toBe(null);
  expect(scheduler.getTelemetry().cancelledCount).toBe(1);
  expect(harness.getActiveTimers().length).toBe(0);

  // Cancelling non-existent job returns false
  expect(await scheduler.cancel('non-existent')).toBe(false);
  expect(fired.length).toBe(0);
});

test('HybridNotificationScheduler: Single setTimeout re-arms ONLY when an earlier job arrives', async () => {
  const harness = createFakeTimerHarness(5_000_000);
  const firedIds: string[] = [];

  const scheduler = createNotificationScheduler({
    bucketResolutionMs: 1_000,
    nowFn: harness.nowFn,
    setTimeoutFn: harness.setTimeoutFn,
    clearTimeoutFn: harness.clearTimeoutFn,
    onFire: (job) => {
      firedIds.push(job.id);
    },
  });

  // Schedule job A at +30s
  await scheduler.schedule({
    id: 'job-30s',
    fireAtMs: 5_030_000,
    payload: { msg: '30s' },
  });

  expect(scheduler.getTelemetry().timerReArmCount).toBe(1);
  expect(scheduler.getTelemetry().nextWakeupMs).toBe(5_030_000);
  expect(scheduler.getTelemetry().lastScheduledDelayMs).toBe(30_000);
  expect(harness.getActiveTimers().length).toBe(1);

  // Schedule job B at +60s (LATER than 30s) -> MUST NOT re-arm or create a second timer!
  await scheduler.schedule({
    id: 'job-60s',
    fireAtMs: 5_060_000,
    payload: { msg: '60s' },
  });

  expect(scheduler.getTelemetry().timerReArmCount).toBe(1);
  expect(scheduler.getTelemetry().nextWakeupMs).toBe(5_030_000);
  expect(harness.getActiveTimers().length).toBe(1);

  // Schedule job C at +10s (EARLIER than 30s) -> MUST clear old timer and re-arm for +10s!
  await scheduler.schedule({
    id: 'job-10s',
    fireAtMs: 5_010_000,
    payload: { msg: '10s' },
  });

  expect(scheduler.getTelemetry().timerReArmCount).toBe(2);
  expect(scheduler.getTelemetry().nextWakeupMs).toBe(5_010_000);
  expect(scheduler.getTelemetry().lastScheduledDelayMs).toBe(10_000);
  expect(harness.getActiveTimers().length).toBe(1);

  // Advance clock to +10s and flush due jobs -> fires job-10s and automatically chains timer to job-30s
  harness.setNow(5_010_000);
  const batch1 = await scheduler.flushDueJobs();
  expect(batch1.map((j) => j.id)).toStrictEqual(['job-10s']);
  expect(firedIds).toStrictEqual(['job-10s']);
  expect(scheduler.getTelemetry().nextWakeupMs).toBe(5_030_000);
  expect(scheduler.getTelemetry().lastScheduledDelayMs).toBe(20_000);
  expect(harness.getActiveTimers().length).toBe(1);
});

test('HybridNotificationScheduler: Batch firing of multiple jobs in the same time bucket', async () => {
  const harness = createFakeTimerHarness(10_000_000);
  const individualFired: string[] = [];
  const batchHistory: string[][] = [];

  const scheduler = createNotificationScheduler<{ index: number }>({
    bucketResolutionMs: 1_000, // 1-second buckets
    nowFn: harness.nowFn,
    setTimeoutFn: harness.setTimeoutFn,
    clearTimeoutFn: harness.clearTimeoutFn,
    onFire: (job) => {
      individualFired.push(job.id);
    },
    onBatchFire: (jobs) => {
      batchHistory.push(jobs.map((j) => j.id));
    },
  });

  // Schedule 4 jobs falling inside the same 1-second bucket [10_005_000, 10_005_999]
  // and 1 job in a later bucket [10_008_000]
  await scheduler.scheduleBatch([
    { id: 'staff-c', fireAtMs: 10_005_800, payload: { index: 3 } },
    { id: 'staff-a', fireAtMs: 10_005_100, payload: { index: 1 } },
    { id: 'staff-b', fireAtMs: 10_005_400, payload: { index: 2 } },
    { id: 'staff-d', fireAtMs: 10_005_950, payload: { index: 4 } },
    { id: 'staff-later', fireAtMs: 10_008_000, payload: { index: 5 } },
  ]);

  // Verify 4 jobs are grouped into bucket 10005, and 1 job in bucket 10008 (total 2 buckets)
  const telemetryBefore = scheduler.getTelemetry();
  expect(telemetryBefore.totalPendingJobs).toBe(5);
  expect(telemetryBefore.totalBuckets).toBe(2);
  expect(telemetryBefore.nextWakeupMs).toBe(10_005_100);
  expect(harness.getActiveTimers().length).toBe(1);

  // Advance clock to end of bucket 10005 (10_005_999) and flush
  harness.setNow(10_005_999);
  const firedBatch = await scheduler.flushDueJobs();

  expect(firedBatch.length).toBe(4);
  expect(individualFired).toStrictEqual(['staff-a', 'staff-b', 'staff-c', 'staff-d']);
  expect(batchHistory).toStrictEqual([['staff-a', 'staff-b', 'staff-c', 'staff-d']]);

  // Only 'staff-later' remains, and the single timer is re-armed for 10_008_000
  const telemetryAfter = scheduler.getTelemetry();
  expect(telemetryAfter.totalPendingJobs).toBe(1);
  expect(telemetryAfter.totalBuckets).toBe(1);
  expect(telemetryAfter.firedCount).toBe(4);
  expect(telemetryAfter.nextWakeupMs).toBe(10_008_000);
});

test('HybridNotificationScheduler: Valkey/Redis ZSET atomic zrem claim prevents duplicate execution across 2 concurrent workers', async () => {
  const harness = createFakeTimerHarness(20_000_000);
  const sharedValkeyZSet = new InMemoryZSetStore();
  const zsetAdapter = createValkeyZSetAdapter(sharedValkeyZSet);

  const workerAFired: string[] = [];
  const workerBFired: string[] = [];

  const workerA = createNotificationScheduler<{ shiftId: string }>({
    bucketResolutionMs: 1_000,
    zsetStore: zsetAdapter,
    nowFn: harness.nowFn,
    setTimeoutFn: harness.setTimeoutFn,
    clearTimeoutFn: harness.clearTimeoutFn,
    onFire: async (job) => {
      workerAFired.push(job.id);
    },
  });

  const workerB = createNotificationScheduler<{ shiftId: string }>({
    bucketResolutionMs: 1_000,
    zsetStore: zsetAdapter,
    nowFn: harness.nowFn,
    setTimeoutFn: harness.setTimeoutFn,
    clearTimeoutFn: harness.clearTimeoutFn,
    onFire: async (job) => {
      workerBFired.push(job.id);
    },
  });

  // Schedule 3 notifications on Worker A (persisted into shared Valkey ZSET)
  await workerA.scheduleBatch([
    { id: 'checkin-remind-1', fireAtMs: 20_005_000, payload: { shiftId: 'S1' } },
    { id: 'checkin-remind-2', fireAtMs: 20_005_200, payload: { shiftId: 'S2' } },
    { id: 'checkin-remind-3', fireAtMs: 20_005_500, payload: { shiftId: 'S3' } },
  ]);

  expect(sharedValkeyZSet.size()).toBe(3);

  // Worker B hydrates from shared Valkey ZSET (simulating multi-replica startup)
  const hydratedCount = await workerB.hydrateFromZSet();
  expect(hydratedCount).toBe(3);
  expect(workerB.getTelemetry().totalPendingJobs).toBe(3);

  // Advance clock to 20_006_000 and trigger BOTH Worker A and Worker B concurrently!
  harness.setNow(20_006_000);
  await Promise.all([workerA.flushDueJobs(), workerB.flushDueJobs()]);

  // Total notifications fired across BOTH workers combined MUST equal 3 (zero duplicates!)
  const combinedFired = [...workerAFired, ...workerBFired].sort();
  expect(combinedFired).toStrictEqual([
    'checkin-remind-1',
    'checkin-remind-2',
    'checkin-remind-3',
  ]);
  expect(workerAFired.length + workerBFired.length).toBe(3);

  // Verify telemetry reflects claimed vs skippedByClaim counts across the 2 workers
  const telA = workerA.getTelemetry();
  const telB = workerB.getTelemetry();
  expect(telA.claimedCount + telB.claimedCount).toBe(3);
  expect(telA.skippedByClaimCount + telB.skippedByClaimCount).toBe(3);
  expect(sharedValkeyZSet.size()).toBe(0);
});

test('HybridNotificationScheduler: 32-bit MAX_TIMEOUT_MS overflow protection (> 24.8 days)', async () => {
  const initialNow = 100_000_000;
  const harness = createFakeTimerHarness(initialNow);
  const fired: string[] = [];

  const scheduler = createNotificationScheduler({
    bucketResolutionMs: 60_000, // 1-minute buckets
    nowFn: harness.nowFn,
    setTimeoutFn: harness.setTimeoutFn,
    clearTimeoutFn: harness.clearTimeoutFn,
    onFire: (job) => {
      fired.push(job.id);
    },
  });

  // Schedule a notification 30 days in the future (> 24.85 days MAX_TIMEOUT_MS)
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1_000; // 2,592,000,000 ms (> 2,147,483,647 ms)
  const targetFireAtMs = initialNow + thirtyDaysMs;

  await scheduler.schedule({
    id: 'monthly-payroll-reminder',
    fireAtMs: targetFireAtMs,
    payload: { type: 'PAYROLL_CLOSE' },
  });

  const telemetry1 = scheduler.getTelemetry();
  expect(telemetry1.activeTimerArmed).toBe(true);
  expect(telemetry1.nextWakeupMs).toBe(targetFireAtMs);
  // Delay MUST be clamped to MAX_TIMEOUT_MS (2_147_483_647) to prevent 32-bit signed int overflow
  expect(telemetry1.lastScheduledDelayMs).toBe(MAX_TIMEOUT_MS);

  const activeTimers1 = harness.getActiveTimers();
  expect(activeTimers1.length).toBe(1);
  expect(activeTimers1[0].delayMs).toBe(MAX_TIMEOUT_MS);

  // Simulate the first MAX_TIMEOUT_MS wakeup (~24.85 days later): job is NOT due yet!
  harness.setNow(initialNow + MAX_TIMEOUT_MS);
  const dueAtOverflowCheckpoint = await scheduler.flushDueJobs();
  expect(dueAtOverflowCheckpoint.length).toBe(0);
  expect(fired.length).toBe(0);

  // Scheduler automatically re-arms the single timer for the remaining ~5.15 days (444,516,353 ms)
  const remainingDelayMs = thirtyDaysMs - MAX_TIMEOUT_MS;
  const telemetry2 = scheduler.getTelemetry();
  expect(telemetry2.activeTimerArmed).toBe(true);
  expect(telemetry2.lastScheduledDelayMs).toBe(remainingDelayMs);

  // Advance the remaining 5.15 days -> job fires!
  harness.setNow(targetFireAtMs);
  const dueAtTarget = await scheduler.flushDueJobs();
  expect(dueAtTarget.length).toBe(1);
  expect(fired).toStrictEqual(['monthly-payroll-reminder']);
  expect(scheduler.getTelemetry().activeTimerArmed).toBe(false);
});
