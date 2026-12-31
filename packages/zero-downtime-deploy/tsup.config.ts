import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    cli: 'src/cli.ts',
    'leader-guard': 'src/leader-guard/index.ts',
    'internal-transport': 'src/internal-transport/index.ts',
    'health-probe': 'src/health-probe/index.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  shims: true,
});
