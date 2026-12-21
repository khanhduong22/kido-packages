import { describe, expect, it } from 'bun:test';
import {
  HierarchicalEpochTracker,
  applyTtlJitter,
  parseDomainEpochKey,
} from './index';

describe('hierarchical-epoch', () => {
  it('parses global, tenant, root, and sub domain keys cleanly', () => {
    expect(parseDomainEpochKey('*')).toMatchObject({
      tenantKey: 'default',
      rootKey: '*',
      subKey: null,
      isGlobalWildcard: true,
      isTenantWildcard: false,
      isRootWildcard: true,
    });

    expect(parseDomainEpochKey('tenant:acme:*')).toMatchObject({
      tenantKey: 'tenant:acme',
      rootKey: '*',
      subKey: null,
      isGlobalWildcard: false,
      isTenantWildcard: true,
      isRootWildcard: true,
    });

    expect(parseDomainEpochKey('tenant:acme:orders:*')).toMatchObject({
      tenantKey: 'tenant:acme',
      rootKey: 'tenant:acme:orders',
      subKey: null,
      isGlobalWildcard: false,
      isTenantWildcard: false,
      isRootWildcard: true,
    });

    expect(parseDomainEpochKey('tenant:acme:orders:list:page1')).toMatchObject({
      tenantKey: 'tenant:acme',
      rootKey: 'tenant:acme:orders',
      subKey: 'tenant:acme:orders:list',
      hasExplicitTenant: true,
      isGlobalWildcard: false,
      isTenantWildcard: false,
      isRootWildcard: false,
    });

    expect(
      parseDomainEpochKey('org:beta:catalog:featured', {
        tenantNamespace: 'org',
        defaultTenantPrefix: 'public',
      }),
    ).toMatchObject({
      tenantKey: 'org:beta',
      rootKey: 'org:beta:catalog',
      subKey: 'org:beta:catalog:featured',
    });
  });

  it('isolates tenant, root, and sub-domain mutations in O(1)', () => {
    const tracker = new HierarchicalEpochTracker();
    const otherTracker = new HierarchicalEpochTracker();

    const snapAProducts = tracker.getSnapshot('tenant:a:products:featured');
    const snapAOrders1 = tracker.getSnapshot('tenant:a:orders:summary');
    const snapAOrders2 = tracker.getSnapshot('tenant:a:orders:history');
    const snapBProducts = tracker.getSnapshot('tenant:b:products:featured');

    // Tenant A mutating orders:summary invalidates only orders:summary
    tracker.bump('tenant:a:orders:summary');
    expect(tracker.isCurrent(snapAOrders1)).toBe(false);
    expect(tracker.isCurrent(snapAOrders2)).toBe(true);
    expect(tracker.isCurrent(snapAProducts)).toBe(true);
    expect(tracker.isCurrent(snapBProducts)).toBe(true);

    // Tenant A mutating orders:* invalidates all Tenant A orders, NOT products or Tenant B
    tracker.bump('tenant:a:orders:*');
    expect(tracker.isCurrent(snapAOrders2)).toBe(false);
    expect(tracker.isCurrent(snapAProducts)).toBe(true);
    expect(tracker.isCurrent(snapBProducts)).toBe(true);

    // Tenant A wildcard invalidates Tenant A products, still NOT Tenant B!
    tracker.bump('tenant:a:*');
    expect(tracker.isCurrent(snapAProducts)).toBe(false);
    expect(tracker.isCurrent(snapBProducts)).toBe(true);

    // Global wildcard invalidates Tenant B
    tracker.bump('*');
    expect(tracker.isCurrent(snapBProducts)).toBe(false);

    // Separate tracker instances do not share mutable state
    expect(otherTracker.getTotalMutations()).toBe(0);
    expect(tracker.getStats()).toEqual({
      totalMutations: 4,
      globalEpoch: 1,
      trackedTenants: 1,
      trackedRoots: 1,
      trackedSubs: 1,
    });

    tracker.reset();
    expect(tracker.getStats()).toEqual({
      totalMutations: 0,
      globalEpoch: 0,
      trackedTenants: 0,
      trackedRoots: 0,
      trackedSubs: 0,
    });
  });

  it('guards in-flight fetches with runGuarded', async () => {
    const tracker = new HierarchicalEpochTracker();

    const fresh = await tracker.runGuarded('tenant:x:catalog:list', async () => {
      tracker.bump('tenant:y:orders:*');
      return ['item-1'];
    });
    expect(fresh.value).toEqual(['item-1']);
    expect(fresh.isCurrent).toBe(true);

    const stale = await tracker.runGuarded('tenant:x:catalog:list', async () => {
      tracker.bump('tenant:x:catalog:*');
      return ['stale-item'];
    });
    expect(stale.isCurrent).toBe(false);
  });

  it('applies exact symmetric TTL jitter without overshoot', () => {
    expect(applyTtlJitter(100, 0.15, () => 0)).toBe(85);
    expect(applyTtlJitter(100, 0.15, () => 0.5)).toBe(100);
    expect(applyTtlJitter(100, 0.15, () => 1)).toBe(115);

    // Small positive TTL never exceeds ±15%
    expect(applyTtlJitter(10, 0.15, () => 0)).toBe(9);
    expect(applyTtlJitter(10, 0.15, () => 1)).toBe(12); // rounded 11.5 -> 12
    expect(applyTtlJitter(100, 0, () => 0)).toBe(100);
    expect(applyTtlJitter(0, 0.15, () => 1)).toBe(0);
    expect(applyTtlJitter(-5, 0.15, () => 1)).toBe(-5);
    // Clamps ratio to [0, 1] and keeps integer TTL >= 1
    expect(applyTtlJitter(10, 5, () => 0)).toBe(1);
    expect(applyTtlJitter(10, -2, () => 1)).toBe(10);
  });
});
