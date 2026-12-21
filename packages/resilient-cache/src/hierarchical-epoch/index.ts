/**
 * Pure hierarchical domain mutation epoch tracker and TTL jitter utility.
 *
 * Tracks O(1) epochs across `global -> tenant -> tenant:root -> tenant:root:sub`
 * so Tenant A mutating `orders:*` does not invalidate Tenant B's in-flight
 * `products:*` cache fill (nor does `tenant:a:*` touch Tenant B).
 *
 * Zero Redis dependencies and zero module-level mutable state.
 */

export interface HierarchicalEpochOptions {
  /** Namespace prefix identifying scoped tenant keys (default: `'tenant'`). */
  tenantNamespace?: string;
  /** Synthetic tenant bucket used when a key omits the tenant prefix (default: `'default'`). */
  defaultTenantPrefix?: string;
}

export interface DomainEpochParts {
  tenantKey: string;
  rootKey: string;
  subKey: string | null;
  hasExplicitTenant: boolean;
  isGlobalWildcard: boolean;
  isTenantWildcard: boolean;
  isRootWildcard: boolean;
}

export interface EpochSnapshot {
  global: number;
  tenant: number;
  root: number;
  sub: number;
  tenantKey: string;
  rootKey: string;
  subKey: string | null;
}

export interface HierarchicalEpochStats {
  totalMutations: number;
  globalEpoch: number;
  trackedTenants: number;
  trackedRoots: number;
  trackedSubs: number;
}

/**
 * Parses a cache key or invalidation pattern into tenant, root, and sub-domain segments.
 *
 * Examples (default options):
 * - `'*'` -> global wildcard
 * - `'tenant:a:*'` -> tenant wildcard for `'tenant:a'` (isolated from `'tenant:b'`)
 * - `'tenant:a:orders:*'` -> root wildcard for `'tenant:a:orders'`
 * - `'tenant:a:orders:42'` -> sub bucket `'tenant:a:orders:42'`
 * - `'products:sku-1'` -> tenant `'default'`, root `'default:products'`, sub `'default:products:sku-1'`
 */
export function parseDomainEpochKey(
  scopedKeyOrPattern: string,
  options: HierarchicalEpochOptions = {},
): DomainEpochParts {
  const tenantNs = options.tenantNamespace ?? 'tenant';
  const defaultTenant = options.defaultTenantPrefix ?? 'default';
  const prefix = `${tenantNs}:`;

  let tenantKey = defaultTenant;
  let hasExplicitTenant = false;
  let rest = scopedKeyOrPattern.trim();

  if (rest.startsWith(prefix)) {
    const firstColon = rest.indexOf(':');
    const secondColon = rest.indexOf(':', firstColon + 1);
    if (secondColon !== -1) {
      const candidateTenant = rest.slice(firstColon + 1, secondColon).replace(/\*.*$/, '');
      if (candidateTenant) {
        tenantKey = `${tenantNs}:${candidateTenant}`;
        hasExplicitTenant = true;
        rest = rest.slice(secondColon + 1);
      } else {
        rest = '*';
      }
    } else {
      const candidateTenant = rest.slice(firstColon + 1).replace(/\*.*$/, '');
      if (candidateTenant) {
        tenantKey = `${tenantNs}:${candidateTenant}`;
        hasExplicitTenant = true;
        rest = '';
      } else {
        rest = '*';
      }
    }
  }

  if (!rest || rest === '*') {
    return {
      tenantKey,
      rootKey: '*',
      subKey: null,
      hasExplicitTenant,
      isGlobalWildcard: !hasExplicitTenant,
      isTenantWildcard: hasExplicitTenant,
      isRootWildcard: true,
    };
  }

  const colonIdx = rest.indexOf(':');
  if (colonIdx === -1) {
    const cleanRoot = rest.replace(/\*.*$/, '');
    if (!cleanRoot) {
      return {
        tenantKey,
        rootKey: '*',
        subKey: null,
        hasExplicitTenant,
        isGlobalWildcard: !hasExplicitTenant,
        isTenantWildcard: hasExplicitTenant,
        isRootWildcard: true,
      };
    }
    return {
      tenantKey,
      rootKey: `${tenantKey}:${cleanRoot}`,
      subKey: null,
      hasExplicitTenant,
      isGlobalWildcard: false,
      isTenantWildcard: false,
      isRootWildcard: true,
    };
  }

  const rootSegment = rest.slice(0, colonIdx).replace(/\*.*$/, '');
  if (!rootSegment) {
    return {
      tenantKey,
      rootKey: '*',
      subKey: null,
      hasExplicitTenant,
      isGlobalWildcard: !hasExplicitTenant,
      isTenantWildcard: hasExplicitTenant,
      isRootWildcard: true,
    };
  }

  const subFirst = rest.slice(colonIdx + 1).split(':')[0] ?? '';
  const isRootWildcard = subFirst === '' || subFirst.startsWith('*');
  const cleanSub = subFirst.replace(/\*.*$/, '');

  return {
    tenantKey,
    rootKey: `${tenantKey}:${rootSegment}`,
    subKey: !isRootWildcard && cleanSub ? `${tenantKey}:${rootSegment}:${cleanSub}` : null,
    hasExplicitTenant,
    isGlobalWildcard: false,
    isTenantWildcard: false,
    isRootWildcard,
  };
}

/**
 * Instance-scoped O(1) hierarchical mutation epoch tracker.
 *
 * Usage:
 * 1. Before starting an async cache fill, capture `const snap = tracker.getSnapshot(key)`.
 * 2. On any write/invalidation, call `tracker.bump(keyOrPattern)`.
 * 3. Before writing the fetched result back to cache, check `tracker.isCurrent(snap)`.
 *
 * Note: keep sub-domain segments bounded (e.g. category/bucket names rather than raw
 * unbounded entity IDs) or periodically call `reset()` in long-running processes.
 */
export class HierarchicalEpochTracker {
  private readonly options: HierarchicalEpochOptions;
  private totalMutations = 0;
  private globalEpoch = 0;
  private readonly tenantEpochs = new Map<string, number>();
  private readonly rootEpochs = new Map<string, number>();
  private readonly subEpochs = new Map<string, number>();

  constructor(options: HierarchicalEpochOptions = {}) {
    this.options = options;
  }

  /**
   * Captures the current epoch tuple for `scopedKey` in O(1) time.
   */
  public getSnapshot(scopedKey: string): EpochSnapshot {
    const parts = parseDomainEpochKey(scopedKey, this.options);
    return {
      global: this.globalEpoch,
      tenant: this.tenantEpochs.get(parts.tenantKey) ?? 0,
      root: this.rootEpochs.get(parts.rootKey) ?? 0,
      sub: parts.subKey ? (this.subEpochs.get(parts.subKey) ?? 0) : 0,
      tenantKey: parts.tenantKey,
      rootKey: parts.rootKey,
      subKey: parts.subKey,
    };
  }

  /**
   * Checks whether a previously captured snapshot is still valid (no overlapping mutation occurred).
   */
  public isCurrent(snapshot: EpochSnapshot): boolean {
    if (this.globalEpoch !== snapshot.global) return false;
    if ((this.tenantEpochs.get(snapshot.tenantKey) ?? 0) !== snapshot.tenant) return false;
    if ((this.rootEpochs.get(snapshot.rootKey) ?? 0) !== snapshot.root) return false;
    if (snapshot.subKey && (this.subEpochs.get(snapshot.subKey) ?? 0) !== snapshot.sub) {
      return false;
    }
    return true;
  }

  /**
   * Advances the most specific epoch matching `scopedKeyOrPattern`.
   * - `'*'` bumps global epoch.
   * - `'tenant:a:*'` bumps tenant epoch for `'tenant:a'` only (isolated from `'tenant:b'`).
   * - `'tenant:a:orders:*'` bumps root epoch `'tenant:a:orders'`.
   * - `'tenant:a:orders:list'` bumps sub epoch `'tenant:a:orders:list'`.
   */
  public bump(scopedKeyOrPattern: string): number {
    this.totalMutations++;
    const parts = parseDomainEpochKey(scopedKeyOrPattern, this.options);

    if (parts.isGlobalWildcard) {
      return ++this.globalEpoch;
    }
    if (parts.isTenantWildcard) {
      const next = (this.tenantEpochs.get(parts.tenantKey) ?? 0) + 1;
      this.tenantEpochs.set(parts.tenantKey, next);
      return next;
    }
    if (parts.isRootWildcard || !parts.subKey) {
      const next = (this.rootEpochs.get(parts.rootKey) ?? 0) + 1;
      this.rootEpochs.set(parts.rootKey, next);
      return next;
    }

    const next = (this.subEpochs.get(parts.subKey) ?? 0) + 1;
    this.subEpochs.set(parts.subKey, next);
    return next;
  }

  /**
   * Convenience wrapper that captures a snapshot, runs `fetcher`, and indicates whether
   * the fetched value is still fresh enough to write back to cache.
   */
  public async runGuarded<T>(
    scopedKey: string,
    fetcher: (snapshot: EpochSnapshot) => Promise<T>,
  ): Promise<{ value: T; isCurrent: boolean; snapshot: EpochSnapshot }> {
    const snapshot = this.getSnapshot(scopedKey);
    const value = await fetcher(snapshot);
    return {
      value,
      isCurrent: this.isCurrent(snapshot),
      snapshot,
    };
  }

  /** Total mutation calls recorded by this tracker instance. */
  public getTotalMutations(): number {
    return this.totalMutations;
  }

  /** Returns cardinality telemetry for the tracker maps. */
  public getStats(): HierarchicalEpochStats {
    return {
      totalMutations: this.totalMutations,
      globalEpoch: this.globalEpoch,
      trackedTenants: this.tenantEpochs.size,
      trackedRoots: this.rootEpochs.size,
      trackedSubs: this.subEpochs.size,
    };
  }

  /** Clears all counters and tracked domain maps. */
  public reset(): void {
    this.totalMutations = 0;
    this.globalEpoch = 0;
    this.tenantEpochs.clear();
    this.rootEpochs.clear();
    this.subEpochs.clear();
  }
}

/**
 * Applies symmetric `±ratio` jitter to a TTL in seconds to prevent cache stampedes.
 * Clamps `ratio` to `[0, 1]` and guarantees at least `1` second for positive integer TTLs.
 */
export function applyTtlJitter(
  ttlSeconds: number,
  ratio = 0.15,
  random: () => number = Math.random,
): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    return ttlSeconds;
  }
  const clampedRatio = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  if (clampedRatio === 0) {
    return ttlSeconds;
  }
  const offset = (random() * 2 - 1) * clampedRatio;
  const jittered = ttlSeconds * (1 + offset);
  return ttlSeconds >= 1 ? Math.max(1, Math.round(jittered)) : jittered;
}
