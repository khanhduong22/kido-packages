export interface CronJobRecord {
  id: string;
  jobKey: string;
  enabled: boolean;
  /** Scheduled run time for the current window. */
  nextRunAt: Date | string | null | undefined;
  /** Last completed run time (used during lock-store outage cooldown fallback). */
  lastRunAt?: Date | string | null | undefined;
  /** Cadence interval in milliseconds (minimum clamped to 1000ms). */
  intervalMs: number;
  /** Optional cron expression passed through to `computeNextRunAt`. */
  cronExpression?: string;
}

export interface CronJobStore {
  /** Returns candidate jobs due at or before `now` (may include disabled or telemetry-only jobs). */
  findDueJobs(now: Date): Promise<CronJobRecord[]>;
  /** Persists the next scheduled window timestamp for a job. */
  updateNextRunAt(jobId: string, nextRunAt: Date): Promise<void>;
  /** Computes the next valid window timestamp strictly after `from`. */
  computeNextRunAt(job: CronJobRecord, from: Date): Date;
  /** Executes the job body; may return `{ skipped: true }` if runtime policy declined execution. */
  runJob(job: CronJobRecord, now: Date): Promise<{ skipped?: boolean } | void>;
  /** Optional idempotent hook run once on `start()` and optionally before ticks. */
  syncDefaults?: () => Promise<void>;
}

export interface CronLockStore {
  /**
   * Atomically acquires a lock key with TTL in seconds (`SET key val EX ttl NX`).
   * Return `true` if acquired, `false` if already held by another replica.
   */
  acquire(key: string, ttlSeconds: number): Promise<boolean>;
}

export interface SetNxExClientLike {
  set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    condition: 'NX'
  ): Promise<string | null>;
}

export interface CronGuardLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string, err?: unknown) => void;
}

export interface CronTickResult {
  checked: number;
  executed: string[];
  skippedLocked: string[];
  skippedDisabled: string[];
  advancedForward: string[];
  telemetryOnlyAdvanced: string[];
  fallbackLocksUsed: string[];
  failed: Array<{ jobKey: string; error: string }>;
  skippedOverlap?: boolean;
}

export interface CronTickGuardOptions {
  jobStore: CronJobStore;
  /** Distributed lock store (e.g. Redis/Valkey SET NX EX). Falls back to in-memory + cooldown if absent or failing. */
  lockStore?: CronLockStore;
  /** Lock key prefix (default: "cron:lock"). */
  lockKeyPrefix?: string;
  /**
   * Explicit lock TTL in seconds. When omitted, derived dynamically from
   * `intervalMs * lockTtlRatio / 1000` (minimum 1s).
   */
  lockTtlSeconds?: number;
  /** Ratio of `intervalMs` used to derive lock TTL when `lockTtlSeconds` is omitted (default: 0.9). */
  lockTtlRatio?: number;
  /** Cooldown ratio of `intervalMs` enforced against `lastRunAt` during lock-store outages (default: 0.9). */
  fallbackIntervalGuardRatio?: number;
  /** Job keys that only advance `nextRunAt` for telemetry and are never executed by this guard. */
  telemetryOnlyJobKeys?: ReadonlySet<string> | string[];
  /** Optional resolver for telemetry-only next run time (falls back to `jobStore.computeNextRunAt`). */
  resolveTelemetryOnlyNextRunAt?: (job: CronJobRecord, now: Date) => Date | null;
  /** Optional allowlist restricting which job keys this guard executes. */
  allowedJobKeys?: ReadonlySet<string> | string[];
  /** Tick loop interval in milliseconds for `start()` (default: 60000, minimum: 1000). */
  tickIntervalMs?: number;
  /** Optional structured logger; defaults to silent no-op. */
  logger?: CronGuardLogger;
}
