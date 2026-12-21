/**
 * @kido/async-sync — PostgreSQL Partition Archiver Test Suite
 *
 * Tests:
 * 1. Declarative Range Partitioning & Pruning Bounds
 * 2. Zero-Lock Detach & Cold-Tier S3/R2 Offload Engine
 * 3. TimescaleDB Hypertable & Storage Policy Builder
 */

import { describe, it, expect } from 'bun:test';
import {
  ColdTierPartitionArchiver,
  assertValidPgIdentifier,
  buildDeclarativePartParentSql,
  buildDeclarativePartParentStatements,
  buildDetachPartitionSql,
  buildPartitionPruningBounds,
  buildTimescaleHypertablePolicySql,
  buildTimescaleHypertablePolicyStatements,
  compressRowsToNdjsonGzip,
  decompressNdjsonGzipToRows,
  planMonthlyPartitions,
  planWeeklyPartitions,
  resolveColdFallbackCutoffIso,
} from './index';
import type { ColdStorageAdapter, ColdStoragePutResult, PgSqlExecutor } from './types';

describe('@kido/async-sync — pg-partition-archiver', () => {
  describe('Pattern 1: Declarative Range Partitioning & Partition Pruning', () => {
    it('buildPartitionPruningBounds: calculates bounded ISO range with 60s skew buffer', () => {
      const startMs = 1761825600000; // 2025-10-30T12:00:00.000Z
      const endMs = 1761832800000; // 2025-10-30T14:00:00.000Z

      const bounds = buildPartitionPruningBounds(startMs, endMs, 60_000);

      expect(bounds.startTimestampMs).toBe(startMs - 60_000);
      expect(bounds.endTimestampMs).toBe(endMs + 60_000);
      expect(bounds.minCreatedIso).toBe(new Date(startMs - 60_000).toISOString());
      expect(bounds.maxCreatedIso).toBe(new Date(endMs + 60_000).toISOString());
    });

    it('buildPartitionPruningBounds: defaults end timestamp and handles zero floor', () => {
      const bounds = buildPartitionPruningBounds(10_000, 20_000, 30_000);
      expect(bounds.startTimestampMs).toBe(0); // Math.max(0, 10000 - 30000)
      expect(bounds.minCreatedIso).toBe('1970-01-01T00:00:00.000Z');

      expect(() => buildPartitionPruningBounds(5000, 1000)).toThrow(/endTimestampMs cannot be earlier than startTimestampMs/);
    });

    it('resolveColdFallbackCutoffIso: computes deterministic cutoff date', () => {
      const nowMs = new Date('2026-10-30T00:00:00.000Z').getTime();
      const cutoff = resolveColdFallbackCutoffIso(90, nowMs);

      const expectedDate = new Date(nowMs - 90 * 86_400_000).toISOString();
      expect(cutoff).toBe(expectedDate);

      expect(() => resolveColdFallbackCutoffIso(0)).toThrow(/coldFallbackDays must be a positive number/);
    });

    it('planMonthlyPartitions: generates deterministic monthly partition specs', () => {
      const refDate = new Date('2026-10-15T10:00:00.000Z');
      const specs = planMonthlyPartitions({
        tableName: 'activity_log',
        schema: 'analytics',
        referenceDate: refDate,
        lookbackMonths: 1,
        premakeMonths: 1,
      });

      expect(specs.length).toBe(3);
      expect(specs[0].partitionName).toBe('activity_log_2026_09');
      expect(specs[1].partitionName).toBe('activity_log_2026_10');
      expect(specs[2].partitionName).toBe('activity_log_2026_11');

      expect(specs[1].rangeStartIso).toBe('2026-10-01T00:00:00.000Z');
      expect(specs[1].rangeEndIso).toBe('2026-11-01T00:00:00.000Z');
      expect(specs[1].qualifiedPartitionName).toBe('analytics.activity_log_2026_10');
      expect(specs[1].createSql).toMatch(/CREATE TABLE IF NOT EXISTS analytics\.activity_log_2026_10 PARTITION OF analytics\.activity_log FOR VALUES FROM \('2026-10-01T00:00:00\.000Z'\) TO \('2026-11-01T00:00:00\.000Z'\);/);
    });

    it('planWeeklyPartitions: generates deterministic UTC 7-day specs with ISO week number', () => {
      const refDate = new Date('2026-10-30T14:28:25.000Z'); // Friday of Week 44
      const specs = planWeeklyPartitions({
        tableName: 'activity_log',
        schema: 'public',
        referenceDate: refDate,
        lookbackWeeks: 0,
        premakeWeeks: 0,
      });

      expect(specs.length).toBe(1);
      expect(specs[0].partitionName).toBe('activity_log_2026_w44');
      expect(specs[0].qualifiedPartitionName).toBe('public.activity_log_2026_w44');
      expect(specs[0].rangeStartIso).toBe('2026-10-26T00:00:00.000Z'); // Monday
      expect(specs[0].rangeEndIso).toBe('2026-11-02T00:00:00.000Z'); // Next Monday
      expect(specs[0].createSql).toMatch(/PARTITION OF public\.activity_log/);
    });

    it('buildDeclarativePartParentSql: builds parent table DDL and optional default partition', () => {
      const ddl = buildDeclarativePartParentSql({
        tableName: 'audit_events',
        schema: 'security',
        partitionColumn: 'recorded_at',
        columnsSql: 'id uuid PRIMARY KEY, payload jsonb, recorded_at timestamptz NOT NULL',
        createDefaultPartition: true,
      });

      expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS security\.audit_events/);
      expect(ddl).toMatch(/PARTITION BY RANGE \(recorded_at\);/);
      expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS security\.audit_events_default PARTITION OF security\.audit_events DEFAULT;/);

      const statements = buildDeclarativePartParentStatements({
        tableName: 'events',
        columnsSql: 'id text, created_at timestamptz',
        createDefaultPartition: false,
      });
      expect(statements.length).toBe(1);
    });

    it('assertValidPgIdentifier: prevents SQL injection in identifiers', () => {
      expect(() => assertValidPgIdentifier('evil; DROP TABLE users;--')).toThrow(/Invalid PostgreSQL identifier/);
      expect(() => assertValidPgIdentifier('')).toThrow(/non-empty string/);
      expect(assertValidPgIdentifier('valid_table_name_1')).toBe('valid_table_name_1');
    });
  });

  describe('Pattern 2: Zero-Lock Partition Detach & Cold-Tier S3/R2 Offload Engine', () => {
    it('buildDetachPartitionSql: builds CONCURRENTLY and non-concurrent detach statements', () => {
      const concurrentSql = buildDetachPartitionSql('orders', 'orders_2026_09', {
        schema: 'ecommerce',
        concurrently: true,
      });
      expect(concurrentSql).toBe('ALTER TABLE ecommerce.orders DETACH PARTITION ecommerce.orders_2026_09 CONCURRENTLY;');

      const standardSql = buildDetachPartitionSql('orders', 'orders_2026_09', {
        concurrently: false,
      });
      expect(standardSql).toBe('ALTER TABLE public.orders DETACH PARTITION public.orders_2026_09;');
    });

    it('compressRowsToNdjsonGzip & decompress: verifies round-trip row parity and checksum', () => {
      const sampleRows = [
        { id: '1', user: 'alice', amount: 120.5, meta: { active: true } },
        { id: '2', user: 'bob', amount: 99.0, meta: { active: false } },
      ];

      const { buffer, manifest } = compressRowsToNdjsonGzip(sampleRows, {
        tableName: 'transactions',
        partitionName: 'transactions_2026_08',
        rangeStartIso: '2026-08-01T00:00:00.000Z',
        rangeEndIso: '2026-09-01T00:00:00.000Z',
        keyPrefix: 'cold-storage',
      });

      expect(manifest.rowCount).toBe(2);
      expect(manifest.tableName).toBe('transactions');
      expect(manifest.partitionName).toBe('transactions_2026_08');
      expect(manifest.objectKey).toBe('cold-storage/transactions/transactions_2026_08.ndjson.gz');
      expect(manifest.compressedBytes > 0).toBeTruthy();
      expect(manifest.sha256Checksum.length === 64).toBeTruthy();

      // Decompress and verify
      const restored = decompressNdjsonGzipToRows<typeof sampleRows[0]>(
        buffer,
        manifest.sha256Checksum,
      );
      expect(restored).toEqual(sampleRows);

      // Checksum mismatch detection
      expect(() => decompressNdjsonGzipToRows(buffer, '0000000000000000000000000000000000000000000000000000000000000000')).toThrow(/SHA-256 checksum mismatch/);
    });

    it('ColdTierPartitionArchiver: end-to-end archiver workflow with safe drop', async () => {
      const executedSql: string[] = [];
      const uploadedObjects: Record<string, { body: Buffer; metadata?: Record<string, string> }> = {};

      const mockSqlExecutor: PgSqlExecutor = {
        async executeRaw(sql: string) {
          executedSql.push(sql);
          return null;
        },
        async queryRaw<T>() {
          return [
            { id: 'tx-1', status: 'SETTLED', fee: 15 },
            { id: 'tx-2', status: 'REFUNDED', fee: 0 },
          ] as unknown as T[];
        },
      };

      const mockStorageAdapter: ColdStorageAdapter = {
        async putObject(params) {
          uploadedObjects[params.key] = {
            body: params.body,
            metadata: params.metadata,
          };
          return {
            uploadedBytes: params.body.byteLength,
            uploadedSha256: params.metadata?.sha256 ?? 'fake-sha',
            objectKey: params.key,
          };
        },
      };

      const archiver = new ColdTierPartitionArchiver({
        sqlExecutor: mockSqlExecutor,
        storageAdapter: mockStorageAdapter,
      });

      const result = await archiver.archivePartition({
        parentTable: 'activity_log',
        partitionName: 'activity_log_2026_07',
        schema: 'public',
        rangeStartIso: '2026-07-01T00:00:00.000Z',
        rangeEndIso: '2026-08-01T00:00:00.000Z',
        dropAfterVerify: true,
      });

      expect(result.detached).toBe(true);
      expect(result.dropped).toBe(true);
      expect(result.manifest.rowCount).toBe(2);

      // Verify SQL execution order
      expect(executedSql[0]).toBe('ALTER TABLE public.activity_log DETACH PARTITION public.activity_log_2026_07 CONCURRENTLY;');
      expect(executedSql[1]).toBe('DROP TABLE IF EXISTS public.activity_log_2026_07;');

      // Verify upload occurred
      expect(uploadedObjects[result.manifest.objectKey]).toBeTruthy();
      expect(uploadedObjects[`${result.manifest.objectKey}.manifest.json`]).toBeTruthy();
    });

    it('ColdTierPartitionArchiver: strict safety invariant prevents DROP TABLE on checksum mismatch', async () => {
      const executedSql: string[] = [];

      const mockSqlExecutor: PgSqlExecutor = {
        async executeRaw(sql: string) {
          executedSql.push(sql);
          return null;
        },
        async queryRaw<T>() {
          return [{ id: 'tx-1' }] as unknown as T[];
        },
      };

      const faultyStorageAdapter: ColdStorageAdapter = {
        async putObject(params) {
          return {
            uploadedBytes: params.body.byteLength,
            uploadedSha256: 'corrupted_or_mismatched_checksum',
            objectKey: params.key,
          };
        },
      };

      const archiver = new ColdTierPartitionArchiver({
        sqlExecutor: mockSqlExecutor,
        storageAdapter: faultyStorageAdapter,
      });

      await expect(async () => (() =>
          archiver.archivePartition({
            parentTable: 'activity_log',
            partitionName: 'activity_log_2026_07',
            schema: 'public',
            rangeStartIso: '2026-07-01T00:00:00.000Z',
            rangeEndIso: '2026-08-01T00:00:00.000Z',
            dropAfterVerify: true,
          }))()).rejects.toThrow(/Cold archive verification failed.*Detached partition was NOT dropped/);

      // CRITICAL ASSERTION: executedSql MUST NOT contain DROP TABLE
      const dropAttempt = executedSql.find((sql) => sql.includes('DROP TABLE'));
      expect(dropAttempt, 'DROP TABLE must never be executed on verification failure').toBe(undefined);
    });
  });

  describe('Pattern 3: TimescaleDB Hypertable & Storage Policy Builder', () => {
    it('buildTimescaleHypertablePolicySql: generates all 5 idempotent TimescaleDB statements', () => {
      const sql = buildTimescaleHypertablePolicySql({
        tableName: 'device_telemetry',
        schema: 'iot',
        timeColumn: 'recorded_at',
        chunkInterval: '7 days',
        segmentBy: ['tenant_id', 'device_type'],
        orderBy: 'recorded_at DESC',
        compressAfter: '14 days',
        retainAfter: '90 days',
      });

      expect(sql).toMatch(/SELECT create_hypertable\('iot\.device_telemetry', 'recorded_at', chunk_time_interval => INTERVAL '7 days', if_not_exists => TRUE\);/);
      expect(sql).toMatch(/SELECT set_chunk_time_interval\('iot\.device_telemetry', INTERVAL '7 days'\);/);
      expect(sql).toMatch(/ALTER TABLE iot\.device_telemetry SET \(timescaledb\.compress, timescaledb\.compress_segmentby = 'tenant_id, device_type', timescaledb\.compress_orderby = 'recorded_at DESC'\);/);
      expect(sql).toMatch(/SELECT add_compression_policy\('iot\.device_telemetry', INTERVAL '14 days', if_not_exists => TRUE\);/);
      expect(sql).toMatch(/SELECT add_retention_policy\('iot\.device_telemetry', INTERVAL '90 days', if_not_exists => TRUE\);/);

      const statements = buildTimescaleHypertablePolicyStatements({
        tableName: 'price_ticks',
        spaceColumn: 'symbol',
        spacePartitions: 4,
        compressAfter: '7 days',
      });
      expect(statements.length).toBe(5);
      expect(statements[2]).toBe("SELECT add_dimension('public.price_ticks', by_hash('symbol', 4), if_not_exists => TRUE);");
    });

    it('buildTimescaleHypertablePolicySql: rejects invalid interval strings to prevent SQL injection', () => {
      expect(() =>
          buildTimescaleHypertablePolicySql({
            tableName: 'logs',
            chunkInterval: "7 days'; DROP TABLE logs; --",
          })).toThrow(/Invalid PostgreSQL chunkInterval/);
    });
  });
});
