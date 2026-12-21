import { COMPARE_AND_DELETE_LOCK_LUA, COMPARE_AND_EXPIRE_LOCK_LUA } from './scripts';
import type { RedisLockClient } from './types';

interface MemoryLeaseEntry {
  value: string;
  expiresAtMs: number;
}

export interface InMemoryLeaseLockClientOptions {
  /** Injectable clock in ms for deterministic expiry tests (default: `Date.now`). */
  now?: () => number;
}

/**
 * Single-process in-memory `RedisLockClient` for Tier-0 SME deployments and unit tests.
 * Enforces exact `SET NX PX`, compare-and-DEL, and compare-and-PEXPIRE semantics.
 */
export class InMemoryLeaseLockClient implements RedisLockClient {
  private readonly store = new Map<string, MemoryLeaseEntry>();
  private readonly now: () => number;

  constructor(options: InMemoryLeaseLockClientOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  private pruneIfExpired(key: string): MemoryLeaseEntry | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAtMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  public async set(
    key: string,
    value: string,
    options: { px: number; nx: true },
  ): Promise<'OK' | null> {
    if (!Number.isFinite(options.px) || options.px <= 0) {
      throw new RangeError(`Lock px TTL must be a positive finite number, got ${options.px}`);
    }

    const active = this.pruneIfExpired(key);
    if (options.nx && active) {
      return null;
    }

    this.store.set(key, {
      value,
      expiresAtMs: this.now() + options.px,
    });
    return 'OK';
  }

  public async eval(
    script: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<number> {
    const normalized = script.trim();
    const key = keys[0];
    const token = args[0];

    if (typeof key !== 'string' || typeof token !== 'string') {
      throw new TypeError('Lock Lua scripts require KEYS[1] key and ARGV[1] owner token strings');
    }

    if (normalized === COMPARE_AND_DELETE_LOCK_LUA) {
      const active = this.pruneIfExpired(key);
      if (!active || active.value !== token) {
        return 0;
      }
      this.store.delete(key);
      return 1;
    }

    if (normalized === COMPARE_AND_EXPIRE_LOCK_LUA) {
      const nextTtlMs = Number(args[1]);
      if (!Number.isFinite(nextTtlMs) || nextTtlMs <= 0) {
        throw new RangeError(`Lock renewal TTL must be a positive finite number, got ${args[1]}`);
      }
      const active = this.pruneIfExpired(key);
      if (!active || active.value !== token) {
        return 0;
      }
      active.expiresAtMs = this.now() + nextTtlMs;
      return 1;
    }

    throw new Error('Unsupported Lua script passed to InMemoryLeaseLockClient');
  }

  /** Returns the current unexpired entry for inspection in tests. */
  public peek(key: string): { value: string; expiresAtMs: number } | null {
    const active = this.pruneIfExpired(key);
    return active ? { ...active } : null;
  }

  /** Removes all entries. */
  public clear(): void {
    this.store.clear();
  }

  /** Returns count of currently unexpired keys. */
  public get size(): number {
    for (const key of Array.from(this.store.keys())) {
      this.pruneIfExpired(key);
    }
    return this.store.size;
  }
}
