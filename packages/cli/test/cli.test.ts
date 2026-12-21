import { describe, it, expect } from 'bun:test';
import { runCli } from '../src/cli';

describe('@kido/cli: CLI Entrypoint (runCli)', () => {
  it('displays help text when invoked with --help', async () => {
    let output = '';
    const originalLog = console.log;
    console.log = (msg: string) => {
      output += `${msg}\n`;
    };

    try {
      await runCli(['--help']);
      expect(output.includes('kido-bag')).toBeTruthy();
      expect(output.includes('USAGE:')).toBeTruthy();
      expect(output.includes('COMMANDS:')).toBeTruthy();
      expect(output.includes('list')).toBeTruthy();
      expect(output.includes('add')).toBeTruthy();
      expect(output.includes('info')).toBeTruthy();
    } finally {
      console.log = originalLog;
    }
  });

  it('displays version when invoked with --version', async () => {
    let output = '';
    const originalLog = console.log;
    console.log = (msg: string) => {
      output += `${msg}\n`;
    };

    try {
      await runCli(['--version']);
      expect(output.includes('kido-bag v1.0.0')).toBeTruthy();
    } finally {
      console.log = originalLog;
    }
  });

  it('outputs valid JSON when running list --json', async () => {
    let output = '';
    const originalLog = console.log;
    console.log = (msg: string) => {
      output += msg;
    };

    try {
      await runCli(['list', '--json']);
      const parsed = JSON.parse(output);
      expect(Array.isArray(parsed.pillars)).toBeTruthy();
      expect(Array.isArray(parsed.blueprints)).toBeTruthy();
      expect(parsed.pillars.length).toBe(6);
      expect(parsed.blueprints.length).toBe(12);
    } finally {
      console.log = originalLog;
    }
  });

  it('executes info command for a slice', async () => {
    let output = '';
    const originalLog = console.log;
    console.log = (msg: string) => {
      output += `${msg}\n`;
    };

    try {
      await runCli(['info', 'slotted-counter']);
      const plain = output.replace(/\x1b\[[0-9;]*m/g, '');
      expect(plain.includes('ISOLATED SLICE: slotted-counter')).toBeTruthy();
      expect(plain.includes('@kido/hot-counter')).toBeTruthy();
      expect(plain.includes('SlottedCounter')).toBeTruthy();
    } finally {
      console.log = originalLog;
    }
  });

  it('executes add command in dry-run mode', async () => {
    let output = '';
    const originalLog = console.log;
    console.log = (msg: string) => {
      output += `${msg}\n`;
    };

    try {
      await runCli(['add', 'slotted-counter', '--dry-run']);
      const plain = output.replace(/\x1b\[[0-9;]*m/g, '');
      expect(plain.includes('[DRY RUN] Would install: slotted-counter')).toBeTruthy();
      expect(plain.includes('slotted-counter.ts')).toBeTruthy();
    } finally {
      console.log = originalLog;
    }
  });
});
