import { COMPARE_AND_DELETE_LOCK_LUA, COMPARE_AND_EXPIRE_LOCK_LUA } from './scripts';
import {
  type DistributedLockOptions,
  type LeaseHandle,
  LockAcquireError,
  type LockHandle,
  type RedisLockClient,
} from './types';

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_RETRY_COUNT = 5;
const DEFAULT_RETRY_DELAY_MS = 200;
const DEFAULT_JITTER_MAX_MS = 50;
const DEFAULT_CLOCK_DRIFT_FACTOR = 0.01;
const DEFAULT_CLOCK_DRIFT_PADDING_MS = 2;
const DEFAULT_VALIDITY_BUFFER_RATIO = 0.1;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateSecureToken(nowMs: number): string {
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === 'function') {
    return `${webCrypto.randomUUID()}:${nowMs}`;
  }
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    webCrypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex}:${nowMs}`;
  }
  throw new Error('Secure random generator unavailable; supply a custom tokenFactory');
}

function resolveOptions(
  defaults: DistributedLockOptions,
  overrides?: DistributedLockOptions,
) {
  const ttlMs = overrides?.ttlMs ?? defaults.ttlMs ?? DEFAULT_TTL_MS;
  const retryCount = overrides?.retryCount ?? defaults.retryCount ?? DEFAULT_RETRY_COUNT;
  const retryDelayMs = overrides?.retryDelayMs ?? defaults.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const jitterMaxMs = overrides?.jitterMaxMs ?? defaults.jitterMaxMs ?? DEFAULT_JITTER_MAX_MS;
  const clockDriftFactor =
    overrides?.clockDriftFactor ?? defaults.clockDriftFactor ?? DEFAULT_CLOCK_DRIFT_FACTOR;
  const clockDriftPaddingMs =
    overrides?.clockDriftPaddingMs ?? defaults.clockDriftPaddingMs ?? DEFAULT_CLOCK_DRIFT_PADDING_MS;
  const validityBufferRatio =
    overrides?.validityBufferRatio ?? defaults.validityBufferRatio ?? DEFAULT_VALIDITY_BUFFER_RATIO;

  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`ttlMs must be a positive finite number, got ${ttlMs}`);
  }
  if (!Number.isInteger(retryCount) || retryCount < 1) {
    throw new RangeError(`retryCount must be an integer >= 1, got ${retryCount}`);
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError(`retryDelayMs must be >= 0, got ${retryDelayMs}`);
  }
  if (!Number.isFinite(jitterMaxMs) || jitterMaxMs < 0) {
    throw new RangeError(`jitterMaxMs must be >= 0, got ${jitterMaxMs}`);
  }

  return {
    ttlMs,
    retryCount,
    retryDelayMs,
    jitterMaxMs,
    clockDriftFactor,
    clockDriftPaddingMs,
    validityBufferRatio,
    now: overrides?.now ?? defaults.now ?? Date.now,
    sleep: overrides?.sleep ?? defaults.sleep ?? defaultSleep,
    random: overrides?.random ?? defaults.random ?? Math.random,
    tokenFactory: overrides?.tokenFactory ?? defaults.tokenFactory,
  };
}

/**
 * Owner-token atomic distributed lease lock using Redis `SET NX PX` and
 * Lua compare-and-DEL / compare-and-PEXPIRE scripts.
 *
 * Includes pre-acquire random jitter, exponential backoff retries, clock-drift
 * validity checks, and safe cleanup when an acquired lock misses its validity window.
 * Never issues blind `DEL`.
 */
export class RedisLeaseLock {
  private readonly client: RedisLockClient;
  private readonly defaults: DistributedLockOptions;

  constructor(client: RedisLockClient, defaultOptions: DistributedLockOptions = {}) {
    this.client = client;
    this.defaults = defaultOptions;
  }

  /**
   * Attempts to acquire an exclusive lease for `key`.
   * Returns a `LockHandle` with the owner token when acquired, or `null` after exhausting retries.
   */
  public async acquire(
    key: string,
    overrides?: DistributedLockOptions,
  ): Promise<LockHandle | null> {
    if (!key.trim()) {
      throw new RangeError('Lock key must be a non-empty string');
    }

    const opts = resolveOptions(this.defaults, overrides);
    const token = opts.tokenFactory ? opts.tokenFactory() : generateSecureToken(opts.now());

    if (opts.jitterMaxMs > 0) {
      const jitterMs = Math.floor(opts.random() * opts.jitterMaxMs);
      if (jitterMs > 0) {
        await opts.sleep(jitterMs);
      }
    }

    const driftMs = Math.ceil(opts.ttlMs * opts.clockDriftFactor) + opts.clockDriftPaddingMs;
    const minValidityMs = opts.ttlMs * opts.validityBufferRatio;

    for (let attempt = 0; attempt < opts.retryCount; attempt++) {
      const startMs = opts.now();
      const rawResult = await this.client.set(key, token, { px: opts.ttlMs, nx: true });
      const acquired = rawResult === 'OK' || rawResult === true;

      if (acquired) {
        const elapsedMs = Math.max(0, opts.now() - startMs);
        const validityMs = opts.ttlMs - elapsedMs - driftMs;

        if (validityMs > minValidityMs) {
          return {
            key,
            token,
            ttlMs: opts.ttlMs,
            validityMs,
            expiresAtMs: startMs + opts.ttlMs - driftMs,
          };
        }

        // Release immediately via CAS so a slow acquisition does not block our own retry.
        await this.release(key, token);
      }

      if (attempt < opts.retryCount - 1) {
        const backoffMs = opts.retryDelayMs * Math.pow(2, attempt);
        if (backoffMs > 0) {
          await opts.sleep(backoffMs);
        }
      }
    }

    return null;
  }

  /**
   * Releases the lock atomically ONLY if `token` still matches the current holder.
   * Swallows transport errors so callers can rely on lease TTL expiration without crashing `finally`.
   */
  public async release(key: string, token: string): Promise<boolean> {
    try {
      const result = await this.client.eval(COMPARE_AND_DELETE_LOCK_LUA, [key], [token]);
      return result === 1 || result === true;
    } catch {
      // Transport error during unlock: lease will expire automatically via PX TTL.
      return false;
    }
  }

  /**
   * Extends the lock TTL atomically ONLY if `token` still matches the current holder.
   */
  public async extend(key: string, token: string, ttlMs: number): Promise<boolean> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError(`ttlMs must be a positive finite number, got ${ttlMs}`);
    }
    try {
      const result = await this.client.eval(COMPARE_AND_EXPIRE_LOCK_LUA, [key], [token, ttlMs]);
      return result === 1 || result === true;
    } catch {
      // Transport error during renewal: treat renewal as failed so callers stop unsafe work.
      return false;
    }
  }

  /**
   * Acquires the lock, executes `fn` with a `LeaseHandle`, and atomically releases in `finally`.
   * Throws `LockAcquireError` if the lock cannot be obtained.
   */
  public async withLock<T>(
    key: string,
    fn: (handle: LeaseHandle) => Promise<T>,
    overrides?: DistributedLockOptions,
  ): Promise<T> {
    const opts = resolveOptions(this.defaults, overrides);
    const handle = await this.acquire(key, overrides);
    if (!handle) {
      throw new LockAcquireError(key, opts.retryCount);
    }

    const leaseHandle: LeaseHandle = {
      ...handle,
      extend: (nextTtlMs = handle.ttlMs) => this.extend(handle.key, handle.token, nextTtlMs),
    };

    try {
      return await fn(leaseHandle);
    } finally {
      await this.release(handle.key, handle.token);
    }
  }
}
