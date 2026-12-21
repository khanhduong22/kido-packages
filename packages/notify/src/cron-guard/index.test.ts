import { describe, it, expect } from 'bun:test';
import {
  createCronTickGuard,
  createSetNxExLockStore,
  type CronJobRecord,
  type CronJobStore,
} from './index';

function makeJob(overrides: Partial<CronJobRecord> = {}): CronJobRecord {
  return {
    id: 'job-1',
    jobKey: 'daily-digest',
    enabled: true,
    nextRunAt: new Date('2026-12-21T10:00:00.000Z'),
    intervalMs: 60_000,
    ...overrides,
  };
}

function makeMemoryJobStore(
  jobs: CronJobRecord[],
  onRun?: (job: CronJobRecord) => Promise<{ skipped?: boolean } | void>
): CronJobStore & { updates: Array<{ jobId: string; nextRunAt: Date }>; runs: string[] } {
  const updates: Array<{ jobId: string; nextRunAt: Date }> = [];
  const runs: string[] = [];

  return {
    updates,
    runs,
    async findDueJobs() {
      return jobs;
    },
    async updateNextRunAt(jobId, nextRunAt) {
      updates.push({ jobId, nextRunAt });
    },
    computeNextRunAt(job, from) {
      return new Date(from.getTime() + job.intervalMs);
    },
    async runJob(job) {
      runs.push(job.jobKey);
      return onRun ? onRun(job) : undefined;
    },
  };
}

describe('@kido/notify/cron-guard', () => {
  it('suppresses overlapping local ticks via mutex', async () => {
    let releaseRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const store = makeMemoryJobStore([makeJob()], async () => {
      await gate;
    });

    const guard = createCronTickGuard({ jobStore: store });
    const now = new Date('2026-12-21T10:00:10.000Z');

    const first = guard.runTick(now);
    const overlapping = await guard.runTick(now);
    expect(overlapping.skippedOverlap).toBe(true);
    expect(overlapping.checked).toBe(0);

    releaseRun();
    const firstResult = await first;
    expect(firstResult.executed).toEqual(['daily-digest']);
    expect(store.runs.length).toBe(1);
  });

  it('advances missed windows forward without firing catch-up storms', async () => {
    const store = makeMemoryJobStore([
      makeJob({
        id: 'stale-job',
        jobKey: 'stale-report',
        nextRunAt: new Date('2026-12-21T09:50:00.000Z'), // 10 min overdue, interval = 1 min
        intervalMs: 60_000,
      }),
      makeJob({
        id: 'null-next',
        jobKey: 'unscheduled-job',
        nextRunAt: null,
        intervalMs: 60_000,
      }),
      makeJob({
        id: 'future-job',
        jobKey: 'future-job',
        nextRunAt: new Date('2026-12-21T10:05:00.000Z'),
        intervalMs: 60_000,
      }),
    ]);

    const guard = createCronTickGuard({ jobStore: store });
    const now = new Date('2026-12-21T10:00:00.000Z');
    const result = await guard.runTick(now);

    expect(result.checked).toBe(3);
    expect(result.executed).toEqual([]);
    expect(result.advancedForward).toEqual(['stale-report', 'unscheduled-job']);
    expect(store.runs.length).toBe(0);
    expect(store.updates.length).toBe(2);
    expect(store.updates[0].nextRunAt.toISOString()).toBe('2026-12-21T10:01:00.000Z');
  });

  it('uses atomic SET NX EX distributed locks with interval-ratio TTL across replicas', async () => {
    const locks = new Map<string, number>();
    const setCalls: Array<{ key: string; ttl: number }> = [];
    const redisLike = {
      async set(key: string, _value: string, _mode: 'EX', ttl: number, _cond: 'NX') {
        setCalls.push({ key, ttl });
        if (locks.has(key)) return null;
        locks.set(key, ttl);
        return 'OK';
      },
    };
    const lockStore = createSetNxExLockStore(redisLike);
    const job = makeJob({ intervalMs: 300_000 }); // 5m * 0.9 = 270s
    const storeA = makeMemoryJobStore([job]);
    const storeB = makeMemoryJobStore([job]);

    const replicaA = createCronTickGuard({ jobStore: storeA, lockStore });
    const replicaB = createCronTickGuard({ jobStore: storeB, lockStore });
    const now = new Date('2026-12-21T10:00:30.000Z');

    const [resA, resB] = await Promise.all([replicaA.runTick(now), replicaB.runTick(now)]);
    expect(resA.executed.length + resB.executed.length).toBe(1);
    expect(resA.skippedLocked.length + resB.skippedLocked.length).toBe(1);
    expect(setCalls[0].ttl).toBe(270);
    expect(setCalls[0].key).toBe('cron:lock:daily-digest:2026-12-21T10:00:00.000Z');
    expect(resA.fallbackLocksUsed).toEqual([]);
    expect(resB.fallbackLocksUsed).toEqual([]);
  });

  it('falls back to lastRunAt cooldown and in-memory lock when lock store fails', async () => {
    const warnings: string[] = [];
    const failingLockStore = {
      async acquire() {
        throw new Error('connection refused');
      },
    };

    // Case 1: recently ran within 0.9 * intervalMs -> suppressed by cooldown
    const recentJob = makeJob({
      id: 'recent',
      jobKey: 'recent-job',
      lastRunAt: new Date('2026-12-21T09:59:30.000Z'), // 30s ago < 54s cooldown
      intervalMs: 60_000,
    });
    const dueJob = makeJob({
      id: 'due',
      jobKey: 'due-job',
      lastRunAt: new Date('2026-12-21T09:58:00.000Z'), // 120s ago >= 54s cooldown
      intervalMs: 60_000,
    });
    const store = makeMemoryJobStore([recentJob, dueJob]);
    const guard = createCronTickGuard({
      jobStore: store,
      lockStore: failingLockStore,
      logger: { warn: (msg) => warnings.push(msg) },
    });

    const now = new Date('2026-12-21T10:00:00.000Z');
    const first = await guard.runTick(now);
    expect(first.executed).toEqual(['due-job']);
    expect(first.skippedLocked).toEqual(['recent-job']);
    expect(first.fallbackLocksUsed).toEqual(['recent-job', 'due-job']);
    expect(warnings.length).toBe(2);

    // Case 2: same window re-evaluated while in-memory lock is active -> blocked
    const second = await guard.runTick(new Date('2026-12-21T10:00:10.000Z'));
    expect(second.executed).toEqual([]);
    expect(second.skippedLocked).toEqual(['recent-job', 'due-job']);

    // Case 3: resetState clears fallback memory locks
    guard.resetState();
    const afterReset = await guard.runTick(new Date('2026-12-21T10:00:20.000Z'));
    expect(afterReset.executed).toEqual(['due-job']);
  });

  it('advances telemetry-only keys without executing them and honors allowlist/disabled/errors', async () => {
    const telemetryNext = new Date('2026-12-21T10:15:00.000Z');
    const store = makeMemoryJobStore(
      [
        makeJob({ id: 't1', jobKey: 'exact-scheduler-job' }),
        makeJob({ id: 'd1', jobKey: 'disabled-job', enabled: false }),
        makeJob({ id: 'o1', jobKey: 'unlisted-job' }),
        makeJob({ id: 'f1', jobKey: 'failing-job' }),
      ],
      async (job) => {
        if (job.jobKey === 'failing-job') {
          throw new Error('boom');
        }
      }
    );

    const guard = createCronTickGuard({
      jobStore: store,
      telemetryOnlyJobKeys: ['exact-scheduler-job'],
      resolveTelemetryOnlyNextRunAt: () => telemetryNext,
      allowedJobKeys: ['failing-job'],
    });

    const result = await guard.runTick(new Date('2026-12-21T10:00:15.000Z'));
    expect(result.telemetryOnlyAdvanced).toEqual(['exact-scheduler-job']);
    expect(result.skippedDisabled).toEqual(['disabled-job']);
    expect(result.executed).toEqual([]);
    expect(result.failed).toEqual([{ jobKey: 'failing-job', error: 'boom' }]);
    expect(store.updates[0].nextRunAt.toISOString()).toBe(telemetryNext.toISOString());
    expect(store.runs).toEqual(['failing-job']);
  });

  it('starts and stops an idempotent timer loop cleanly', () => {
    const store = makeMemoryJobStore([]);
    const guard = createCronTickGuard({ jobStore: store, tickIntervalMs: 60_000 });
    const t1 = guard.start();
    const t2 = guard.start();
    expect(t1).toBe(t2);
    guard.stop();
  });
});
