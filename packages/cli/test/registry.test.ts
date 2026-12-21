import { describe, it, expect } from 'bun:test';
import {
  loadRegistry,
  findSlice,
  findBlueprint,
  filterRegistry,
  getAllSlices,
  parseRegistryMarkdown,
} from '../src/registry';

describe('@kido/cli: Registry Parser & Query Engine', () => {
  it('loads registry and verifies 6 pillars and 39 packages', async () => {
    const registry = await loadRegistry();
    expect(registry.pillars.length, 'Should have exactly 6 pillars').toBe(6);
    expect(registry.totalPackages, 'Should have exactly 39 packages').toBe(39);
    expect(registry.totalSlices >= 100, 'Should have >= 100 isolated slices').toBeTruthy();
  });

  it('verifies all 12 Master Architecture Blueprints', async () => {
    const registry = await loadRegistry();
    expect(registry.blueprints.length, 'Should have 12 blueprints').toBe(12);

    const bp01 = registry.blueprints.find((b) => b.id === '01');
    expect(bp01, 'Blueprint 01 must exist').toBeTruthy();
    expect(bp01.name.includes('YouTube-Scale Video View Counter')).toBeTruthy();
    expect(bp01.paradigm.includes('Adaptive Slotted Write')).toBeTruthy();
  });

  it('finds slice by exact name', async () => {
    const registry = await loadRegistry();
    const { slice } = findSlice('slotted-counter', registry);
    expect(slice, 'Should find slotted-counter').toBeTruthy();
    expect(slice.name).toBe('slotted-counter');
    expect(slice.packageName).toBe('@kido/hot-counter');
    expect(slice.exports.includes('SlottedCounter')).toBeTruthy();
  });

  it('finds directory slice by name', async () => {
    const registry = await loadRegistry();
    const { slice } = findSlice('rpm-rate-guard', registry);
    expect(slice, 'Should find rpm-rate-guard').toBeTruthy();
    expect(slice.type).toBe('directory');
    expect(slice.packageName).toBe('@kido/ai-stream');
  });

  it('finds slice by package-qualified path', async () => {
    const registry = await loadRegistry();
    const { slice } = findSlice('@kido/hot-counter/slotted-counter', registry);
    expect(slice, 'Should find @kido/hot-counter/slotted-counter').toBeTruthy();
    expect(slice.name).toBe('slotted-counter');
  });

  it('finds blueprint by ID and slug', async () => {
    const registry = await loadRegistry();

    const byId = findBlueprint('01', registry);
    expect(byId.blueprint, 'Should find blueprint 01').toBeTruthy();
    expect(byId.blueprint.id).toBe('01');

    const byNumber = findBlueprint('1', registry);
    expect(byNumber.blueprint, 'Should find blueprint 1').toBeTruthy();
    expect(byNumber.blueprint.id).toBe('01');

    const bySlug = findBlueprint('01-youtube-scale-video-view-counter', registry);
    expect(bySlug.blueprint, 'Should find blueprint by slug').toBeTruthy();
  });

  it('filters registry by pillar and search term', async () => {
    const registry = await loadRegistry();

    // Filter by Pillar 2 (High-Concurrency Infrastructure)
    const p2Result = filterRegistry(registry, { pillar: 2 });
    expect(p2Result.pillars.length).toBe(1);
    expect(p2Result.pillars[0].id).toBe(2);
    expect(p2Result.pillars[0].packages.length).toBe(11);

    // Search keyword
    const searchResult = filterRegistry(registry, { search: 'counter' });
    expect(searchResult.pillars.length > 0).toBeTruthy();
    expect(searchResult.blueprints.length > 0).toBeTruthy();
  });

  it('parses raw PACKAGES_REGISTRY.md markdown string directly', () => {
    const sampleMd = `
## 1. Security & Anti-Abuse (\`1 Combo Suites\`)

| # | Combo Package (\`@kido/*\`) | Path | Isolated Slices (\`src/<slice>\`) & Core Exports |
|---|---|---|---|
| 1 | \`@kido/tenant-guard\` | \`packages/tenant-guard\` | **Multi-Tenant Combo**:<br>• **\`src/tenant-context.ts\`**: \`TenantContextStore\` |
`;
    const parsed = parseRegistryMarkdown(sampleMd);
    expect(parsed.pillars.length).toBe(1);
    expect(parsed.pillars[0].packages.length).toBe(1);
    expect(parsed.pillars[0].packages[0].name).toBe('@kido/tenant-guard');
    expect(parsed.pillars[0].packages[0].slices.length).toBe(1);
    expect(parsed.pillars[0].packages[0].slices[0].name).toBe('tenant-context');
  });
});
