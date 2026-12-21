import { describe, it, expect } from 'bun:test';
import {
  PgRangePartitionManager,
  withPartitionPruningBounds,
  extractPruningBounds,
  ColdTierArchiver,
  createAuditEntry,
  GENESIS_HASH,
  type AuditEntry,
} from './index';

describe('PgRangePartitionManager (Declarative Range Partitioning)', () => {
  it('1.1 should compute monthly partition spec with UTC-safe boundaries', () => {
    const octDate = new Date('2026-10-15T12:00:00.000Z');
    const spec = PgRangePartitionManager.getMonthlyPartitionSpec(octDate, 'AuditLog');

    expect(spec.partitionName).toBe('AuditLog_y2026m10');
    expect(spec.year).toBe(2026);
    expect(spec.month).toBe(10);
    expect(spec.rangeStartIso).toBe('2026-10-01T00:00:00.000Z');
    expect(spec.rangeEndIso).toBe('2026-11-01T00:00:00.000Z');
    expect(spec.baseTable).toBe('AuditLog');
  });

  it('1.2 should cleanly handle December to January rollover in UTC', () => {
    const decDate = new Date('2026-12-31T23:59:59.999Z');
    const spec = PgRangePartitionManager.getMonthlyPartitionSpec(decDate, 'SessionAuditLog');

    expect(spec.partitionName).toBe('SessionAuditLog_y2026m12');
    expect(spec.year).toBe(2026);
    expect(spec.month).toBe(12);
    expect(spec.rangeStartIso).toBe('2026-12-01T00:00:00.000Z');
    expect(spec.rangeEndIso).toBe('2027-01-01T00:00:00.000Z');
  });

  it('1.3 should format PostgreSQL timestamp literals properly', () => {
    const formatted = PgRangePartitionManager.formatPgTimestampLiteral('2026-10-01T00:00:00.000Z');
    expect(formatted).toBe('2026-10-01 00:00:00+00');
  });

  it('1.4 should generate PostgreSQL declarative partition DDL with BRIN index', () => {
    const spec = PgRangePartitionManager.getMonthlyPartitionSpec(new Date('2026-10-15T00:00:00.000Z'));
    const ddl = PgRangePartitionManager.buildPartitionDDL(spec, {
      timestampColumn: 'timestamp',
      brinPagesPerRange: 32,
    });

    expect(ddl.includes('CREATE TABLE IF NOT EXISTS "AuditLog_y2026m10" PARTITION OF "AuditLog"')).toBeTruthy();
    expect(ddl.includes("FOR VALUES FROM ('2026-10-01 00:00:00+00') TO ('2026-11-01 00:00:00+00')")).toBeTruthy();
    expect(ddl.includes('USING BRIN ("timestamp") WITH (pages_per_range = 32)')).toBeTruthy();
  });

  it('1.5 should support parent table DDL and additional local indexes', () => {
    const spec = PgRangePartitionManager.getMonthlyPartitionSpec(new Date('2026-10-01T00:00:00.000Z'), 'SessionAuditLog');
    const ddl = PgRangePartitionManager.buildPartitionDDL(spec, {
      timestampColumn: 'createdAt',
      includeParentDDL: true,
      additionalIndexes: [
        { columns: ['userId', 'createdAt'], using: 'btree' },
        { columns: ['action', 'createdAt'] },
      ],
    });

    expect(ddl.includes('PARTITION BY RANGE ("createdAt")')).toBeTruthy();
    expect(ddl.includes('CREATE TABLE IF NOT EXISTS "SessionAuditLog_default"')).toBeTruthy();
    expect(ddl.includes('USING BRIN ("createdAt")')).toBeTruthy();
    expect(ddl.includes('INDEX IF NOT EXISTS "idx_SessionAuditLog_y2026m10_userId_createdAt"')).toBeTruthy();
  });

  it('1.6 should generate zero-lock concurrent detach SQL', () => {
    const sql = PgRangePartitionManager.buildDetachPartitionConcurrentlySQL('AuditLog_y2025m06', 'AuditLog');
    expect(sql).toBe('ALTER TABLE "AuditLog" DETACH PARTITION "AuditLog_y2025m06" CONCURRENTLY;');
  });

  it('1.7 should plan maintenance with premakeMonths and cold partitions', () => {
    const now = new Date('2026-10-15T00:00:00.000Z');
    const plan = PgRangePartitionManager.planPartitionMaintenance(now, {
      premakeMonths: 2,
      hotRetentionMonths: 3,
      lookbackMonthsForDetach: 2,
    });

    expect(plan.currentPartition.partitionName).toBe('AuditLog_y2026m10');
    // Hot partitions: month 0 (Oct), month 1 (Nov), month 2 (Dec)
    expect(plan.hotPartitionsToEnsure.length).toBe(3);
    expect(plan.hotPartitionsToEnsure[0].partitionName).toBe('AuditLog_y2026m10');
    expect(plan.hotPartitionsToEnsure[1].partitionName).toBe('AuditLog_y2026m11');
    expect(plan.hotPartitionsToEnsure[2].partitionName).toBe('AuditLog_y2026m12');

    // Cold partitions: older than 3 months
    expect(plan.coldPartitionsToDetach.length > 0).toBeTruthy();
    expect(plan.generatedSql.detachPartitionsSql.length > 0).toBeTruthy();
    expect(plan.generatedSql.detachPartitionsSql[0].includes('DETACH PARTITION')).toBeTruthy();
  });
});

describe('withPartitionPruningBounds (Partition Pruning Query Enforcer)', () => {
  it('2.1 should inject default 30-day hot window when no date filter exists', () => {
    const now = new Date('2026-10-30T12:00:00.000Z');
    const rawWhere = { userId: 'usr_abc123', action: 'LOGIN' };
    const bounded = withPartitionPruningBounds(rawWhere, {
      now,
      defaultHotDays: 30,
      timestampField: 'createdAt',
    });

    expect(bounded.userId).toBe('usr_abc123');
    expect(bounded.action).toBe('LOGIN');
    expect(bounded.createdAt).toBeTruthy();
    expect(bounded.createdAt.gte instanceof Date).toBeTruthy();
    expect(bounded.createdAt.lte instanceof Date).toBeTruthy();

    const diffDays = (bounded.createdAt.lte.getTime() - bounded.createdAt.gte.getTime()) / (1000 * 60 * 60 * 24);
    expect(Math.round(diffDays)).toBe(30);
  });

  it('2.2 should respect explicit startDate and endDate', () => {
    const rawWhere = { status: 'SUCCESS' };
    const bounded = withPartitionPruningBounds(rawWhere, {
      startDate: '2026-10-01',
      endDate: '2026-10-15',
      timestampField: 'timestamp',
    });

    expect(bounded.status).toBe('SUCCESS');
    expect(bounded.timestamp.gte.toISOString().slice(0, 10)).toBe('2026-10-01');
    expect(bounded.timestamp.lte.toISOString().includes('2026-10-15T23:59:59.999Z')).toBeTruthy();
  });

  it('2.3 should preserve existing where range without overwriting', () => {
    const customGte = new Date('2026-09-01T00:00:00.000Z');
    const customLte = new Date('2026-09-10T00:00:00.000Z');
    const rawWhere = {
      action: 'CHECKIN',
      createdAt: { gte: customGte, lte: customLte },
    };

    const bounded = withPartitionPruningBounds(rawWhere, { timestampField: 'createdAt' });
    expect(bounded.createdAt.gte.getTime()).toBe(customGte.getTime());
    expect(bounded.createdAt.lte.getTime()).toBe(customLte.getTime());
  });

  it('2.4 should extract diagnostic pruning bounds info', () => {
    const where = {
      createdAt: {
        gte: new Date('2026-10-01T00:00:00.000Z'),
        lte: new Date('2026-10-11T00:00:00.000Z'),
      },
    };

    const info = extractPruningBounds(where, 'createdAt');
    expect(info !== null).toBeTruthy();
    expect(info?.field).toBe('createdAt');
    expect(info?.durationDays).toBe(10);
    expect(info?.isCustomRange).toBe(true);
  });
});

describe('ColdTierArchiver (Uber/Stripe Zero-Lock Detach & Hash Chain Boundary Anchor)', () => {
  function generateTestChain(count: number, initialHash: string = GENESIS_HASH): AuditEntry[] {
    const entries: AuditEntry[] = [];
    let prev = initialHash;

    for (let i = 0; i < count; i++) {
      const entry = createAuditEntry(
        {
          id: `entry_${i + 1}`,
          timestamp: 1761800000000 + i * 1000,
          actor: {
            userId: `user_${i}`,
            role: 'staff',
            ipAddress: '127.0.0.1',
            userAgent: 'TestAgent/1.0',
            branchId: 'branch_01',
          },
          action: 'CHECKIN',
          entityId: `shift_${i}`,
          payload: { shiftIdx: i },
        },
        prev
      );
      entries.push(entry);
      prev = entry.currentHash;
    }

    return entries;
  }

  it('3.1 should seal cold partition archive and produce immutable ColdPartitionManifest', () => {
    const records = generateTestChain(10);
    const sealed = ColdTierArchiver.sealColdPartitionArchive({
      partitionName: 'AuditLog_y2026m06',
      rangeStartIso: '2026-06-01T00:00:00.000Z',
      rangeEndIso: '2026-07-01T00:00:00.000Z',
      records,
      storageUri: 's3://acme-cold-archive/audit-log/AuditLog_y2026m06.ndjson.gz',
    });

    expect(sealed.isValid).toBe(true);
    expect(sealed.manifest.rowCount).toBe(10);
    expect(sealed.manifest.firstRecordId).toBe('entry_1');
    expect(sealed.manifest.lastRecordId).toBe('entry_10');
    expect(sealed.manifest.firstHash).toBe(records[0].currentHash);
    expect(sealed.manifest.lastHash).toBe(records[9].currentHash);
    expect(sealed.manifest.merkleRoot.length).toBe(64);
    expect(sealed.manifest.payloadSha256.length).toBe(64);
    expect(sealed.ndjsonPayload.includes('entry_1')).toBeTruthy();
    expect(sealed.ndjsonPayload.includes('entry_10')).toBeTruthy();
  });

  it('3.2 should handle empty cold partition gracefully', () => {
    const sealed = ColdTierArchiver.sealColdPartitionArchive({
      partitionName: 'AuditLog_y2026m01',
      rangeStartIso: '2026-01-01T00:00:00.000Z',
      rangeEndIso: '2026-02-01T00:00:00.000Z',
      records: [],
    });

    expect(sealed.isValid).toBe(true);
    expect(sealed.manifest.rowCount).toBe(0);
    expect(sealed.manifest.firstHash).toBe(GENESIS_HASH);
    expect(sealed.manifest.lastHash).toBe(GENESIS_HASH);
  });

  it('3.3 should detect tampering when sealing a corrupted cold partition', () => {
    const records = generateTestChain(5);
    // Tamper with record 2 payload
    records[2].payload = { shiftIdx: 999999 };

    const sealed = ColdTierArchiver.sealColdPartitionArchive({
      partitionName: 'AuditLog_y2026m06',
      rangeStartIso: '2026-06-01T00:00:00.000Z',
      rangeEndIso: '2026-07-01T00:00:00.000Z',
      records,
    });

    expect(sealed.isValid).toBe(false);
    expect(sealed.chainVerification.tamperedIndex).toBe(2);
  });

  it('3.4 should solve the Partition Detach Paradox: verify boundary continuity from cold manifest to hot partition', () => {
    // 1. Month M-1 (Cold partition)
    const coldRecords = generateTestChain(5, GENESIS_HASH);
    const coldArchive = ColdTierArchiver.sealColdPartitionArchive({
      partitionName: 'AuditLog_y2026m05',
      rangeStartIso: '2026-05-01T00:00:00.000Z',
      rangeEndIso: '2026-06-01T00:00:00.000Z',
      records: coldRecords,
    });

    // 2. Month M (Hot partition) starts chaining directly from cold partition's lastHash
    const hotRecords = generateTestChain(5, coldArchive.manifest.lastHash);

    // 3. Verify boundary continuity
    const boundaryCheck = ColdTierArchiver.verifyChainWithColdManifest(hotRecords, coldArchive.manifest);
    expect(boundaryCheck.isValid).toBe(true);
    expect(boundaryCheck.coldAnchorValid).toBe(true);
    expect(boundaryCheck.boundaryHash).toBe(coldArchive.manifest.lastHash);
    expect(boundaryCheck.totalRecords).toBe(5);
  });

  it('3.5 should instantly catch boundary tampering if a record is inserted or deleted at partition detach boundary', () => {
    const coldRecords = generateTestChain(5, GENESIS_HASH);
    const coldArchive = ColdTierArchiver.sealColdPartitionArchive({
      partitionName: 'AuditLog_y2026m05',
      rangeStartIso: '2026-05-01T00:00:00.000Z',
      rangeEndIso: '2026-06-01T00:00:00.000Z',
      records: coldRecords,
    });

    // Fake hot records starting from wrong previousHash (e.g. attacker deleted boundary record or fabricated genesis)
    const fakeHotRecords = generateTestChain(5, GENESIS_HASH);

    const boundaryCheck = ColdTierArchiver.verifyChainWithColdManifest(fakeHotRecords, coldArchive.manifest);
    expect(boundaryCheck.isValid).toBe(false);
    expect(boundaryCheck.coldAnchorValid).toBe(false);
    expect(boundaryCheck.reason?.includes('Partition boundary tamper detected')).toBeTruthy();
  });

  it('3.6 should catch internal hot partition tampering even when boundary hash matches', () => {
    const coldRecords = generateTestChain(5, GENESIS_HASH);
    const coldArchive = ColdTierArchiver.sealColdPartitionArchive({
      partitionName: 'AuditLog_y2026m05',
      rangeStartIso: '2026-05-01T00:00:00.000Z',
      rangeEndIso: '2026-06-01T00:00:00.000Z',
      records: coldRecords,
    });

    const hotRecords = generateTestChain(5, coldArchive.manifest.lastHash);
    // Tamper with 3rd hot record
    hotRecords[2].payload = { hacked: true };

    const boundaryCheck = ColdTierArchiver.verifyChainWithColdManifest(hotRecords, coldArchive.manifest);
    expect(boundaryCheck.isValid).toBe(false);
    expect(boundaryCheck.coldAnchorValid).toBe(true); // Boundary itself was correct!
    expect(boundaryCheck.tamperedIndex).toBe(2);
  });
});
