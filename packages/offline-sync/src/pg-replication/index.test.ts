import { describe, test, expect } from 'bun:test';
import {
  parsePgLsn,
  calculateLsnLagBytes,
  evaluateLogicalReplicationHealth,
  buildSubscriptionAutoRecoverySql,
  assertValidPgIdentifier,
  toQualifiedViewName,
  isAlreadyMaterializedPgError,
  AdvisoryLockedViewRefresher,
  type PgSqlExecutor,
} from '../index';

describe('@kido/offline-sync — PostgreSQL Logical Replication & TimescaleDB CAGG Refresher', () => {
  test('1. parsePgLsn & calculateLsnLagBytes: accurately parses 64-bit hex LSNs and computes byte lag', () => {
    expect(parsePgLsn('0/0')).toBe(0n);
    expect(parsePgLsn('0/16B3748')).toBe(0x16b3748n);
    expect(parsePgLsn('1/00000000')).toBe(0x100000000n);
    expect(parsePgLsn('2A/FF000100')).toBe((0x2an << 32n) + 0xff000100n);

    // Exact 16 MB lag across upper/lower 32-bit boundary
    const flushLsn = '1/01000000';
    const receivedLsn = '1/00000000';
    expect(calculateLsnLagBytes(flushLsn, receivedLsn)).toBe(16 * 1024 * 1024);
    expect(calculateLsnLagBytes(receivedLsn, flushLsn)).toBe(16 * 1024 * 1024);

    expect(() => parsePgLsn('')).toThrow(/Invalid PostgreSQL LSN/);
    expect(() => parsePgLsn('invalid-lsn')).toThrow(/Invalid PostgreSQL LSN format/);
    expect(() => parsePgLsn('123456789/0')).toThrow(/Invalid PostgreSQL LSN format/);
  });

  test('2. evaluateLogicalReplicationHealth: reports healthy when worker is active, tables are ready, and lag is low', () => {
    const now = new Date('2026-10-16T12:00:00.000Z');
    const report = evaluateLogicalReplicationHealth({
      stats: {
        subname: 'processor_sub',
        pid: 4182,
        received_lsn: '0/16B3748',
        last_msg_receipt_time: new Date('2026-10-16T11:59:30.000Z'),
      },
      relations: [
        { srrelid: 'public.stocks', srsubstate: 'r' },
        { srrelid: 'public.stock_ohlc', srsubstate: 'r' },
      ],
      slot: {
        slot_name: 'processor_sub',
        active: true,
        confirmed_flush_lsn: '0/16B3848', // 256 bytes difference
      },
      now,
    });

    expect(report.isHealthy).toBe(true);
    expect(report.issues.length).toBe(0);
    expect(report.warnings.length).toBe(0);
    expect(report.shouldTriggerAutoRecovery).toBe(false);
    expect(report.metrics.tablesReady).toBe(2);
    expect(report.metrics.totalTables).toBe(2);
    expect(report.metrics.lagBytes).toBe(256);
    expect(report.metrics.lastMessageAgo).toBe(30_000);
    expect(report.metrics.workerPid).toBe(4182);
  });

  test('3. evaluateLogicalReplicationHealth: detects dead worker, non-ready tables, inactive slot, stale messages, and high lag', () => {
    const now = new Date('2026-10-16T12:00:00.000Z');
    const report = evaluateLogicalReplicationHealth({
      stats: {
        subname: 'processor_sub',
        pid: null,
        received_lsn: '1/00000000',
        last_msg_receipt_time: new Date('2026-10-16T11:45:00.000Z'), // 15 mins ago
      },
      relations: [
        { srrelid: 'public.stocks', srsubstate: 'r' },
        { srrelid: 'public.news', srsubstate: 'd' }, // copying data, not ready
      ],
      slot: {
        slot_name: 'processor_sub',
        active: false,
        confirmed_flush_lsn: '1/02000000', // 32 MB lag
      },
      consecutiveFailures: 3,
      maxConsecutiveFailures: 3,
      now,
    });

    expect(report.isHealthy).toBe(false);
    expect(report.shouldTriggerAutoRecovery).toBe(true);
    expect(report.metrics.tablesReady).toBe(1);
    expect(report.metrics.totalTables).toBe(2);
    expect(report.metrics.notReadyTables).toEqual(['public.news']);
    expect(report.metrics.lagBytes).toBe(32 * 1024 * 1024);

    expect(report.issues.includes('Subscription worker process is not running')).toBeTruthy();
    expect(report.issues.includes('1 table(s) not in ready state: public.news')).toBeTruthy();
    expect(report.issues.includes('Replication slot is not active')).toBeTruthy();
    expect(report.warnings.some((w) => w.includes('No message received in 15 minutes'))).toBeTruthy();
    expect(report.warnings.some((w) => w.includes('High replication lag: 32.00 MB'))).toBeTruthy();
  });

  test('4. evaluateLogicalReplicationHealth: gates auto-recovery on consecutiveFailures when specified', () => {
    const reportBelowThreshold = evaluateLogicalReplicationHealth({
      stats: { subname: 'processor_sub', pid: 1001, received_lsn: '0/100' },
      relations: [],
      slot: null,
      consecutiveFailures: 1,
      maxConsecutiveFailures: 3,
    });

    expect(reportBelowThreshold.isHealthy).toBe(false);
    expect(reportBelowThreshold.shouldTriggerAutoRecovery).toBe(false);

    const reportAtThreshold = evaluateLogicalReplicationHealth({
      stats: { subname: 'processor_sub', pid: 1001, received_lsn: '0/100' },
      relations: [],
      slot: null,
      consecutiveFailures: 3,
      maxConsecutiveFailures: 3,
    });

    expect(reportAtThreshold.isHealthy).toBe(false);
    expect(reportAtThreshold.shouldTriggerAutoRecovery).toBe(true);
  });

  test('5. buildSubscriptionAutoRecoverySql & identifier validation: prevents SQL injection', () => {
    expect(buildSubscriptionAutoRecoverySql('processor_sub')).toBe('ALTER SUBSCRIPTION processor_sub REFRESH PUBLICATION WITH (copy_data = true)');
    expect(buildSubscriptionAutoRecoverySql('analytics_sub_01', false)).toBe('ALTER SUBSCRIPTION analytics_sub_01 REFRESH PUBLICATION WITH (copy_data = false)');

    expect(() => buildSubscriptionAutoRecoverySql('processor_sub; DROP TABLE users;--')).toThrow(/Invalid PostgreSQL subscriptionName/);
    expect(() => assertValidPgIdentifier('123_invalid')).toThrow(/Invalid PostgreSQL identifier/);
    expect(toQualifiedViewName('stock_ohlc_5m')).toBe('public.stock_ohlc_5m');
    expect(toQualifiedViewName('market.stock_ohlc_5m')).toBe('market.stock_ohlc_5m');
  });

  test('6. AdvisoryLockedViewRefresher: coordinates CAGG & Materialized View refresh, skips overlapping locks, and handles PG 22023 gracefully', async () => {
    const executedLog: Array<{ sql: string; params?: unknown[] }> = [];
    let lockAvailable = true;
    let throwOverlapError = false;

    const mockExecutor: PgSqlExecutor = {
      async queryRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
        executedLog.push({ sql, params });
        if (sql.includes('pg_try_advisory_lock')) {
          return [{ locked: lockAvailable } as unknown as T];
        }
        return [];
      },
      async executeRaw(sql: string, params?: unknown[]): Promise<unknown> {
        executedLog.push({ sql, params });
        if (throwOverlapError && sql.includes('refresh_continuous_aggregate')) {
          const err = new Error(
            'Raw query failed. Code: `22023`. Message: refresh window too small / overlaps with existing range',
          );
          throw err;
        }
        return 1;
      },
    };

    const refresher = new AdvisoryLockedViewRefresher(mockExecutor);

    // Case A: Successful CAGG refresh acquires and releases advisory lock
    const res1 = await refresher.refreshContinuousAggregate({
      viewName: 'stock_ohlc_1m',
      startOffsetMs: 3_600_000,
    });
    expect(res1.status).toBe('refreshed');
    expect(res1.viewName).toBe('public.stock_ohlc_1m');
    expect(res1.lockKey).toBe('cagg-refresh:public.stock_ohlc_1m');
    expect(executedLog.some((e) =>
        e.sql.includes(
          "CALL refresh_continuous_aggregate('public.stock_ohlc_1m', public.current_unix_ms() - 3600000, NULL)",
        ),
      )).toBeTruthy();
    expect(executedLog.some(
        (e) =>
          e.sql.includes('pg_advisory_unlock') &&
          e.params?.[0] === 'cagg-refresh:public.stock_ohlc_1m',
      )).toBeTruthy();

    // Case B: Lock already held by another worker -> skips cleanly without unlocking someone else's lock
    executedLog.length = 0;
    lockAvailable = false;
    const res2 = await refresher.refreshContinuousAggregate({
      viewName: 'stock_ohlc_1m',
      startOffsetMs: 3_600_000,
    });
    expect(res2.status).toBe('skipped_locked');
    expect(executedLog.length).toBe(1); // Only pg_try_advisory_lock was called

    // Case C: PostgreSQL error 22023 (overlaps with existing range) -> treated as skipped_already_materialized and unlocks
    executedLog.length = 0;
    lockAvailable = true;
    throwOverlapError = true;
    const res3 = await refresher.refreshContinuousAggregate({
      viewName: 'stock_ohlc_5m',
      startOffsetMs: 7_200_000,
    });
    expect(res3.status).toBe('skipped_already_materialized');
    expect(isAlreadyMaterializedPgError({ code: '22023' })).toBeTruthy();
    expect(executedLog.some((e) => e.sql.includes('pg_advisory_unlock')), 'Advisory lock must still be released in finally block after 22023').toBeTruthy();

    // Case D: Batch refresh of CAGG windows + Materialized View CONCURRENTLY
    executedLog.length = 0;
    throwOverlapError = false;
    const batchResults = await refresher.refreshBatch(
      [{ viewName: 'stock_ohlc_15m', startOffsetMs: 86_400_000 }],
      ['stock_ohlc_day_latest'],
    );
    expect(batchResults.length).toBe(2);
    expect(batchResults[0].status).toBe('refreshed');
    expect(batchResults[1].status).toBe('refreshed');
    expect(executedLog.some(
        (e) =>
          e.sql ===
          'REFRESH MATERIALIZED VIEW CONCURRENTLY public.stock_ohlc_day_latest',
      )).toBeTruthy();
  });
});
