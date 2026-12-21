import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'cdn-edge-cache': 'src/cdn-edge-cache/index.ts',
    'distributed-lock': 'src/distributed-lock/index.ts',
    'hierarchical-epoch': 'src/hierarchical-epoch/index.ts',
    'rate-limiter/trusted-ip': 'src/rate-limiter/trusted-ip.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
});
