/**
 * @kido/zero-downtime-deploy/leader-guard
 *
 * PostgreSQL session advisory-lock leader election guard and Blue-Green
 * drain/promote handshake helpers. Zero external dependencies.
 *
 * Pins a dedicated physical session connection via `pool.reserve()` so
 * `pg_try_advisory_lock(int4)` survives across pool queries and releases
 * automatically if the owning process crashes unexpectedly.
 */

import type {
  AdvisoryLockConnection,
  AdvisoryLockPool,
  LeaderGuardLogger,
  LeaderGuardOptions,
  LeaderRole,
  LeaderState,
} from './types';

export {
  executeBlueGreenHandshake,
  buildBlueGreenLeaderHandshakeBash,
} from './handshake';

export type {
  AdvisoryLockConnection,
  AdvisoryLockPool,
  BlueGreenHandshakeBashOptions,
  BlueGreenHandshakeOptions,
  BlueGreenHandshakeResult,
  LeaderGuardLogger,
  LeaderGuardOptions,
  LeaderRole,
  LeaderState,
} from './types';

const DEFAULT_LOCK_NAME = 'default-background-workers';
const DEFAULT_POLL_INTERVAL_MS = 3000;
const MIN_POLL_INTERVAL_MS = 250;

/**
 * Deterministic signed 32-bit FNV-1a lock key compatible with PostgreSQL
 * `pg_try_advisory_lock(integer)` and `pg_advisory_unlock(integer)`.
 * Never returns 0 (maps 0 to 1) for safer sentinel handling.
 */
export function hashLeaderLockKey(identifier: string): number {
  const input = identifier.trim() || DEFAULT_LOCK_NAME;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const signed32 = hash | 0;
  return signed32 === 0 ? 1 : signed32;
}

/**
 * PostgreSQL session advisory-lock singleton coordinator for overlapping Blue-Green slots.
 */
export class PgLeaderGuard {
  private readonly pool: AdvisoryLockPool;
  private readonly lockName: string;
  private readonly lockKey: number;
  private readonly slot: string;
  private readonly enabled: boolean;
  private readonly pollIntervalMs: number;
  private readonly onPromote: () => Promise<void> | void;
  private readonly onDemote: () => Promise<void> | void;
  private readonly logger: LeaderGuardLogger;
  private readonly now: () => Date;

  private role: LeaderRole = 'standby';
  private reservedConn: AdvisoryLockConnection | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private inFlightAttempt: Promise<boolean> | null = null;
  private drainPromise: Promise<void> | null = null;
  private promotedDuringAttempt = false;
  private promotedAt: string | null = null;
  private demotedAt: string | null = null;
  private lastAttemptAt: string | null = null;
  private lastError: string | null = null;

  constructor(options: LeaderGuardOptions) {
    this.pool = options.pool;
    this.lockName = options.lockName.trim() || DEFAULT_LOCK_NAME;
    this.lockKey = hashLeaderLockKey(this.lockName);
    this.slot = options.slot?.trim() || 'default';
    this.enabled = options.enabled ?? true;
    this.pollIntervalMs = Math.max(
      MIN_POLL_INTERVAL_MS,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    );
    this.onPromote = options.onPromote;
    this.onDemote = options.onDemote;
    this.logger = options.logger ?? {};
    this.now = options.now ?? (() => new Date());
  }

  public isLeader(): boolean {
    return this.role === 'leader';
  }

  public isDraining(): boolean {
    return this.role === 'draining' || this.role === 'stopped';
  }

  public getState(): LeaderState {
    return {
      role: this.role,
      lockKey: this.lockKey,
      lockName: this.lockName,
      slot: this.slot,
      promotedAt: this.promotedAt,
      demotedAt: this.demotedAt,
      lastAttemptAt: this.lastAttemptAt,
      lastError: this.lastError,
    };
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private ensureStandbyPolling(): void {
    if (this.pollTimer !== null || this.role !== 'standby') return;
    this.pollTimer = setInterval(() => {
      void this.tryPromoteNow();
    }, this.pollIntervalMs);
    const timer = this.pollTimer as unknown as { unref?: () => void };
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  private async releaseReservedLock(): Promise<void> {
    const conn = this.reservedConn;
    this.reservedConn = null;
    if (!conn) return;
    try {
      await conn.unsafe('SELECT pg_advisory_unlock($1)', [this.lockKey]);
    } catch {
      // Closing or returning a dead session drops PostgreSQL session advisory locks.
    }
    try {
      await conn.release();
    } catch {
      // Ignore release errors during shutdown or disconnect.
    }
  }

  private async tryAcquirePgLock(): Promise<boolean> {
    if (!this.reservedConn) {
      this.reservedConn = await this.pool.reserve();
    }
    const rows = await this.reservedConn.unsafe<Array<{ locked?: boolean }>>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [this.lockKey]
    );
    const locked = Array.isArray(rows) ? Boolean(rows[0]?.locked) : false;
    if (!locked) {
      const conn = this.reservedConn;
      this.reservedConn = null;
      try {
        await conn.release();
      } catch {
        // Ignore release errors when lock was held by another slot.
      }
    }
    return locked;
  }

  private async demoteSafely(reason: string): Promise<void> {
    this.logger.info?.(
      `[LeaderGuard] Slot [${this.slot}] draining and yielding lock (${this.lockKey}, reason=${reason}).`
    );
    try {
      await this.onDemote();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn?.(`[LeaderGuard] Error during onDemote hook: ${message}`);
    }
    await this.releaseReservedLock();
    this.demotedAt = this.now().toISOString();
  }

  public async tryPromoteNow(): Promise<boolean> {
    if (this.role === 'leader') return true;
    if (this.role === 'draining' || this.role === 'stopped') return false;
    if (this.inFlightAttempt) return this.inFlightAttempt;

    this.inFlightAttempt = (async () => {
      this.lastAttemptAt = this.now().toISOString();
      this.promotedDuringAttempt = false;
      try {
        const acquired = await this.tryAcquirePgLock();
        const roleAfterAcquire: LeaderRole = this.role;
        if (roleAfterAcquire === 'draining' || roleAfterAcquire === 'stopped') {
          if (acquired) {
            await this.releaseReservedLock();
          }
          return false;
        }

        if (!acquired) {
          this.ensureStandbyPolling();
          return false;
        }

        try {
          await this.onPromote();
          this.promotedDuringAttempt = true;
        } catch (err: unknown) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.logger.error?.(
            `[LeaderGuard] Promotion failed for slot [${this.slot}]; releasing lock: ${this.lastError}`
          );
          await this.releaseReservedLock();
          this.ensureStandbyPolling();
          return false;
        }

        const roleAfterPromote: LeaderRole = this.role;
        if (roleAfterPromote === 'draining' || roleAfterPromote === 'stopped') {
          await this.demoteSafely('drained-during-promote');
          this.promotedDuringAttempt = false;
          return false;
        }

        this.role = 'leader';
        this.promotedAt = this.now().toISOString();
        this.lastError = null;
        this.promotedDuringAttempt = false;
        this.clearPollTimer();
        this.logger.info?.(
          `[LeaderGuard] Slot [${this.slot}] promoted to leader (lockKey=${this.lockKey}).`
        );
        return true;
      } catch (err: unknown) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.logger.warn?.(
          `[LeaderGuard] Advisory lock attempt failed for slot [${this.slot}]: ${this.lastError}`
        );
        await this.releaseReservedLock();
        this.ensureStandbyPolling();
        return false;
      } finally {
        this.inFlightAttempt = null;
      }
    })();

    return this.inFlightAttempt;
  }

  public async start(): Promise<boolean> {
    if (this.role === 'draining' || this.role === 'stopped') {
      return false;
    }

    if (!this.enabled) {
      if (this.role === 'leader') return true;
      await this.onPromote();
      this.role = 'leader';
      this.promotedAt = this.now().toISOString();
      this.logger.info?.(
        `[LeaderGuard] Slot [${this.slot}] promoted immediately (election disabled).`
      );
      return true;
    }

    const promoted = await this.tryPromoteNow();
    if (!promoted && this.role === 'standby') {
      this.logger.info?.(
        `[LeaderGuard] Slot [${this.slot}] started in standby; waiting for lock handoff.`
      );
      this.ensureStandbyPolling();
    }
    return promoted;
  }

  /**
   * Idempotently stops standby polling, waits for any in-flight promotion attempt,
   * invokes `onDemote` if holding leadership, and unlocks the session advisory lock.
   */
  public async drainAndYield(reason = 'blue-green-drain'): Promise<void> {
    if (this.drainPromise) return this.drainPromise;

    this.drainPromise = (async () => {
      const prevRole = this.role;
      this.role = 'draining';
      this.clearPollTimer();

      if (this.inFlightAttempt) {
        await this.inFlightAttempt.catch(() => false);
      }

      if (prevRole === 'leader' || (this.promotedDuringAttempt && this.reservedConn)) {
        this.promotedDuringAttempt = false;
        await this.demoteSafely(reason);
      }
    })();

    return this.drainPromise;
  }

  public async stop(): Promise<void> {
    await this.drainAndYield('shutdown');
    this.role = 'stopped';
  }
}
