import { describe, it, expect } from 'bun:test';
import {
  PgLeaderGuard,
  hashLeaderLockKey,
  executeBlueGreenHandshake,
  buildBlueGreenLeaderHandshakeBash,
  type AdvisoryLockConnection,
  type AdvisoryLockPool,
} from '../src/leader-guard';

interface MockLockState {
  holderId: string | null;
  calls: Array<{ id: string; query: string; params?: unknown[] }>;
  releaseCount: number;
}

function createMockPool(holderId: string, state: MockLockState): AdvisoryLockPool {
  return {
    async reserve(): Promise<AdvisoryLockConnection> {
      return {
        async unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T> {
          state.calls.push({ id: holderId, query, params });
          if (query.includes('pg_try_advisory_lock')) {
            if (state.holderId === null || state.holderId === holderId) {
              state.holderId = holderId;
              return [{ locked: true }] as T;
            }
            return [{ locked: false }] as T;
          }
          if (query.includes('pg_advisory_unlock')) {
            if (state.holderId === holderId) {
              state.holderId = null;
              return [{ unlocked: true }] as T;
            }
            return [{ unlocked: false }] as T;
          }
          throw new Error(`Unexpected query: ${query}`);
        },
        release() {
          state.releaseCount += 1;
        },
      };
    },
  };
}

describe('@kido/zero-downtime-deploy/leader-guard', () => {
  it('computes deterministic signed 32-bit FNV-1a advisory lock keys', () => {
    const k1 = hashLeaderLockKey('worker-pool-alpha');
    const k2 = hashLeaderLockKey('worker-pool-alpha');
    const k3 = hashLeaderLockKey('  worker-pool-alpha  ');
    const k4 = hashLeaderLockKey('worker-pool-beta');

    expect(k1).toBe(k2);
    expect(k1).toBe(k3);
    expect(k1).not.toBe(k4);
    expect(Number.isInteger(k1)).toBe(true);
    expect(k1).toBeGreaterThanOrEqual(-2_147_483_648);
    expect(k1).toBeLessThanOrEqual(2_147_483_647);
    expect(k1).not.toBe(0);
    // Trimmed empty string falls back deterministically
    expect(hashLeaderLockKey('   ')).toBe(hashLeaderLockKey('default-background-workers'));
  });

  it('promotes the first slot, keeps second in standby, and hands off on drainAndYield', async () => {
    const shared: MockLockState = { holderId: null, calls: [], releaseCount: 0 };
    const events: string[] = [];

    const blue = new PgLeaderGuard({
      pool: createMockPool('blue', shared),
      lockName: 'scheduler-singleton',
      slot: 'blue',
      pollIntervalMs: 60_000,
      onPromote: () => {
        events.push('blue:promote');
      },
      onDemote: () => {
        events.push('blue:demote');
      },
    });

    const green = new PgLeaderGuard({
      pool: createMockPool('green', shared),
      lockName: 'scheduler-singleton',
      slot: 'green',
      pollIntervalMs: 60_000,
      onPromote: () => {
        events.push('green:promote');
      },
      onDemote: () => {
        events.push('green:demote');
      },
    });

    expect(await blue.start()).toBe(true);
    expect(blue.isLeader()).toBe(true);
    expect(await green.start()).toBe(false);
    expect(green.isLeader()).toBe(false);
    expect(green.getState().role).toBe('standby');
    expect(shared.releaseCount).toBe(1); // green released unacquired reservation

    // Idempotent drainAndYield calls on blue should run onDemote exactly once
    await Promise.all([blue.drainAndYield('swap'), blue.drainAndYield('duplicate')]);
    expect(blue.isLeader()).toBe(false);
    expect(blue.isDraining()).toBe(true);
    expect(blue.getState().demotedAt).not.toBeNull();
    expect(shared.holderId).toBeNull();

    expect(await green.tryPromoteNow()).toBe(true);
    expect(green.isLeader()).toBe(true);
    expect(events).toEqual(['blue:promote', 'blue:demote', 'green:promote']);

    await green.stop();
    expect(green.getState().role).toBe('stopped');
    expect(shared.holderId).toBeNull();
  });

  it('rolls back and unlocks advisory lock when onPromote throws', async () => {
    const shared: MockLockState = { holderId: null, calls: [], releaseCount: 0 };
    const errors: string[] = [];

    const guard = new PgLeaderGuard({
      pool: createMockPool('candidate', shared),
      lockName: 'rollback-test',
      slot: 'green',
      pollIntervalMs: 60_000,
      onPromote: async () => {
        throw new Error('startup dependency unavailable');
      },
      onDemote: () => {},
      logger: {
        error: (msg) => errors.push(msg),
      },
    });

    const promoted = await guard.start();
    expect(promoted).toBe(false);
    expect(guard.isLeader()).toBe(false);
    expect(guard.getState().role).toBe('standby');
    expect(guard.getState().lastError).toBe('startup dependency unavailable');
    expect(shared.holderId).toBeNull();
    expect(shared.calls.some((c) => c.query.includes('pg_advisory_unlock'))).toBe(true);
    expect(shared.releaseCount).toBe(1);
    expect(errors.length).toBe(1);

    await guard.stop();
  });

  it('demotes cleanly if drainAndYield races with an in-flight onPromote hook', async () => {
    const shared: MockLockState = { holderId: null, calls: [], releaseCount: 0 };
    let resolvePromote!: () => void;
    const promoteStarted = new Promise<void>((resolve) => {
      resolvePromote = resolve;
    });
    let releasePromote!: () => void;
    const promoteGate = new Promise<void>((resolve) => {
      releasePromote = resolve;
    });
    let demoteCalls = 0;

    const guard = new PgLeaderGuard({
      pool: createMockPool('blue', shared),
      lockName: 'race-test',
      slot: 'blue',
      pollIntervalMs: 60_000,
      onPromote: async () => {
        resolvePromote();
        await promoteGate;
      },
      onDemote: async () => {
        demoteCalls += 1;
      },
    });

    const startPromise = guard.start();
    await promoteStarted;

    const drainPromise = guard.drainAndYield('sigterm');
    releasePromote();

    const [promoted] = await Promise.all([startPromise, drainPromise]);
    expect(promoted).toBe(false);
    expect(guard.isLeader()).toBe(false);
    expect(guard.isDraining()).toBe(true);
    expect(demoteCalls).toBe(1);
    expect(shared.holderId).toBeNull();
  });

  it('promotes immediately without touching pool when election is disabled', async () => {
    let reserveCalls = 0;
    let promoted = false;
    const guard = new PgLeaderGuard({
      pool: {
        async reserve() {
          reserveCalls += 1;
          throw new Error('should not reserve');
        },
      },
      lockName: 'standalone-test',
      enabled: false,
      onPromote: () => {
        promoted = true;
      },
      onDemote: () => {},
    });

    expect(await guard.start()).toBe(true);
    expect(promoted).toBe(true);
    expect(reserveCalls).toBe(0);
    expect(guard.isLeader()).toBe(true);
  });

  it('executes Blue-Green drain/promote handshake until idle and promotes candidate', async () => {
    let clock = 0;
    let polls = 0;
    const sequence: string[] = [];

    const result = await executeBlueGreenHandshake({
      oldSlot: 'app-blue',
      candidateSlot: 'app-green',
      maxDrainMs: 10_000,
      pollIntervalMs: 1_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      signalDrain: async (slot) => {
        sequence.push(`drain:${slot}`);
      },
      checkIdle: async () => {
        polls += 1;
        sequence.push(`poll:${polls}`);
        return polls >= 3;
      },
      stopOldSlot: async (slot) => {
        sequence.push(`stop:${slot}`);
      },
      signalPromote: async (slot) => {
        sequence.push(`promote:${slot}`);
      },
    });

    expect(result.drainSignaled).toBe(true);
    expect(result.drained).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.stoppedOldSlot).toBe(true);
    expect(result.promoted).toBe(true);
    expect(result.elapsedMs).toBe(2_000);
    expect(sequence).toEqual([
      'drain:app-blue',
      'poll:1',
      'poll:2',
      'poll:3',
      'stop:app-blue',
      'promote:app-green',
    ]);
  });

  it('times out handshake cleanly when old slot stays busy and still promotes candidate', async () => {
    let clock = 0;
    const result = await executeBlueGreenHandshake({
      oldSlot: 'app-blue',
      candidateSlot: 'app-green',
      maxDrainMs: 5_000,
      pollIntervalMs: 2_500,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      signalDrain: async () => {},
      checkIdle: async () => false,
      signalPromote: async () => {},
    });

    expect(result.drained).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.promoted).toBe(true);
    expect(result.elapsedMs).toBe(5_000);
  });

  it('generates validated bash Blue-Green handshake snippet and rejects unsafe paths', () => {
    const script = buildBlueGreenLeaderHandshakeBash({
      internalPort: 8080,
      drainPath: '/internal/leader/drain',
      statusPath: '/internal/leader/status',
      promotePath: '/internal/leader/promote',
      maxDrainSeconds: 45,
    });

    expect(script).toContain('http://127.0.0.1:8080/internal/leader/drain');
    expect(script).toContain('http://127.0.0.1:8080/internal/leader/status');
    expect(script).toContain('http://127.0.0.1:8080/internal/leader/promote');
    expect(script).toContain('45');

    expect(() =>
      buildBlueGreenLeaderHandshakeBash({
        internalPort: 0,
        drainPath: '/drain',
        statusPath: '/status',
        promotePath: '/promote',
      })
    ).toThrow();
    expect(() =>
      buildBlueGreenLeaderHandshakeBash({
        internalPort: 8080,
        drainPath: '/drain; rm -rf /',
        statusPath: '/status',
        promotePath: '/promote',
      })
    ).toThrow();
  });
});
