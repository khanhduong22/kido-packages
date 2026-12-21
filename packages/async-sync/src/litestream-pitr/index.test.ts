import { test, describe, beforeEach, afterEach, expect } from 'bun:test';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { LitestreamPitrEngine } from './litestream-engine';
import { runLitestreamPitrDemo } from './index';

describe('Litestream PITR (Point-In-Time-Recovery) Engine Test Suite', () => {
  const testDir = path.join(process.cwd(), '.tmp_litestream_test');
  const dbPath = path.join(testDir, 'test_app.db');
  const replicaDir = path.join(testDir, 'test_replica');
  const restoredDbPath = path.join(testDir, 'test_restored.db');

  beforeEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  test('1. Should initialize SQLite with WAL mode and verify journal_mode', () => {
    const engine = new LitestreamPitrEngine({ dbPath, replicaDir });
    const db = engine.initDatabase();

    const journalModeRow = db.prepare('PRAGMA journal_mode;').all() as Array<{ journal_mode?: string; [k: string]: unknown }>;
    const mode = String(Object.values(journalModeRow[0])[0]).toLowerCase();
    expect(mode, 'SQLite must be running in WAL (Write-Ahead-Logging) mode').toBe('wal');

    engine.close();
  });

  test('2. Should record WAL frames with SHA-256 checksums and sequence indexing', () => {
    const engine = new LitestreamPitrEngine({ dbPath, replicaDir, generationId: 'test_gen_01' });
    const db = engine.initDatabase();

    db.exec('CREATE TABLE products (id TEXT PRIMARY KEY, price INT);');
    const frame1 = engine.executeMutation(
      'INSERT INTO products (id, price) VALUES (?, ?);',
      ['PROD-01', 50000],
      'Insert product 1'
    );

    const frame2 = engine.executeMutation(
      'INSERT INTO products (id, price) VALUES (?, ?);',
      ['PROD-02', 120000],
      'Insert product 2'
    );

    expect(frame1.index).toBe(0);
    expect(frame2.index).toBe(1);
    expect(typeof frame1.checksum).toBe('string');
    expect(frame1.checksum.length, 'SHA-256 checksum must be 64 characters hex').toBe(64);

    const frames = engine.listWalFrames();
    expect(frames.length).toBe(2);
    expect(frames[0].sql).toBe('INSERT INTO products (id, price) VALUES (?, ?);');

    engine.close();
  });

  test('3. Should create online snapshot using VACUUM INTO and verify metadata', () => {
    const engine = new LitestreamPitrEngine({ dbPath, replicaDir, generationId: 'test_gen_02' });
    const db = engine.initDatabase();

    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, val TEXT);');
    db.exec("INSERT INTO settings VALUES ('store_name', 'KT Store 2026');");

    const snapshot = engine.createSnapshot('base_v1');
    expect(fs.existsSync(snapshot.snapshotPath), 'Snapshot file must exist on disk').toBeTruthy();
    expect(snapshot.tag).toBe('base_v1');

    const snapshots = engine.listSnapshots();
    expect(snapshots.length).toBe(1);
    expect(snapshots[0].tag).toBe('base_v1');

    engine.close();
  });

  test('4. End-to-End PITR: Rollback accidental DROP / DELETE to exact T1 timestamp', async () => {
    const result = await runLitestreamPitrDemo(path.join(testDir, 'demo_e2e'));

    expect(result.verified, 'PITR verification must be 100% successful').toBe(true);
    expect(result.t1OrdersCount, 'Must have 3 orders at T1').toBe(3);
    expect(result.postDisasterOrdersCount, 'Paid orders must be wiped out after disaster at T2').toBe(0);
    expect(result.restoredOrdersCount, 'Restored database must have all 3 orders recovered').toBe(3);
    expect(result.report.success).toBe(true);
    expect(result.report.integrityCheck).toBe('ok');
    expect(result.report.skippedFramesCount, 'Must skip the 2 disaster mutations from T2').toBe(2);
  });

  test('5. Granular PITR: Restore to intermediate point-in-time between mutations', () => {
    const granularDir = path.join(testDir, 'granular');
    const gDbPath = path.join(granularDir, 'store.db');
    const gReplicaDir = path.join(granularDir, 'replica');
    const gRestoredPath = path.join(granularDir, 'restored.db');

    const engine = new LitestreamPitrEngine({ dbPath: gDbPath, replicaDir: gReplicaDir });
    const db = engine.initDatabase();
    db.exec('CREATE TABLE inventory (sku TEXT PRIMARY KEY, qty INT);');

    // Base snapshot at T0
    const t0 = new Date('2026-09-30T10:00:00.000Z');
    engine.createSnapshot('t0_snapshot', t0);

    // Mutation 1 at 10:05:00
    const t1 = new Date('2026-09-30T10:05:00.000Z');
    engine.executeMutation('INSERT INTO inventory VALUES (?, ?);', ['SKU-A', 10], 'Item A', t1);

    // Mutation 2 at 10:10:00
    const t2 = new Date('2026-09-30T10:10:00.000Z');
    engine.executeMutation('INSERT INTO inventory VALUES (?, ?);', ['SKU-B', 20], 'Item B', t2);

    // Mutation 3 at 10:15:00 (accidental inventory wipeout)
    const t3 = new Date('2026-09-30T10:15:00.000Z');
    engine.executeMutation('DELETE FROM inventory;', [], 'Accidental wipeout', t3);

    engine.close();

    // Time-travel restore to 10:07:00 (Between Mutation 1 and Mutation 2: SKU-A exists, SKU-B does not yet exist)
    const targetBetweenT1AndT2 = new Date('2026-09-30T10:07:00.000Z');
    const { report: rep1, db: rDb1 } = engine.restoreToTimestamp(targetBetweenT1AndT2, gRestoredPath);

    expect(rep1.replayedFramesCount, 'Only Mutation 1 should be replayed').toBe(1);
    expect(rep1.skippedFramesCount, 'Mutation 2 and Mutation 3 should be skipped').toBe(2);

    const items1 = rDb1.prepare('SELECT sku FROM inventory;').all() as Array<{ sku: string }>;
    expect(items1.length).toBe(1);
    expect(items1[0].sku).toBe('SKU-A');
    rDb1.close();

    // Time-travel restore to 10:12:00 (Between Mutation 2 and Mutation 3: both SKU-A and SKU-B exist)
    const gRestoredPath2 = path.join(granularDir, 'restored2.db');
    const targetBetweenT2AndT3 = new Date('2026-09-30T10:12:00.000Z');
    const { report: rep2, db: rDb2 } = engine.restoreToTimestamp(targetBetweenT2AndT3, gRestoredPath2);

    expect(rep2.replayedFramesCount, 'Both Mutation 1 and Mutation 2 should be replayed').toBe(2);
    expect(rep2.skippedFramesCount, 'Only disaster Mutation 3 should be skipped').toBe(1);

    const items2 = rDb2.prepare('SELECT sku FROM inventory ORDER BY sku ASC;').all() as Array<{ sku: string }>;
    expect(items2.length).toBe(2);
    expect(items2[0].sku).toBe('SKU-A');
    expect(items2[1].sku).toBe('SKU-B');
    rDb2.close();
  });

  test('6. Should generate valid Cloudflare R2 litestream.yml configuration', () => {
    const yamlConfig = LitestreamPitrEngine.generateCloudflareR2Config({
      accountId: 'cf_account_12345',
      bucketName: 'kt-db-backups',
      dbPath: '/var/lib/app/production.db',
      replicaSubPath: 'app-db',
      retentionHours: 720,
    });

    expect(yamlConfig.includes('https://cf_account_12345.r2.cloudflarestorage.com')).toBeTruthy();
    expect(yamlConfig.includes('bucket: kt-db-backups')).toBeTruthy();
    expect(yamlConfig.includes('path: /var/lib/app/production.db')).toBeTruthy();
    expect(yamlConfig.includes('retention: 720h')).toBeTruthy();
  });
});
