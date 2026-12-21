import { describe, it, beforeAll, afterAll, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { executeAddCommand, addSlice } from '../src/commands/add';
import { loadRegistry, findSlice } from '../src/registry';
import { findMonorepoRoot } from '../src/utils/fs';

describe('@kido/cli: Surgical Slice & Blueprint Extraction (add)', () => {
  let tempDir: string;
  let root: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kido-bag-test-'));
    const detectedRoot = findMonorepoRoot();
    expect(detectedRoot, 'Monorepo root should be found').toBeTruthy();
    root = detectedRoot;
  });

  afterAll(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('performs dry-run extraction without writing files', async () => {
    const registry = await loadRegistry();
    const { slice } = findSlice('slotted-counter', registry);
    expect(slice).toBeTruthy();

    const outDir = path.join(tempDir, 'dry-run-test');
    const result = await addSlice(slice, root, {
      outDir,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.files.length > 0).toBeTruthy();
    expect(fs.existsSync(outDir), 'Dry-run must not create destination directory').toBe(false);
  });

  it('surgically copies single-file slice and companion types', async () => {
    const registry = await loadRegistry();
    const { slice } = findSlice('tenant-context', registry);
    expect(slice).toBeTruthy();

    const outDir = path.join(tempDir, 'slices/tenant');
    const result = await addSlice(slice, root, {
      outDir,
      dryRun: false,
    });

    expect(fs.existsSync(result.targetPath), 'Target file must exist').toBeTruthy();
    const content = fs.readFileSync(result.targetPath, 'utf-8');
    expect(content.includes('runWithTenantContext'), 'Content should contain runWithTenantContext').toBeTruthy();

    // Check if companion types.ts was copied because tenant-context.ts imports ./types
    const companionPath = path.join(outDir, 'types.ts');
    expect(fs.existsSync(companionPath), 'Companion types.ts should be automatically copied').toBeTruthy();
  });

  it('surgically copies directory slice recursively', async () => {
    const registry = await loadRegistry();
    const { slice } = findSlice('rpm-rate-guard', registry);
    expect(slice).toBeTruthy();
    expect(slice.type).toBe('directory');

    const outDir = path.join(tempDir, 'slices/rpm');
    const result = await addSlice(slice, root, {
      outDir,
      dryRun: false,
    });

    expect(fs.existsSync(result.targetPath), 'Target directory must exist').toBeTruthy();
    expect(fs.statSync(result.targetPath).isDirectory(), 'Must be a directory').toBeTruthy();
    const files = fs.readdirSync(result.targetPath);
    expect(files.length > 0, 'Directory should contain files').toBeTruthy();
    expect(files.some((f) => f.endsWith('.ts')), 'Should contain .ts files').toBeTruthy();
  });

  it('enforces overwrite protection unless --force is specified', async () => {
    const registry = await loadRegistry();
    const { slice } = findSlice('slotted-counter', registry);
    expect(slice).toBeTruthy();

    const outDir = path.join(tempDir, 'overwrite-test');
    // First copy
    await addSlice(slice, root, { outDir, dryRun: false });

    // Modify existing file to simulate user edits
    const destFile = path.join(outDir, 'slotted-counter.ts');
    fs.writeFileSync(destFile, '// user customized code', 'utf-8');

    // Second copy without force -> should throw because file was modified
    await expect(async () => {
        await addSlice(slice, root, { outDir, force: false, dryRun: false });
      }).rejects.toThrow(/already exists/);

    // Third copy with force -> should succeed and overwrite
    const res = await addSlice(slice, root, { outDir, force: true, dryRun: false });
    expect(res.files.length > 0).toBeTruthy();
    expect(fs.readFileSync(destFile, 'utf-8')).not.toBe('// user customized code');
  });

  it('extracts Master Architecture Blueprint 01 with composed slices', async () => {
    const outDir = path.join(tempDir, 'blueprints');
    const results = await executeAddCommand('01', {
      outDir,
      dryRun: false,
      rootPath: root,
    });

    expect(results.length, 'Blueprint 01 should compose exactly 4 slices').toBe(4);
    const bpDir = path.join(outDir, '01-youtube-scale-video-view-counter');
    expect(fs.existsSync(bpDir), 'Blueprint subfolder should be created').toBeTruthy();

    const sliceNames = results.map((r) => r.sliceName);
    expect(sliceNames.includes('youtube-view-engine')).toBeTruthy();
    expect(sliceNames.includes('valkey-write-behind')).toBeTruthy();
    expect(sliceNames.includes('slotted-counter')).toBeTruthy();
    expect(sliceNames.includes('hll-analytics')).toBeTruthy();
  });
});
