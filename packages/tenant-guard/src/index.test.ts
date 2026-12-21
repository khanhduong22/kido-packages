import { describe, it, expect } from 'bun:test';
import {
  runWithTenantContext,
  getTenantContext,
  requireTenantContext,
  runWithUserContext,
  getUserContext,
  requireUserContext,
  runWithTenantAndUserContext,
  buildTenantWhereClause,
  buildTenantOrmFilter,
  assertTenantIsolation,
  evaluatePolicy,
  canAccess,
  assertAccess,
  guardPermission,
  protectFunction,
  TenantContextMissingError,
  CrossTenantAccessViolationError,
  PermissionDeniedError,
  SecurityViolationError,
  TenantContext,
  UserContext,
  injectPrismaTenantArgs,
  createPrismaTenantExtensionConfig,
  prefixTenantCacheKey,
  buildTenantCachePattern,
} from './index';

describe('@kido/tenant-guard Test Suite', () => {
  // Mock Tenant Contexts
  const HOLDING_TENANT: TenantContext = {
    tenantId: 'holding-corp-001',
    tenantName: 'Golden Gate Holding Corp',
    hierarchyLevel: 'HOLDING',
    plan: 'ENTERPRISE',
    isFranchise: false,
  };

  const REGION_TENANT: TenantContext = {
    tenantId: 'holding-corp-001',
    tenantName: 'South Region Operations',
    hierarchyLevel: 'REGION',
    regionId: 'region-south',
    accessibleBranchIds: ['branch-hcm-01', 'branch-hcm-02', 'branch-hcm-03'],
    plan: 'ENTERPRISE',
    isFranchise: false,
  };

  const BRANCH_TENANT: TenantContext = {
    tenantId: 'holding-corp-001',
    tenantName: 'District 1 Flagship Store',
    hierarchyLevel: 'BRANCH',
    regionId: 'region-south',
    branchId: 'branch-hcm-01',
    plan: 'ENTERPRISE',
    isFranchise: false,
  };

  const FRANCHISE_TENANT_A: TenantContext = {
    tenantId: 'holding-corp-001',
    tenantName: 'Franchise Partner An Phu',
    hierarchyLevel: 'FRANCHISEE',
    franchiseeId: 'franchise-an-phu',
    branchId: 'branch-fc-anphu',
    plan: 'PROFESSIONAL',
    isFranchise: true,
  };

  const OTHER_TENANT: TenantContext = {
    tenantId: 'rival-enterprise-999',
    tenantName: 'Rival FastFood Group',
    hierarchyLevel: 'HOLDING',
    plan: 'ENTERPRISE',
    isFranchise: false,
  };

  // Mock User Contexts
  const HOLDING_ADMIN_USER: UserContext = {
    userId: 'user-holding-admin',
    role: 'HOLDING_ADMIN',
    tenantId: 'holding-corp-001',
    email: 'admin@goldengate.vn',
    isFranchise: false,
  };

  const CFO_USER: UserContext = {
    userId: 'user-cfo-01',
    role: 'CFO',
    tenantId: 'holding-corp-001',
    email: 'cfo@goldengate.vn',
    maxApprovalAmount: 500_000_000, // 500M VND
    isFranchise: false,
  };

  const REGION_MANAGER_USER: UserContext = {
    userId: 'user-rm-south',
    role: 'REGION_MANAGER',
    tenantId: 'holding-corp-001',
    regionId: 'region-south',
    accessibleBranchIds: ['branch-hcm-01', 'branch-hcm-02', 'branch-hcm-03'],
    isFranchise: false,
  };

  const STORE_MANAGER_USER: UserContext = {
    userId: 'user-sm-d1',
    role: 'STORE_MANAGER',
    tenantId: 'holding-corp-001',
    branchId: 'branch-hcm-01',
    maxApprovalAmount: 1_000_000, // 1M VND
    shiftHours: { start: '07:30', end: '22:30' },
    isFranchise: false,
  };

  const CASHIER_USER: UserContext = {
    userId: 'user-cashier-01',
    role: 'CASHIER',
    tenantId: 'holding-corp-001',
    branchId: 'branch-hcm-01',
    shiftHours: { start: '08:00', end: '16:00' },
    isFranchise: false,
  };

  const WAREHOUSE_USER: UserContext = {
    userId: 'user-wh-01',
    role: 'WAREHOUSE_STAFF',
    tenantId: 'holding-corp-001',
    branchId: 'branch-hcm-01',
    isFranchise: false,
  };

  const FRANCHISE_OWNER_USER: UserContext = {
    userId: 'user-fc-owner',
    role: 'FRANCHISEE_OWNER',
    tenantId: 'holding-corp-001',
    franchiseeId: 'franchise-an-phu',
    branchId: 'branch-fc-anphu',
    isFranchise: true,
  };

  // ==========================================================================
  // 1. AsyncLocalStorage Tenant Context Propagation
  // ==========================================================================
  describe('AsyncLocalStorage Tenant & User Context', () => {
    it('should propagate TenantContext automatically across async call stack', async () => {
      expect(getTenantContext()).toBeUndefined();

      await runWithTenantContext(BRANCH_TENANT, async () => {
        expect(getTenantContext()).toEqual(BRANCH_TENANT);
        expect(requireTenantContext().branchId).toBe('branch-hcm-01');

        // Nested async promise
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(getTenantContext()?.tenantId).toBe('holding-corp-001');

        // Deep nested function call
        const fetchBranchInfo = async () => {
          const ctx = requireTenantContext();
          return `${ctx.tenantName} - ${ctx.branchId}`;
        };
        const result = await fetchBranchInfo();
        expect(result).toBe('District 1 Flagship Store - branch-hcm-01');
      });

      // Context must be restored after execution
      expect(getTenantContext()).toBeUndefined();
    });

    it('should throw TenantContextMissingError when context is required but absent', () => {
      let caught: unknown;
      try {
        requireTenantContext();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TenantContextMissingError);
      expect((caught as TenantContextMissingError).code).toBe('TENANT_CONTEXT_MISSING');
    });

    it('should propagate both TenantContext and UserContext seamlessly', async () => {
      await runWithTenantAndUserContext(HOLDING_TENANT, CFO_USER, async () => {
        const tenant = requireTenantContext();
        const user = requireUserContext();

        expect(tenant.tenantId).toBe('holding-corp-001');
        expect(tenant.hierarchyLevel).toBe('HOLDING');
        expect(user.role).toBe('CFO');
        expect(user.email).toBe('cfo@goldengate.vn');
      });

      expect(getTenantContext()).toBeUndefined();
      expect(getUserContext()).toBeUndefined();
    });
  });

  // ==========================================================================
  // 2. RLS SQL Where Clause Generation
  // ==========================================================================
  describe('RLS SQL Query Filter Generation', () => {
    it('should generate holding-wide query filter for Holding Admin', () => {
      const result = buildTenantWhereClause(HOLDING_TENANT);
      expect(result.sql).toBe('tenant_id = ?');
      expect(result.params).toEqual(['holding-corp-001']);
      expect(result.clause).toBe('WHERE tenant_id = ?');
    });

    it('should generate branch IN (?, ?) filter for Region Manager', () => {
      const result = buildTenantWhereClause(REGION_TENANT, { tableAlias: 'orders' });
      expect(result.sql).toBe(
        'orders.tenant_id = ? AND orders.branch_id IN (?, ?, ?)'
      );
      expect(result.params).toEqual([
        'holding-corp-001',
        'branch-hcm-01',
        'branch-hcm-02',
        'branch-hcm-03',
      ]);
    });

    it('should generate branch_id = ? filter for Store Manager or Cashier', () => {
      const result = buildTenantWhereClause(BRANCH_TENANT, {
        tableName: 'pos_orders',
      });
      expect(result.sql).toBe(
        'pos_orders.tenant_id = ? AND pos_orders.branch_id = ?'
      );
      expect(result.params).toEqual([
        'holding-corp-001',
        'branch-hcm-01',
      ]);
    });

    it('should generate strict franchisee_id and branch filter for Franchisee', () => {
      const result = buildTenantWhereClause(FRANCHISE_TENANT_A);
      expect(result.sql).toBe(
        'tenant_id = ? AND franchisee_id = ? AND branch_id = ?'
      );
      expect(result.params).toEqual([
        'holding-corp-001',
        'franchise-an-phu',
        'branch-fc-anphu',
      ]);
    });

    it('should support PostgreSQL numbered placeholders ($1, $2, ...)', () => {
      const result = buildTenantWhereClause(FRANCHISE_TENANT_A, {
        tableAlias: 'inv',
        paramPlaceholder: (idx) => `$${idx}`,
      });
      expect(result.sql).toBe(
        'inv.tenant_id = $1 AND inv.franchisee_id = $2 AND inv.branch_id = $3'
      );
      expect(result.params).toEqual([
        'holding-corp-001',
        'franchise-an-phu',
        'branch-fc-anphu',
      ]);
    });

    it('should prevent SQL injection on table and column identifiers', () => {
      let caught1: unknown;
      try {
        buildTenantWhereClause(BRANCH_TENANT, {
          tableName: 'orders; DROP TABLE users;--',
        });
      } catch (err) {
        caught1 = err;
      }
      expect(caught1).toBeInstanceOf(SecurityViolationError);
      expect((caught1 as SecurityViolationError).code).toBe('SECURITY_VIOLATION');

      let caught2: unknown;
      try {
        buildTenantWhereClause(BRANCH_TENANT, {
          tenantColumn: 'tenant_id OR 1=1',
        });
      } catch (err) {
        caught2 = err;
      }
      expect(caught2).toBeInstanceOf(SecurityViolationError);
    });

    it('should generate ORM compatible filter objects', () => {
      const ormFilterHolding = buildTenantOrmFilter(HOLDING_TENANT);
      expect(ormFilterHolding).toEqual({
        tenantId: 'holding-corp-001',
      });

      const ormFilterRegion = buildTenantOrmFilter(REGION_TENANT);
      expect(ormFilterRegion).toEqual({
        tenantId: 'holding-corp-001',
        branchId: {
          in: ['branch-hcm-01', 'branch-hcm-02', 'branch-hcm-03'],
        },
      });

      const ormFilterFranchise = buildTenantOrmFilter(FRANCHISE_TENANT_A);
      expect(ormFilterFranchise).toEqual({
        tenantId: 'holding-corp-001',
        franchiseeId: 'franchise-an-phu',
        branchId: 'branch-fc-anphu',
      });
    });
  });

  // ==========================================================================
  // 3. Cross-Tenant and Cross-Franchise Isolation Guard
  // ==========================================================================
  describe('Cross-Tenant Data Leakage Prevention', () => {
    it('should throw CrossTenantAccessViolationError when accessing another tenant resource', () => {
      let caught: unknown;
      try {
        assertTenantIsolation(BRANCH_TENANT, {
          tenantId: OTHER_TENANT.tenantId,
          branchId: 'branch-other',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CrossTenantAccessViolationError);
      expect((caught as CrossTenantAccessViolationError).code).toBe('CROSS_TENANT_ACCESS_VIOLATION');
      expect((caught as CrossTenantAccessViolationError).currentTenantId).toBe('holding-corp-001');
      expect((caught as CrossTenantAccessViolationError).targetTenantId).toBe('rival-enterprise-999');
    });

    it('should throw CrossTenantAccessViolationError when accessing another branch outside caller scope', () => {
      expect(() =>
        assertTenantIsolation(STORE_MANAGER_USER, {
          tenantId: 'holding-corp-001',
          branchId: 'branch-hcm-02', // Store manager of branch-hcm-01 accessing branch-hcm-02
        })
      ).toThrow(CrossTenantAccessViolationError);
    });

    it('should throw CrossTenantAccessViolationError when franchisee accesses another franchisee', () => {
      expect(() =>
        assertTenantIsolation(FRANCHISE_OWNER_USER, {
          tenantId: 'holding-corp-001',
          franchiseeId: 'franchise-other-partner',
          branchId: 'branch-fc-other',
        })
      ).toThrow(CrossTenantAccessViolationError);
    });

    it('should permit Holding Admin to access any branch within same tenant', () => {
      expect(() => {
        assertTenantIsolation(HOLDING_ADMIN_USER, {
          tenantId: 'holding-corp-001',
          branchId: 'branch-hcm-02',
        });
      }).not.toThrow();
    });
  });

  // ==========================================================================
  // 4. RBAC Role Hierarchy & Permissions
  // ==========================================================================
  describe('RBAC Role Hierarchy Verification', () => {
    it('HOLDING_ADMIN should have wildcard access to all operations', () => {
      expect(canAccess(HOLDING_ADMIN_USER, 'tenant:admin')).toBe(true);
      expect(canAccess(HOLDING_ADMIN_USER, 'financial:approve')).toBe(true);
      expect(canAccess(HOLDING_ADMIN_USER, 'inventory:adjust')).toBe(true);
    });

    it('CFO should have financial and reporting permissions, but not tenant admin', () => {
      expect(canAccess(CFO_USER, 'financial:approve')).toBe(true);
      expect(canAccess(CFO_USER, 'financial:export')).toBe(true);
      expect(canAccess(CFO_USER, 'report:holding')).toBe(true);
      expect(canAccess(CFO_USER, 'tenant:write')).toBe(false);
    });

    it('STORE_MANAGER should have store and order operations, but cannot export holding reports', () => {
      expect(canAccess(STORE_MANAGER_USER, 'order:create')).toBe(true);
      expect(canAccess(STORE_MANAGER_USER, 'order:discount')).toBe(true);
      expect(canAccess(STORE_MANAGER_USER, 'inventory:adjust')).toBe(true);
      expect(canAccess(STORE_MANAGER_USER, 'report:holding')).toBe(false);
      expect(canAccess(STORE_MANAGER_USER, 'financial:approve')).toBe(false);
    });

    it('CASHIER should have POS order read/create, but cannot discount or adjust inventory', () => {
      expect(canAccess(CASHIER_USER, 'order:create')).toBe(true);
      expect(canAccess(CASHIER_USER, 'order:read')).toBe(true);
      expect(canAccess(CASHIER_USER, 'order:discount')).toBe(false);
      expect(canAccess(CASHIER_USER, 'inventory:adjust')).toBe(false);
    });

    it('WAREHOUSE_STAFF should have inventory permissions only', () => {
      expect(canAccess(WAREHOUSE_USER, 'inventory:adjust')).toBe(true);
      expect(canAccess(WAREHOUSE_USER, 'inventory:transfer')).toBe(true);
      expect(canAccess(WAREHOUSE_USER, 'order:create')).toBe(false);
    });
  });

  // ==========================================================================
  // 5. ABAC Dynamic Context Constraints
  // ==========================================================================
  describe('ABAC Dynamic Context Constraints', () => {
    it('ABAC Budget Constraint: Store Manager can approve <= 1M VND, denied for > 1M VND', () => {
      // 500k VND discount -> Allowed for Store Manager
      const allowResult = evaluatePolicy(STORE_MANAGER_USER, 'order:discount', {
        tenantId: 'holding-corp-001',
        branchId: 'branch-hcm-01',
        amount: 500_000,
      });
      expect(allowResult.allowed).toBe(true);

      // 1.5M VND discount -> Denied for Store Manager (threshold is 1M VND)
      const denyResult = evaluatePolicy(STORE_MANAGER_USER, 'order:discount', {
        tenantId: 'holding-corp-001',
        branchId: 'branch-hcm-01',
        amount: 1_500_000,
      });
      expect(denyResult.allowed).toBe(false);
      expect(
        denyResult.violations.some((v) => v.includes('Approval limit exceeded'))
      ).toBe(true);

      // 1.5M VND discount -> Allowed for CFO (threshold is 500M VND)
      const cfoResult = evaluatePolicy(CFO_USER, 'order:discount', {
        tenantId: 'holding-corp-001',
        branchId: 'branch-hcm-01',
        amount: 1_500_000,
      });
      expect(cfoResult.allowed).toBe(true);
    });

    it('ABAC Time Window Constraint: Cashier denied outside shift hours, allowed within shift', () => {
      // Cashier shift: 08:00 - 16:00
      // 10:30 AM -> Allowed
      const allowedResult = evaluatePolicy(CASHIER_USER, 'order:create', {
        tenantId: 'holding-corp-001',
        branchId: 'branch-hcm-01',
        timestamp: '10:30',
      });
      expect(allowedResult.allowed).toBe(true);

      // 21:00 (outside shift) -> Denied
      const deniedResult = evaluatePolicy(CASHIER_USER, 'order:create', {
        tenantId: 'holding-corp-001',
        branchId: 'branch-hcm-01',
        timestamp: '21:00',
      });
      expect(denyResultAllowed(deniedResult)).toBe(false);
      expect(
        deniedResult.violations.some((v) => v.includes('Time window violation'))
      ).toBe(true);
    });

    function denyResultAllowed(res: any) {
      return res.allowed;
    }

    it('ABAC Branch Lock Constraint: User cannot access resource belonging to another branch', () => {
      const result = evaluatePolicy(STORE_MANAGER_USER, 'order:read', {
        tenantId: 'holding-corp-001',
        branchId: 'branch-hcm-02', // Different store
      });
      expect(result.allowed).toBe(false);
      expect(
        result.violations.some((v) => v.includes('Branch lock violation'))
      ).toBe(true);
    });

    it('ABAC Franchisee Confidentiality: Franchisee cannot access holding consolidated reports', () => {
      const result = evaluatePolicy(FRANCHISE_OWNER_USER, 'order:read', {
        tenantId: 'holding-corp-001',
        branchId: 'branch-fc-anphu',
        franchiseeId: 'franchise-an-phu',
        resourceType: 'HOLDING_CONFIDENTIAL',
      });
      expect(result.allowed).toBe(false);
      expect(
        result.violations.some((v) =>
          v.includes('Franchisee prohibited from accessing holding confidential')
        )
      ).toBe(true);
    });
  });

  // ==========================================================================
  // 6. Permission Guard Middleware and Function Wrapper
  // ==========================================================================
  describe('Permission Guard Middleware & Protect Wrapper', () => {
    it('assertAccess should throw PermissionDeniedError on unauthorized actions', () => {
      let caught: unknown;
      try {
        assertAccess(CASHIER_USER, 'financial:approve');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PermissionDeniedError);
      expect((caught as PermissionDeniedError).code).toBe('PERMISSION_DENIED');
      expect((caught as PermissionDeniedError).permission).toBe('financial:approve');
    });

    it('guardPermission middleware should invoke next(err) or return 403 on denial', async () => {
      const middleware = guardPermission('financial:approve', {
        getUser: () => STORE_MANAGER_USER,
      });

      const mockReq = {};
      await new Promise<void>((resolve, reject) => {
        const mockRes = {
          status(code: number) {
            expect(code).toBe(403);
            return {
              json(data: any) {
                expect(data.error).toBe('Forbidden');
                resolve();
              },
            };
          },
        };

        middleware(mockReq, mockRes, () => {
          reject(new Error('Should not call next() for forbidden action'));
        });
      });
    });

    it('guardPermission middleware should invoke next() when authorized', async () => {
      const middleware = guardPermission('order:create', {
        getUser: () => CASHIER_USER,
        extractResource: () => ({
          tenantId: 'holding-corp-001',
          branchId: 'branch-hcm-01',
          timestamp: '10:00',
        }),
      });

      const mockReq = {};
      const mockRes = {};

      await new Promise<void>((resolve) => {
        middleware(mockReq, mockRes, (err?: any) => {
          expect(err).toBeUndefined();
          resolve();
        });
      });
    });

    it('protectFunction wrapper should execute wrapped function when authorized', async () => {
      const refundOrder = protectFunction(
        'order:cancel',
        async (orderId: string, amount: number) => {
          return { refunded: true, orderId, amount };
        },
        {
          getUser: () => STORE_MANAGER_USER,
          extractResource: (_orderId, amount) => ({
            tenantId: 'holding-corp-001',
            branchId: 'branch-hcm-01',
            amount,
          }),
        }
      );

      // Budget <= 1M VND -> Success
      const success = await refundOrder('ORD-123', 500_000);
      expect(success.refunded).toBe(true);
      expect(success.amount).toBe(500_000);

      // Budget > 1M VND -> Throws PermissionDeniedError
      await expect(refundOrder('ORD-456', 2_000_000)).rejects.toBeInstanceOf(PermissionDeniedError);
    });
  });

  // ==========================================================================
  // 7. Prisma ORM Query Interceptor & Valkey/Redis Cache Key Isolation
  // ==========================================================================
  describe('Prisma ORM Query Interceptor & Cache Key Isolation', () => {
    it('should preserve args reference on default tenant when enforceIsolation is false', () => {
      const originalArgs = { where: { isActive: true } };
      const out = injectPrismaTenantArgs('User', 'findMany', originalArgs, {
        tenantId: 'acme-retail',
        defaultTenantId: 'acme-retail',
        enforceIsolation: false,
      });
      expect(out).toBe(originalArgs);
      expect(out).toEqual({ where: { isActive: true } });
    });

    it('should inject where.tenantId on read/update/delete operations for non-default tenant or when enforceIsolation is true', () => {
      const findArgs = injectPrismaTenantArgs(
        'WorkShift',
        'findMany',
        { where: { status: 'OPEN' } },
        { tenantId: 'demo-coffee', defaultTenantId: 'acme-retail' }
      );
      expect(findArgs).toEqual({
        where: { status: 'OPEN', tenantId: 'demo-coffee' },
      });

      const forcedDefaultArgs = injectPrismaTenantArgs(
        'WorkShift',
        'deleteMany',
        { where: { status: 'CANCELLED' } },
        { tenantId: 'acme-retail', defaultTenantId: 'acme-retail', enforceIsolation: true }
      );
      expect(forcedDefaultArgs).toEqual({
        where: { status: 'CANCELLED', tenantId: 'acme-retail' },
      });
    });

    it('should inject data.tenantId for create and createMany operations', () => {
      const createArgs = injectPrismaTenantArgs(
        'User',
        'create',
        { data: { name: 'Alice' } },
        { tenantId: 'store-b', defaultTenantId: 'acme-retail' }
      );
      expect(createArgs).toEqual({
        data: { name: 'Alice', tenantId: 'store-b' },
      });

      const createManyArgs = injectPrismaTenantArgs(
        'User',
        'createMany',
        {
          data: [
            { name: 'Alice' },
            { name: 'Bob', tenantId: 'custom-override' },
          ],
        },
        { tenantId: 'store-b', defaultTenantId: 'acme-retail' }
      );
      expect(createManyArgs).toEqual({
        data: [
          { name: 'Alice', tenantId: 'store-b' },
          { name: 'Bob', tenantId: 'custom-override' },
        ],
      });
    });

    it('should respect scopedModels whitelist and ignore unscoped models', () => {
      const scopedModels = new Set(['User', 'WorkShift']);
      const unscopedArgs = { where: { key: 'theme' } };
      const resUnscoped = injectPrismaTenantArgs(
        'SystemSetting',
        'findFirst',
        unscopedArgs,
        {
          tenantId: 'store-b',
          defaultTenantId: 'acme-retail',
          scopedModels,
        }
      );
      expect(resUnscoped).toBe(unscopedArgs);

      const resScoped = injectPrismaTenantArgs(
        'User',
        'count',
        {},
        {
          tenantId: 'store-b',
          defaultTenantId: 'acme-retail',
          scopedModels,
        }
      );
      expect(resScoped).toEqual({
        where: { tenantId: 'store-b' },
      });
    });

    it('createPrismaTenantExtensionConfig should intercept $allOperations and pass scoped args to query()', async () => {
      const ext = createPrismaTenantExtensionConfig({
        defaultTenantId: 'acme-retail',
        scopedModels: ['User'],
      });

      await runWithTenantContext(BRANCH_TENANT, async () => {
        let capturedArgs: any = null;
        const result = await ext.query.$allModels.$allOperations({
          model: 'User',
          operation: 'findMany',
          args: { where: { role: 'CASHIER' } },
          query: async (nextArgs) => {
            capturedArgs = nextArgs;
            return [{ id: 'u1' }];
          },
        });

        expect(result).toEqual([{ id: 'u1' }]);
        expect(capturedArgs).toEqual({
          where: { role: 'CASHIER', tenantId: 'holding-corp-001' },
        });
      });
    });

    it('prefixTenantCacheKey and buildTenantCachePattern should namespace non-default tenants and avoid double-prefixing', () => {
      // Default tenant -> unprefixed
      expect(
        prefixTenantCacheKey('shifts:2026-10', {
          tenantId: 'acme-retail',
          defaultTenantId: 'acme-retail',
        })
      ).toBe('shifts:2026-10');

      // Non-default tenant -> prefixed
      const prefixed = prefixTenantCacheKey('shifts:2026-10', {
        tenantId: 'demo-coffee',
        defaultTenantId: 'acme-retail',
      });
      expect(prefixed).toBe('tenant:demo-coffee:shifts:2026-10');

      // Already prefixed -> no double prefix
      expect(
        prefixTenantCacheKey(prefixed, {
          tenantId: 'demo-coffee',
          defaultTenantId: 'acme-retail',
        })
      ).toBe('tenant:demo-coffee:shifts:2026-10');

      // Pattern builder
      expect(
        buildTenantCachePattern('payroll:*', {
          tenantId: 'demo-coffee',
          defaultTenantId: 'acme-retail',
        })
      ).toBe('tenant:demo-coffee:payroll:*');
      expect(
        buildTenantCachePattern('', {
          tenantId: 'demo-coffee',
          defaultTenantId: 'acme-retail',
        })
      ).toBe('tenant:demo-coffee:*');
    });
  });
});
