/**
 * @kido/notify/cron-guard
 *
 * Multi-replica distributed cron tick guard preventing:
 * - Overlapping local ticks via in-process mutex
 * - Post-downtime catch-up storms via missed-window advance-forward
 * - Duplicate execution across replicas via atomic `SET NX EX` locks with interval-ratio TTL
 * - Lock-store outages via `lastRunAt` interval-cooldown + in-memory expiry fallback
 *
 * Pure storage/lock interfaces — zero ORM, tenant, or worker coupling.
 */

import type {
  CronGuardLogger,
  CronJobRecord,
  CronJobStore,
  CronLockStore,
  CronTickGuardOptions,
  CronTickResult,
  SetNxExClientLike,
} from './types';

export type {
  CronGuardLogger,
  CronJobRecord,
  CronJobStore,
  CronLockStore,
  CronTickGuardOptions,
  CronTickResult,
  SetNxExClientLike,
};

const DEFAULT_LOCK_KEY_PREFIX = 'cron:lock';
const DEFAULT_TICK_INTERVAL_MS = 60_000;
const MIN_TICK_INTERVAL_MS = 1_000;
const DEFAULT_LOCK_TTL_RATIO = 0.9;
const DEFAULT_FALLBACK_INTERVAL_GUARD_RATIO = 0.9;

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toKeySet(input?: ReadonlySet<string> | string[]): ReadonlySet<string> | null {
  if (!input) return null;
  return input instanceof Set ? input : new Set(input);
}

/**
 * Adapts a minimal Redis/Valkey client exposing `set(key, val, 'EX', ttl, 'NX')`
 * into a `CronLockStore`.
 */
export function createSetNxExLockStore(client: SetNxExClientLike): CronLockStore {
  return {
    async acquire(key: string, ttlSeconds: number): Promise<boolean> {
      const response = await client.set(key, '1', 'EX', ttlSeconds, 'NX');
      return response === 'OK';
    },
  };
}

/**
 * Multi-replica cron evaluation guard with overlap mutex, catch-up suppression,
 * distributed `SET NX EX` locking, outage fallback, and `unref()` interval loop.
 */
export class CronTickGuard {
  private readonly jobStore: CronJobStore;
  private readonly lockStore?: CronLockStore;
  private readonly lockKeyPrefix: string;
  private readonly lockTtlSeconds?: number;
  private readonly lockTtlRatio: number;
  private readonly fallbackIntervalGuardRatio: number;
  private readonly telemetryOnlyJobKeys: ReadonlySet<string>;
  private readonly resolveTelemetryOnlyNextRunAt?: (job: CronJobRecord, now: Date) => Date | null;
  private readonly allowedJobKeys: ReadonlySet<string> | null;
  private readonly tickIntervalMs: number;
  private readonly logger: CronGuardLogger;

  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private tickInProgress = false;
  private readonly inMemoryLockExpiries = new Map<string, number>();

  constructor(options: CronTickGuardOptions) {
    this.jobStore = options.jobStore;
    this.lockStore = options.lockStore;
    this.lockKeyPrefix = options.lockKeyPrefix?.trim() || DEFAULT_LOCK_KEY_PREFIX;
    this.lockTtlSeconds =
      options.lockTtlSeconds !== undefined
        ? Math.max(1, Math.floor(options.lockTtlSeconds))
        : undefined;
    this.lockTtlRatio = Math.max(0.1, options.lockTtlRatio ?? DEFAULT_LOCK_TTL_RATIO);
    this.fallbackIntervalGuardRatio = Math.max(
      0,
      options.fallbackIntervalGuardRatio ?? DEFAULT_FALLBACK_INTERVAL_GUARD_RATIO
    );
    this.telemetryOnlyJobKeys = toKeySet(options.telemetryOnlyJobKeys) ?? new Set<string>();
    this.resolveTelemetryOnlyNextRunAt = options.resolveTelemetryOnlyNextRunAt;
    this.allowedJobKeys = toKeySet(options.allowedJobKeys);
    this.tickIntervalMs = Math.max(
      MIN_TICK_INTERVAL_MS,
      options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
    );
    this.logger = options.logger ?? {};
  }

  private resolveLockTtlSeconds(intervalMs: number): number {
    if (this.lockTtlSeconds !== undefined) {
      return this.lockTtlSeconds;
    }
    return Math.max(1, Math.ceil((intervalMs * this.lockTtlRatio) / 1000));
  }

  private pruneExpiredMemoryLocks(nowMs: number): void {
    for (const [key, expiresAtMs] of this.inMemoryLockExpiries.entries()) {
      if (expiresAtMs <= nowMs) {
        this.inMemoryLockExpiries.delete(key);
      }
    }
  }

  private async tryAcquireLock(
    job: CronJobRecord,
    scheduledAt: Date,
    now: Date,
    intervalMs: number
  ): Promise<{ acquired: boolean; usedFallback: boolean }> {
    const lockKey = `${this.lockKeyPrefix}:${job.jobKey}:${scheduledAt.toISOString()}`;
    const ttlSeconds = this.resolveLockTtlSeconds(intervalMs);

    if (this.lockStore) {
      try {
        const acquired = await this.lockStore.acquire(lockKey, ttlSeconds);
        return { acquired, usedFallback: false };
      } catch (err: unknown) {
        this.logger.warn?.(
          `[CronGuard] Lock store failed for ${lockKey}; using in-memory & interval fallback.`
        );
        void err;
      }
    }

    const nowMs = now.getTime();
    const lastRunAt = toValidDate(job.lastRunAt);
    if (
      lastRunAt &&
      nowMs - lastRunAt.getTime() < intervalMs * this.fallbackIntervalGuardRatio
    ) {
      return { acquired: false, usedFallback: true };
    }

    this.pruneExpiredMemoryLocks(nowMs);
    const existingExpiry = this.inMemoryLockExpiries.get(lockKey);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      return { acquired: false, usedFallback: true };
    }

    this.inMemoryLockExpiries.set(lockKey, nowMs + ttlSeconds * 1000);
    return { acquired: true, usedFallback: true };
  }

  /**
   * Executes a single guarded cron evaluation pass.
   */
  public async runTick(now: Date = new Date()): Promise<CronTickResult> {
    const result: CronTickResult = {
      checked: 0,
      executed: [],
      skippedLocked: [],
      skippedDisabled: [],
      advancedForward: [],
      telemetryOnlyAdvanced: [],
      fallbackLocksUsed: [],
      failed: [],
    };

    if (this.tickInProgress) {
      result.skippedOverlap = true;
      return result;
    }

    this.tickInProgress = true;
    try {
      const candidateJobs = await this.jobStore.findDueJobs(now);
      for (const job of candidateJobs) {
        result.checked += 1;

        if (!job.enabled) {
          result.skippedDisabled.push(job.jobKey);
          continue;
        }

        const scheduledAt = toValidDate(job.nextRunAt);

        if (this.telemetryOnlyJobKeys.has(job.jobKey)) {
          if (!scheduledAt || scheduledAt.getTime() <= now.getTime()) {
            const nextTelemetryRun =
              this.resolveTelemetryOnlyNextRunAt?.(job, now) ??
              this.jobStore.computeNextRunAt(job, now);
            try {
              await this.jobStore.updateNextRunAt(job.id, nextTelemetryRun);
            } catch (err: unknown) {
              this.logger.warn?.(
                `[CronGuard] Failed to advance telemetry-only nextRunAt for ${job.jobKey}.`
              );
              void err;
            }
            result.telemetryOnlyAdvanced.push(job.jobKey);
          }
          continue;
        }

        if (this.allowedJobKeys && !this.allowedJobKeys.has(job.jobKey)) {
          continue;
        }

        if (!scheduledAt) {
          const nextRunAt = this.jobStore.computeNextRunAt(job, now);
          await this.jobStore.updateNextRunAt(job.id, nextRunAt);
          result.advancedForward.push(job.jobKey);
          continue;
        }

        if (scheduledAt.getTime() > now.getTime()) {
          continue;
        }

        const intervalMs = Math.max(MIN_TICK_INTERVAL_MS, job.intervalMs);
        if (now.getTime() - scheduledAt.getTime() > intervalMs) {
          const nextRunAt = this.jobStore.computeNextRunAt(job, now);
          await this.jobStore.updateNextRunAt(job.id, nextRunAt);
          result.advancedForward.push(job.jobKey);
          continue;
        }

        const lock = await this.tryAcquireLock(job, scheduledAt, now, intervalMs);
        if (lock.usedFallback) {
          result.fallbackLocksUsed.push(job.jobKey);
        }
        if (!lock.acquired) {
          result.skippedLocked.push(job.jobKey);
          continue;
        }

        try {
          const outcome = await this.jobStore.runJob(job, now);
          if (outcome && outcome.skipped) {
            result.skippedDisabled.push(job.jobKey);
          } else {
            result.executed.push(job.jobKey);
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error?.(`[CronGuard] Scheduled job ${job.jobKey} failed.`, err);
          result.failed.push({ jobKey: job.jobKey, error: message });
        }
      }

      return result;
    } finally {
      this.tickInProgress = false;
    }
  }

  /**
   * Starts the background polling loop using an `unref()`'d interval timer.
   */
  public start(intervalMs?: number): ReturnType<typeof setInterval> {
    if (this.schedulerTimer !== null) {
      return this.schedulerTimer;
    }

    const effectiveIntervalMs = Math.max(
      MIN_TICK_INTERVAL_MS,
      intervalMs ?? this.tickIntervalMs
    );

    if (this.jobStore.syncDefaults) {
      this.jobStore.syncDefaults().catch((err: unknown) => {
        this.logger.warn?.('[CronGuard] Initial default cron job sync warning.');
        void err;
      });
    }

    this.schedulerTimer = setInterval(() => {
      this.runTick().catch((err: unknown) => {
        this.logger.error?.('[CronGuard] Tick execution error.', err);
      });
    }, effectiveIntervalMs);

    const timerWithUnref = this.schedulerTimer as unknown as { unref?: () => void };
    if (typeof timerWithUnref.unref === 'function') {
      timerWithUnref.unref();
    }

    this.logger.info?.(`[CronGuard] Started scheduler loop (interval=${effectiveIntervalMs}ms).`);
    return this.schedulerTimer;
  }

  /**
   * Stops the internal scheduler interval timer cleanly.
   */
  public stop(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  /**
   * Stops timer, clears overlap flag, and purges in-memory fallback locks.
   */
  public resetState(): void {
    this.stop();
    this.tickInProgress = false;
    this.inMemoryLockExpiries.clear();
  }
}

export function createCronTickGuard(options: CronTickGuardOptions): CronTickGuard {
  return new CronTickGuard(options);
}
