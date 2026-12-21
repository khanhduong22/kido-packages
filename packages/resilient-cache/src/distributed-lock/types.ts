/**
 * Minimal runtime-agnostic Redis adapter required by `RedisLeaseLock`.
 * Implementations must map `set` to `SET key value PX <px> NX` and `eval` to Lua script execution.
 */
export interface RedisLockClient {
  set(
    key: string,
    value: string,
    options: { px: number; nx: true },
  ): Promise<'OK' | string | boolean | null>;
  eval(
    script: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown>;
}

/** Configuration for acquiring and validating a distributed lease lock. */
export interface DistributedLockOptions {
  /** Lease duration in milliseconds (default: `30_000`). */
  ttlMs?: number;
  /** Maximum acquisition attempts (default: `5`). */
  retryCount?: number;
  /** Base exponential backoff delay between failed attempts in ms (default: `200`). */
  retryDelayMs?: number;
  /** Max random pre-acquire jitter in ms to dampen thundering herds (default: `50`). */
  jitterMaxMs?: number;
  /** Fractional clock-drift allowance subtracted from TTL (default: `0.01`, i.e. 1%). */
  clockDriftFactor?: number;
  /** Fixed clock-drift padding in ms (default: `2`). */
  clockDriftPaddingMs?: number;
  /** Minimum fraction of `ttlMs` that must remain valid after acquiring (default: `0.1`). */
  validityBufferRatio?: number;
  /** Injectable wall-clock function in ms (default: `Date.now`). */
  now?: () => number;
  /** Injectable sleep helper for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable PRNG returning `[0, 1)` for jitter (default: `Math.random`). */
  random?: () => number;
  /** Injectable unique owner token generator (default: CSPRNG UUID + timestamp). */
  tokenFactory?: () => string;
}

/** Active lock metadata returned upon successful acquisition. */
export interface LockHandle {
  key: string;
  token: string;
  ttlMs: number;
  /** Conservative remaining validity window in ms after subtracting elapsed time and clock drift. */
  validityMs: number;
  /** Conservative wall-clock timestamp (ms) when the caller must assume the lease may expire. */
  expiresAtMs: number;
}

/** Handle passed to the `withLock` callback with a bound renewal helper. */
export interface LeaseHandle extends LockHandle {
  /** Atomically extends the lease TTL only if this handle still owns the lock. */
  extend(ttlMs?: number): Promise<boolean>;
}

/** Thrown by `RedisLeaseLock.withLock` when the lease cannot be acquired within `retryCount`. */
export class LockAcquireError extends Error {
  public readonly key: string;
  public readonly attempts: number;

  constructor(key: string, attempts: number) {
    super(`Failed to acquire distributed lock for key "${key}" after ${attempts} attempt(s)`);
    this.name = 'LockAcquireError';
    this.key = key;
    this.attempts = attempts;
  }
}
