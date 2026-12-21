import { describe, it, expect } from 'bun:test';
import { analyzeImports } from '../src/utils/deps';

describe('@kido/cli: Dependency Analyzer', () => {
  it('correctly ignores Node.js stdlib and relative imports', () => {
    const code = `
      import * as fs from 'node:fs';
      import path from 'path';
      import { EventEmitter } from 'events';
      import { myHelper } from './helper';
      import { sibling } from '../sibling';
    `;

    const result = analyzeImports([code]);
    expect(result.externalDeps.length, 'Should have 0 external deps').toBe(0);
    expect(result.hasNodeDeps, 'Should detect Node.js stdlib imports').toBeTruthy();
    expect(result.installCommand.bun).toBe('');
    expect(result.installCommand.npm).toBe('');
    expect(result.installCommand.pnpm).toBe('');
  });

  it('detects external npm packages and formats install command', () => {
    const code = `
      import { z } from 'zod';
      import Redis from 'ioredis';
      import type { Context } from 'hono';
      const pino = require('pino');
    `;

    const result = analyzeImports([code]);
    expect(result.externalDeps).toStrictEqual(['hono', 'ioredis', 'pino', 'zod']);
    expect(result.installCommand.bun).toBe('bun add hono ioredis pino zod');
    expect(result.installCommand.npm).toBe('npm install hono ioredis pino zod');
    expect(result.installCommand.pnpm).toBe('pnpm add hono ioredis pino zod');
  });

  it('detects scoped packages correctly', () => {
    const code = `
      import { useQuery } from '@tanstack/react-query';
      import { clsx } from 'clsx';
    `;

    const result = analyzeImports([code]);
    expect(result.externalDeps).toStrictEqual(['@tanstack/react-query', 'clsx']);
  });

  it('identifies peer Kido packages separately', () => {
    const code = `
      import { createCache } from '@kido/resilient-cache';
      import { SlottedCounter } from '@kido/hot-counter';
    `;

    const result = analyzeImports([code]);
    expect(result.externalDeps.length).toBe(0);
    expect(result.peerKidoDeps).toStrictEqual(['@kido/hot-counter', '@kido/resilient-cache']);
  });
});
