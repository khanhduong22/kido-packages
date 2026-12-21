import { describe, expect, it } from 'bun:test';
import {
  COMPARE_AND_DELETE_LOCK_LUA,
  COMPARE_AND_EXPIRE_LOCK_LUA,
  InMemoryLeaseLockClient,
  LockAcquireError,
  RedisLeaseLock,
  type RedisLockClient,
} from './index';

describe('distributed-lock', () => {
  it('enforces exclusive ownership, rejects wrong-owner release and renewal, and honors TTL expiry', async () => {
    let clock = 1_000;
    const client = new InMemoryLeaseLockClient({ now: () => clock });
    const lock = new RedisLeaseLock(client, {
      ttlMs: 1_000,
      retryCount: 1,
      jitterMaxMs: 0,
      now: () => clock,
      sleep: async () => {},
    });

    const handleA = await lock.acquire('job:sync');
    expect(handleA).not.toBeNull();
    expect(await lock.acquire('job:sync')).toBeNull();

    // Wrong owner cannot release or extend
    expect(await lock.release('job:sync', 'wrong-token')).toBe(false);
    expect(await lock.extend('job:sync', 'wrong-token', 5_000)).toBe(false);
    expect(client.peek('job:sync')?.value).toBe(handleA!.token);

    // Valid owner renews TTL
    expect(await lock.extend('job:sync', handleA!.token, 2_000)).toBe(true);
    clock += 1_500;
    expect(await lock.acquire('job:sync')).toBeNull();

    // Valid owner releases cleanly
    expect(await lock.release('job:sync', handleA!.token)).toBe(true);
    expect(await lock.release('job:sync', handleA!.token)).toBe(false);

    // After expiry, a new owner can acquire
    const handleB = await lock.acquire('job:sync');
    expect(handleB).not.toBeNull();
    clock += 1_000;
    expect(await lock.extend('job:sync', handleB!.token, 2_000)).toBe(false);
    const handleC = await lock.acquire('job:sync');
    expect(handleC).not.toBeNull();
  });

  it('applies pre-acquire random jitter and exponential backoff retries', async () => {
    const sleeps: number[] = [];
    let setCalls = 0;

    const flakyClient: RedisLockClient = {
      async set() {
        setCalls++;
        return setCalls === 3 ? 'OK' : null;
      },
      async eval() {
        return 1;
      },
    };

    const lock = new RedisLeaseLock(flakyClient, {
      ttlMs: 5_000,
      retryCount: 4,
      retryDelayMs: 100,
      jitterMaxMs: 50,
      random: () => 0.5, // jitter = 25ms
      now: () => 10_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const handle = await lock.acquire('resource:1');
    expect(handle).not.toBeNull();
    expect(setCalls).toBe(3);
    expect(sleeps).toEqual([25, 100, 200]);
  });

  it('releases acquired lock when elapsed time violates clock-drift validity buffer', async () => {
    let clock = 0;
    let evalCalls = 0;
    const underlying = new InMemoryLeaseLockClient({ now: () => clock });
    const slowClient: RedisLockClient = {
      async set(key, value, options) {
        const res = await underlying.set(key, value, options);
        // Simulate a 950ms stall on a 1000ms lock during attempt 1
        if (clock === 0) {
          clock += 950;
        }
        return res;
      },
      async eval(script, keys, args) {
        evalCalls++;
        expect(script).toBe(COMPARE_AND_DELETE_LOCK_LUA);
        return underlying.eval(script, keys, args);
      },
    };

    const lock = new RedisLeaseLock(slowClient, {
      ttlMs: 1_000,
      retryCount: 2,
      retryDelayMs: 0,
      jitterMaxMs: 0,
      clockDriftFactor: 0.01,
      clockDriftPaddingMs: 2,
      validityBufferRatio: 0.1,
      now: () => clock,
      sleep: async () => {},
    });

    const handle = await lock.acquire('slow:lock');
    expect(handle).not.toBeNull();
    expect(evalCalls).toBe(1);
    expect(handle!.validityMs).toBeGreaterThan(100);
  });

  it('supports withLock lifecycle, renewal helper, error preservation, and LockAcquireError', async () => {
    const client = new InMemoryLeaseLockClient();
    const lock = new RedisLeaseLock(client, {
      ttlMs: 5_000,
      retryCount: 2,
      retryDelayMs: 0,
      jitterMaxMs: 0,
      sleep: async () => {},
    });

    const result = await lock.withLock('task:alpha', async (lease) => {
      expect(await lease.extend(10_000)).toBe(true);
      expect(client.size).toBe(1);
      return 'done';
    });
    expect(result).toBe('done');
    expect(client.size).toBe(0);

    // Releases even when callback throws, preserving the original error
    await expect(
      lock.withLock('task:beta', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(client.size).toBe(0);

    // Throws LockAcquireError when held by another owner
    const held = await lock.acquire('task:busy');
    expect(held).not.toBeNull();
    await expect(lock.withLock('task:busy', async () => 'nope')).rejects.toBeInstanceOf(
      LockAcquireError,
    );
  });

  it('fails safely returning false on Redis eval errors and never calls blind DEL', async () => {
    const scripts: string[] = [];
    const errorClient: RedisLockClient = {
      async set() {
        return 'OK';
      },
      async eval(script) {
        scripts.push(script);
        throw new Error('ECONNRESET');
      },
    };

    const lock = new RedisLeaseLock(errorClient, { jitterMaxMs: 0 });
    expect(await lock.release('k', 'tok')).toBe(false);
    expect(await lock.extend('k', 'tok', 1_000)).toBe(false);
    expect(scripts).toEqual([COMPARE_AND_DELETE_LOCK_LUA, COMPARE_AND_EXPIRE_LOCK_LUA]);
  });
});
