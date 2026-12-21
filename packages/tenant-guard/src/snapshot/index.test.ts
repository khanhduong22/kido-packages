import { describe, it, expect } from 'bun:test';
import {
  computeSnapshotChecksum,
  verifySnapshotIntegrity,
  SurgicalSnapshotEngine,
  InMemorySnapshotAdapter,
  PrismaSnapshotAdapter,
  SnapshotTamperError,
  CrossTenantImportForbiddenError,
  InvalidSnapshotPayloadError,
} from '../index';

describe('@kido/tenant-snapshot Test Suite', () => {
  function createSeededAdapter(): InMemorySnapshotAdapter {
    return new InMemorySnapshotAdapter({
      tenants: {
        'acme-retail': {
          id: 'acme-retail',
          slug: 'acme-retail',
          name: 'AcmeRetail Flagship Store',
          isActive: true,
        },
        rival: {
          id: 'rival',
          slug: 'rival',
          name: 'Rival Store',
          isActive: true,
        },
      },
      collections: {
        users: [
          { id: 'u1', name: 'Alice', role: 'MANAGER', tenantId: 'acme-retail' },
          { id: 'u2', name: 'Bob', role: 'STAFF', tenantId: 'acme-retail' },
          { id: 'u99', name: 'Mallory', role: 'MANAGER', tenantId: 'rival' },
        ],
        workShifts: [
          { id: 101, name: 'Morning Shift', tenantId: 'acme-retail' },
          { id: 102, name: 'Evening Shift', tenantId: 'acme-retail' },
          { id: 999, name: 'Rival Shift', tenantId: 'rival' },
        ],
        shiftDuties: [
          { id: 'sd1', shiftId: 101, title: 'Open Register', tenantId: 'acme-retail' },
          { id: 'sd2', shiftId: 102, title: 'Lock Doors', tenantId: 'acme-retail' },
        ],
        documents: [
          { id: 'doc1', title: 'SOP Handbook', tenantId: 'acme-retail' },
        ],
        announcements: [
          { id: 'ann1', title: 'Holiday Notice', tenantId: 'acme-retail' },
        ],
        taskDefinitions: [
          { id: 'td1', name: 'Daily Cleaning', tenantId: 'acme-retail' },
        ],
        taskItems: [
          { id: 'ti1', taskDefinitionId: 'td1', label: 'Sweep floor', tenantId: 'acme-retail' },
        ],
        holidays: [
          { id: 'hol1', name: 'Tet Holiday', date: '2026-02-17', tenantId: 'acme-retail' },
        ],
        allowedIps: [
          { id: 1, ip: '203.0.113.10', label: 'Store WiFi', tenantId: 'acme-retail' },
        ],
      },
    });
  }

  // ==========================================================================
  // 1. Canonical SHA-256 Checksum & Tamper Seal
  // ==========================================================================
  describe('Canonical SHA-256 Checksum & Integrity Verification', () => {
    it('should produce identical SHA-256 checksums regardless of object key insertion order', () => {
      const objA = {
        tenant: { id: 'acme-retail', name: 'AcmeRetail', isActive: true },
        users: [{ id: 'u1', name: 'Alice', tenantId: 'acme-retail' }],
      };
      const objB = {
        users: [{ tenantId: 'acme-retail', name: 'Alice', id: 'u1' }],
        tenant: { isActive: true, name: 'AcmeRetail', id: 'acme-retail' },
      };

      const hashA = computeSnapshotChecksum(objA);
      const hashB = computeSnapshotChecksum(objB);
      expect(hashA).toBe(hashB);
      expect(hashA.length).toBe(64);
    });

    it('should detect payload tampering when a single field in data is altered', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);

      const snapshot = await engine.exportTenantSnapshot('acme-retail', 'all');
      const validCheck = verifySnapshotIntegrity(snapshot);
      expect(validCheck.valid).toBe(true);
      expect(validCheck.expected).toBe(snapshot.checksum);

      // Tamper with exported data
      const tampered = structuredClone(snapshot);
      tampered.data.users[0].role = 'SUPER_HACKER';

      const invalidCheck = verifySnapshotIntegrity(tampered);
      expect(invalidCheck.valid).toBe(false);
      expect(invalidCheck.expected).not.toBe(invalidCheck.actual);

      let caught: unknown;
      try {
        await engine.importTenantSnapshot('acme-retail', tampered);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SnapshotTamperError);
      expect((caught as SnapshotTamperError).code).toBe('SNAPSHOT_CHECKSUM_MISMATCH');
    });
  });

  // ==========================================================================
  // 2. Scoped Export & Multi-Tenant Isolation
  // ==========================================================================
  describe('Surgical Scoped Snapshot Export', () => {
    it('should export only target tenant records and exclude other tenants', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);

      const snapshot = await engine.exportTenantSnapshot('acme-retail', 'all');
      expect(snapshot.version).toBe('1.0');
      expect(snapshot.tenantId).toBe('acme-retail');
      expect(snapshot.scope).toBe('all');
      expect(snapshot.counts.users).toBe(2);
      expect(snapshot.counts.workShifts).toBe(2);
      expect(snapshot.counts.shiftDuties).toBe(2);
      expect(snapshot.counts.documents).toBe(1);
      expect(snapshot.counts.taskDefinitions).toBe(1);
      expect(snapshot.counts.taskItems).toBe(1);

      // Ensure rival tenant records are never exported
      expect(snapshot.data.users.every((u: any) => u.tenantId === 'acme-retail')).toBe(true);
      expect(snapshot.data.workShifts.every((s: any) => s.tenantId === 'acme-retail')).toBe(true);
    });

    it('should export only schedule collections when scope is "schedule"', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);

      const scheduleSnapshot = await engine.exportTenantSnapshot(
        'acme-retail',
        'schedule'
      );
      expect(scheduleSnapshot.scope).toBe('schedule');
      expect(scheduleSnapshot.counts.users).toBe(2);
      expect(scheduleSnapshot.counts.workShifts).toBe(2);
      expect(scheduleSnapshot.counts.shiftDuties).toBe(2);
      expect(scheduleSnapshot.data.documents).toBeUndefined();
      expect(scheduleSnapshot.data.taskDefinitions).toBeUndefined();
    });
  });

  // ==========================================================================
  // 3. Reverse-FK Dependency Order & Scoped Surgical Restore
  // ==========================================================================
  describe('Reverse-FK Dependency Order & Scoped Restore', () => {
    it('should delete child tables before parent tables (Reverse-FK order) and insert parents before children', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);

      const snapshot = await engine.exportTenantSnapshot('acme-retail', 'all');
      adapter.clearOperationLog();

      const result = await engine.importTenantSnapshot('acme-retail', snapshot);
      expect(result.restoredTenantId).toBe('acme-retail');
      expect(result.dryRun).toBe(false);

      // Verify Reverse-FK deletion order: shiftDuties (45) before workShifts (40); taskItems (35) before taskDefinitions (30)
      const shiftDutiesDeleteIdx = result.deletionOrder.indexOf('shiftDuties');
      const workShiftsDeleteIdx = result.deletionOrder.indexOf('workShifts');
      expect(shiftDutiesDeleteIdx < workShiftsDeleteIdx).toBe(true);

      const taskItemsDeleteIdx = result.deletionOrder.indexOf('taskItems');
      const taskDefsDeleteIdx = result.deletionOrder.indexOf('taskDefinitions');
      expect(taskItemsDeleteIdx < taskDefsDeleteIdx).toBe(true);

      // Verify Forward-FK insertion order: workShifts (40) before shiftDuties (45); taskDefinitions (30) before taskItems (35)
      const workShiftsInsertIdx = result.insertionOrder.indexOf('workShifts');
      const shiftDutiesInsertIdx = result.insertionOrder.indexOf('shiftDuties');
      expect(workShiftsInsertIdx < shiftDutiesInsertIdx).toBe(true);

      // Verify Rival tenant records in the same database were completely untouched
      const rivalShifts = await adapter.findCollectionRecords('workShifts', 'rival');
      expect(rivalShifts.length).toBe(1);
      expect(rivalShifts[0].name).toBe('Rival Shift');
    });

    it('should restore only scoped tables during a surgical "schedule" restore without wiping documents or tasks', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);

      const scheduleSnap = await engine.exportTenantSnapshot('acme-retail', 'schedule');

      // Mutate live schedule and documents
      await adapter.deleteCollectionRecords('workShifts', 'acme-retail');
      await adapter.insertCollectionRecords('documents', 'acme-retail', [
        { id: 'doc2', title: 'New Live Document', tenantId: 'acme-retail' },
      ]);

      // Restore only schedule scope
      const restoreRes = await engine.importTenantSnapshot('acme-retail', scheduleSnap);
      expect(restoreRes.restoredCounts.workShifts).toBe(2);
      expect(restoreRes.restoredCounts.shiftDuties).toBe(2);
      expect(restoreRes.restoredCounts.documents).toBeUndefined();

      // Live documents must remain intact (2 documents total)
      const docsAfter = await adapter.findCollectionRecords('documents', 'acme-retail');
      expect(docsAfter.length).toBe(2);
    });
  });

  // ==========================================================================
  // 4. Cross-Tenant Clone Guard & Sandbox Cloning
  // ==========================================================================
  describe('Cross-Tenant Sandbox Clone & Guardrails', () => {
    it('should block cross-tenant import when allowCrossTenantImport is not enabled', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);
      const snapshot = await engine.exportTenantSnapshot('acme-retail', 'all');

      let caught: unknown;
      try {
        await engine.importTenantSnapshot('demo-sandbox', snapshot);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CrossTenantImportForbiddenError);
      expect((caught as CrossTenantImportForbiddenError).code).toBe('CROSS_TENANT_IMPORT_FORBIDDEN');
    });

    it('should clone snapshot into target tenant with rewritten tenantId and prefixed string IDs when allowCrossTenantImport is true', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);
      const snapshot = await engine.exportTenantSnapshot('acme-retail', 'all');

      let invalidatedPattern: string | null = null;
      const cloneResult = await engine.importTenantSnapshot(
        'demo-coffee',
        snapshot,
        {
          allowCrossTenantImport: true,
          invalidateCache: async (pattern) => {
            invalidatedPattern = pattern;
          },
        }
      );

      expect(cloneResult.restoredTenantId).toBe('demo-coffee');
      expect(cloneResult.sourceTenantId).toBe('acme-retail');
      expect(cloneResult.restoredCounts.users).toBe(2);
      expect(cloneResult.restoredCounts.workShifts).toBe(2);
      expect(invalidatedPattern as string | null).toBe('tenant:demo-coffee:*');

      const clonedUsers = await adapter.findCollectionRecords('users', 'demo-coffee');
      expect(clonedUsers.length).toBe(2);
      expect(clonedUsers.every((u) => u.tenantId === 'demo-coffee')).toBe(true);
      expect(clonedUsers.every((u) => u.id.startsWith('demo-coffee_'))).toBe(true);

      // Source tenant must remain untouched
      const sourceUsers = await adapter.findCollectionRecords('users', 'acme-retail');
      expect(sourceUsers.length).toBe(2);
    });

    it('should support dryRun mode without modifying storage or firing cache invalidation', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);
      const snapshot = await engine.exportTenantSnapshot('acme-retail', 'schedule');

      let cacheCalled = false;
      const dryRunRes = await engine.importTenantSnapshot(
        'demo-sandbox',
        snapshot,
        {
          dryRun: true,
          allowCrossTenantImport: true,
          invalidateCache: () => {
            cacheCalled = true;
          },
        }
      );

      expect(dryRunRes.dryRun).toBe(true);
      expect(dryRunRes.restoredCounts.workShifts).toBe(2);
      expect(cacheCalled).toBe(false);

      const sandboxShifts = await adapter.findCollectionRecords(
        'workShifts',
        'demo-sandbox'
      );
      expect(sandboxShifts.length).toBe(0);
    });

    it('should reject invalid payload structures with InvalidSnapshotPayloadError', async () => {
      const adapter = createSeededAdapter();
      const engine = new SurgicalSnapshotEngine(adapter);

      await expect(
        engine.importTenantSnapshot('acme-retail', { version: '0.9' } as any)
      ).rejects.toBeInstanceOf(InvalidSnapshotPayloadError);
    });
  });

  // ==========================================================================
  // 5. PrismaSnapshotAdapter Integration
  // ==========================================================================
  describe('PrismaSnapshotAdapter Integration', () => {
    it('should execute export and transactional import via Prisma client delegates', async () => {
      const callOrder: string[] = [];
      const store: Record<string, any[]> = {
        user: [{ id: 'u1', name: 'Alice', tenantId: 'acme-retail' }],
        workShift: [{ id: 10, name: 'Shift A', tenantId: 'acme-retail' }],
        shiftDuty: [{ id: 'd1', shiftId: 10, tenantId: 'acme-retail' }],
      };

      const makeModel = (key: string) => ({
        findMany: async ({ where }: any = {}) => {
          const rows = store[key] ?? [];
          return where?.tenantId
            ? rows.filter((r) => r.tenantId === where.tenantId)
            : rows;
        },
        deleteMany: async ({ where }: any = {}) => {
          callOrder.push(`delete:${key}`);
          const before = (store[key] ?? []).length;
          store[key] = (store[key] ?? []).filter(
            (r) => r.tenantId !== where?.tenantId
          );
          return { count: before - store[key].length };
        },
        createMany: async ({ data }: any) => {
          callOrder.push(`insert:${key}`);
          store[key] = [...(store[key] ?? []), ...data];
          return { count: data.length };
        },
      });

      const mockPrisma: Record<string, any> = {
        tenant: {
          findUnique: async ({ where }: any) => ({
            id: where.id,
            slug: where.id,
            name: 'AcmeRetail',
            isActive: true,
          }),
          upsert: async () => {
            callOrder.push('upsert:tenant');
            return {};
          },
        },
        user: makeModel('user'),
        workShift: makeModel('workShift'),
        shiftDuty: makeModel('shiftDuty'),
        $transaction: async (fn: any) => {
          callOrder.push('tx:begin');
          const res = await fn(mockPrisma);
          callOrder.push('tx:commit');
          return res;
        },
      };

      const prismaAdapter = new PrismaSnapshotAdapter(mockPrisma);
      const engine = new SurgicalSnapshotEngine(prismaAdapter);

      const snap = await engine.exportTenantSnapshot('acme-retail', 'schedule');
      expect(snap.counts.users).toBe(1);
      expect(snap.counts.workShifts).toBe(1);
      expect(snap.counts.shiftDuties).toBe(1);

      const importRes = await engine.importTenantSnapshot('demo', snap, {
        allowCrossTenantImport: true,
        scopes: ['schedule'],
      });

      expect(importRes.restoredCounts.workShifts).toBe(1);
      expect(importRes.restoredCounts.shiftDuties).toBe(1);
      expect(callOrder).toEqual([
        'tx:begin',
        'delete:shiftDuty',
        'delete:workShift',
        'upsert:tenant',
        'insert:workShift',
        'insert:shiftDuty',
        'tx:commit',
      ]);
    });
  });
});
