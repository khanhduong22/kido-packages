import { describe, expect, it } from 'bun:test';
import {
  buildCaddyBlockInternalSnippet,
  buildInternalNetworkComposeSnippet,
  buildValkeyUnixSocketArgs,
  parseValkeyTransportUrl,
  toBullMqConnectionOptions,
} from '../src/internal-transport';

describe('@kido/zero-downtime-deploy/internal-transport', () => {
  describe('parseValkeyTransportUrl', () => {
    it('parses valkey+unix:// and redis+unix:// URLs with optional auth and db', () => {
      expect(parseValkeyTransportUrl('valkey+unix:///run/valkey/valkey.sock')).toEqual({
        mode: 'uds',
        bunUrl: 'valkey+unix:///run/valkey/valkey.sock',
        socketPath: '/run/valkey/valkey.sock',
      });

      expect(
        parseValkeyTransportUrl('redis+unix://:s%40cret@/run/redis/redis.sock?db=3')
      ).toEqual({
        mode: 'uds',
        bunUrl: 'redis+unix://:s%40cret@/run/redis/redis.sock?db=3',
        socketPath: '/run/redis/redis.sock',
        password: 's@cret',
        db: 3,
      });

      expect(parseValkeyTransportUrl('/var/run/valkey.sock')).toEqual({
        mode: 'uds',
        bunUrl: 'valkey+unix:///var/run/valkey.sock',
        socketPath: '/var/run/valkey.sock',
      });
    });

    it('parses valkey://, redis://, valkeys://, and rediss:// TCP URLs', () => {
      expect(parseValkeyTransportUrl('valkey://valkey:6380/2')).toEqual({
        mode: 'tcp',
        bunUrl: 'valkey://valkey:6380/2',
        host: 'valkey',
        port: 6380,
        db: 2,
      });

      expect(
        parseValkeyTransportUrl('redis://default:p%40ss@127.0.0.1/1')
      ).toEqual({
        mode: 'tcp',
        bunUrl: 'redis://default:p%40ss@127.0.0.1/1',
        host: '127.0.0.1',
        port: 6379,
        username: 'default',
        password: 'p@ss',
        db: 1,
      });

      expect(parseValkeyTransportUrl('rediss://cache.internal:6381?db=4')).toEqual({
        mode: 'tcp',
        bunUrl: 'rediss://cache.internal:6381?db=4',
        host: 'cache.internal',
        port: 6381,
        db: 4,
        tls: true,
      });

      expect(parseValkeyTransportUrl('valkeys://cache.internal')).toEqual({
        mode: 'tcp',
        bunUrl: 'valkeys://cache.internal',
        host: 'cache.internal',
        port: 6379,
        tls: true,
      });
    });

    it('rejects empty, unsupported, or malformed URLs', () => {
      expect(() => parseValkeyTransportUrl('   ')).toThrow();
      expect(() => parseValkeyTransportUrl('http://localhost:6379')).toThrow();
      expect(() => parseValkeyTransportUrl('valkey+unix://relative.sock')).toThrow();
      expect(() => parseValkeyTransportUrl('redis://localhost:99999')).toThrow();
      expect(() => parseValkeyTransportUrl('redis://localhost:6379/notanumber')).toThrow();
      expect(() => parseValkeyTransportUrl('/run/valkey bad.sock')).toThrow();
    });
  });

  describe('toBullMqConnectionOptions', () => {
    it('returns path-based UDS options with maxRetriesPerRequest: null', () => {
      expect(toBullMqConnectionOptions('valkey+unix:///run/valkey/valkey.sock')).toEqual({
        path: '/run/valkey/valkey.sock',
        maxRetriesPerRequest: null,
      });

      expect(
        toBullMqConnectionOptions('redis+unix://:secret@/run/valkey/valkey.sock?db=1')
      ).toEqual({
        path: '/run/valkey/valkey.sock',
        password: 'secret',
        db: 1,
        maxRetriesPerRequest: null,
      });
    });

    it('returns host/port TCP options with maxRetriesPerRequest: null', () => {
      expect(
        toBullMqConnectionOptions('valkey://:pass@valkey:6379/0')
      ).toEqual({
        host: 'valkey',
        port: 6379,
        password: 'pass',
        db: 0,
        maxRetriesPerRequest: null,
      });

      expect(toBullMqConnectionOptions('rediss://secure.local:6380')).toEqual({
        host: 'secure.local',
        port: 6380,
        tls: {},
        maxRetriesPerRequest: null,
      });
    });
  });

  describe('buildValkeyUnixSocketArgs', () => {
    it('emits zero-TCP-port unix socket flags with default permission 777', () => {
      expect(
        buildValkeyUnixSocketArgs({ socketPath: '/run/valkey/valkey.sock' })
      ).toEqual([
        '--port',
        '0',
        '--unixsocket',
        '/run/valkey/valkey.sock',
        '--unixsocketperm',
        '777',
      ]);
    });

    it('includes optional memory and AOF persistence flags', () => {
      expect(
        buildValkeyUnixSocketArgs({
          socketPath: '/run/valkey/valkey.sock',
          socketPerm: '770',
          maxmemory: '512mb',
          maxmemoryPolicy: 'noeviction',
          appendonly: true,
          appendfsync: 'everysec',
        })
      ).toEqual([
        '--port',
        '0',
        '--unixsocket',
        '/run/valkey/valkey.sock',
        '--unixsocketperm',
        '770',
        '--maxmemory',
        '512mb',
        '--maxmemory-policy',
        'noeviction',
        '--appendonly',
        'yes',
        '--appendfsync',
        'everysec',
      ]);

      expect(
        buildValkeyUnixSocketArgs({
          socketPath: '/run/valkey/valkey.sock',
          appendonly: 'no',
        })
      ).toContain('no');
    });

    it('rejects invalid socket paths or permissions', () => {
      expect(() => buildValkeyUnixSocketArgs({ socketPath: 'valkey.sock' })).toThrow();
      expect(() =>
        buildValkeyUnixSocketArgs({ socketPath: '/run/valkey.sock', socketPerm: 'rwx' })
      ).toThrow();
    });
  });

  describe('buildInternalNetworkComposeSnippet', () => {
    it('emits an internal: true Docker Compose network snippet', () => {
      expect(buildInternalNetworkComposeSnippet('backend_internal')).toBe(
        ['networks:', '  backend_internal:', '    driver: bridge', '    internal: true'].join(
          '\n'
        )
      );
    });

    it('rejects unsafe network names', () => {
      expect(() => buildInternalNetworkComposeSnippet('bad network!')).toThrow();
    });
  });

  describe('buildCaddyBlockInternalSnippet', () => {
    it('defaults to blocking /internal/* with HTTP 403', () => {
      expect(buildCaddyBlockInternalSnippet()).toBe(
        ['handle /internal/* {', '\trespond "Forbidden" 403', '}'].join('\n')
      );
    });

    it('supports multiple custom internal paths', () => {
      expect(buildCaddyBlockInternalSnippet(['/internal/*', '/metrics'])).toBe(
        [
          'handle /internal/* {',
          '\trespond "Forbidden" 403',
          '}',
          '',
          'handle /metrics {',
          '\trespond "Forbidden" 403',
          '}',
        ].join('\n')
      );
    });

    it('rejects invalid Caddy paths', () => {
      expect(() => buildCaddyBlockInternalSnippet(['internal/*'])).toThrow();
      expect(() => buildCaddyBlockInternalSnippet(['/bad path'])).toThrow();
    });
  });
});
