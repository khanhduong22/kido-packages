/**
 * @kido/zero-downtime-deploy/internal-transport
 *
 * Internal-only transport hardening helpers for single-VPS and cluster deployments:
 * - Valkey/Redis Unix Domain Socket (UDS) & TCP URL parser + BullMQ options adapter
 * - Zero-TCP-port Valkey UDS CLI flag builder (`--port 0 --unixsocket ...`)
 * - Docker Compose `internal: true` network YAML snippet builder
 * - Caddy edge `/internal/*` HTTP 403 block snippet builder
 *
 * Zero external dependencies.
 */

export type ValkeyTransportMode = 'uds' | 'tcp';

export interface ParsedValkeyTransport {
  mode: ValkeyTransportMode;
  bunUrl: string;
  socketPath?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: boolean;
}

export type BullMqConnectionOptions =
  | {
      path: string;
      username?: string;
      password?: string;
      db?: number;
      maxRetriesPerRequest: null;
    }
  | {
      host: string;
      port: number;
      username?: string;
      password?: string;
      db?: number;
      tls?: Record<string, never>;
      maxRetriesPerRequest: null;
    };

export interface ValkeyUnixSocketArgsOptions {
  /** Absolute path to the Unix domain socket inside the container/volume (e.g. "/run/valkey/valkey.sock"). */
  socketPath: string;
  /** Octal socket permissions (default: "777"). Use "770" when sharing a common GID. */
  socketPerm?: string;
  /** Optional Valkey memory ceiling (e.g. "256mb"). */
  maxmemory?: string;
  /** Optional eviction policy (e.g. "noeviction", "allkeys-lru", "volatile-lru"). */
  maxmemoryPolicy?: string;
  /** Enable/disable AOF persistence (`true`/`false` or `"yes"`/`"no"`). */
  appendonly?: boolean | 'yes' | 'no';
  /** Optional AOF fsync strategy (`"always"`, `"everysec"`, or `"no"`). */
  appendfsync?: 'always' | 'everysec' | 'no';
}

const DEFAULT_VALKEY_PORT = 6379;
const DEFAULT_SOCKET_PERM = '777';
const DEFAULT_INTERNAL_PATHS = ['/internal/*'];
const DOCKER_NETWORK_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const OCTAL_PERM_RE = /^[0-7]{3,4}$/;
const UDS_SCHEME_RE = /^(valkey\+unix|redis\+unix):\/\/(.*)$/i;
const TCP_SCHEME_RE = /^(valkey|valkeys|redis|rediss):\/\//i;
const NON_NEGATIVE_INT_RE = /^\d+$/;

function parseDbIndex(raw: string, source: string): number {
  if (!NON_NEGATIVE_INT_RE.test(raw)) {
    throw new Error(`Invalid Valkey database index "${raw}" in ${source}`);
  }
  return Number.parseInt(raw, 10);
}

function parseOptionalCredentials(
  authority: string
): { username?: string; password?: string } {
  const colonIdx = authority.indexOf(':');
  if (colonIdx === -1) {
    const decoded = decodeURIComponent(authority);
    return decoded ? { username: decoded } : {};
  }
  const rawUser = authority.slice(0, colonIdx);
  const rawPass = authority.slice(colonIdx + 1);
  const username = rawUser ? decodeURIComponent(rawUser) : undefined;
  const password = rawPass ? decodeURIComponent(rawPass) : undefined;
  return {
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  };
}

function parseUdsTransport(raw: string, rest: string): ParsedValkeyTransport {
  const queryIdx = rest.indexOf('?');
  const withoutQuery = queryIdx === -1 ? rest : rest.slice(0, queryIdx);
  const queryStr = queryIdx === -1 ? '' : rest.slice(queryIdx + 1);
  const hashIdx = withoutQuery.indexOf('#');
  const cleanPart = hashIdx === -1 ? withoutQuery : withoutQuery.slice(0, hashIdx);

  let username: string | undefined;
  let password: string | undefined;
  let socketPath = cleanPart;

  const atIdx = cleanPart.indexOf('@');
  const slashIdx = cleanPart.indexOf('/');
  if (atIdx !== -1 && (slashIdx === -1 || atIdx < slashIdx)) {
    const creds = parseOptionalCredentials(cleanPart.slice(0, atIdx));
    username = creds.username;
    password = creds.password;
    socketPath = cleanPart.slice(atIdx + 1);
  }

  if (!socketPath.startsWith('/') || socketPath.length < 2) {
    throw new Error(
      `Invalid Valkey Unix socket path "${socketPath}" in "${raw}" (must be an absolute path)`
    );
  }

  let db: number | undefined;
  if (queryStr) {
    const params = new URLSearchParams(queryStr);
    const dbParam = params.get('db');
    if (dbParam !== null && dbParam !== '') {
      db = parseDbIndex(dbParam, raw);
    }
    const passParam = params.get('password');
    if (password === undefined && passParam !== null && passParam !== '') {
      password = passParam;
    }
    const userParam = params.get('username');
    if (username === undefined && userParam !== null && userParam !== '') {
      username = userParam;
    }
  }

  return {
    mode: 'uds',
    bunUrl: raw,
    socketPath,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(db !== undefined ? { db } : {}),
  };
}

function parseTcpTransport(raw: string): ParsedValkeyTransport {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid Valkey transport URL: "${raw}"`);
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  const tls = scheme === 'rediss' || scheme === 'valkeys';

  const rawHost = parsed.hostname;
  if (!rawHost) {
    throw new Error(`Valkey TCP URL is missing hostname: "${raw}"`);
  }
  const host =
    rawHost.startsWith('[') && rawHost.endsWith(']')
      ? rawHost.slice(1, -1)
      : rawHost;

  let port = DEFAULT_VALKEY_PORT;
  if (parsed.port) {
    const parsedPort = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
      throw new Error(`Invalid Valkey port "${parsed.port}" in "${raw}"`);
    }
    port = parsedPort;
  }

  const username = parsed.username
    ? decodeURIComponent(parsed.username)
    : undefined;
  const password = parsed.password
    ? decodeURIComponent(parsed.password)
    : undefined;

  let db: number | undefined;
  const pathSegment = parsed.pathname.replace(/^\/+|\/+$/g, '');
  if (pathSegment) {
    db = parseDbIndex(pathSegment, raw);
  } else {
    const dbParam = parsed.searchParams.get('db');
    if (dbParam !== null && dbParam !== '') {
      db = parseDbIndex(dbParam, raw);
    }
  }

  return {
    mode: 'tcp',
    bunUrl: raw,
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(db !== undefined ? { db } : {}),
    ...(tls ? { tls: true } : {}),
  };
}

/**
 * Parses a Valkey or Redis URL (or raw absolute Unix socket path) into a
 * normalized transport descriptor compatible with Bun's `RedisClient` and ioredis/BullMQ.
 *
 * Supported schemes:
 * - `valkey+unix:///run/valkey/valkey.sock`
 * - `redis+unix:///run/redis/redis.sock`
 * - `/run/valkey/valkey.sock` (raw absolute path)
 * - `valkey://`, `redis://`, `valkeys://`, `rediss://`
 */
export function parseValkeyTransportUrl(urlOrPath: string): ParsedValkeyTransport {
  const raw = urlOrPath.trim();
  if (!raw) {
    throw new Error('Valkey transport URL or socket path must not be empty');
  }

  if (raw.startsWith('/')) {
    if (/\s/.test(raw)) {
      throw new Error(`Invalid Valkey Unix socket path "${raw}" (must not contain whitespace)`);
    }
    return {
      mode: 'uds',
      bunUrl: `valkey+unix://${raw}`,
      socketPath: raw,
    };
  }

  const udsMatch = UDS_SCHEME_RE.exec(raw);
  if (udsMatch) {
    return parseUdsTransport(raw, udsMatch[2]);
  }

  if (TCP_SCHEME_RE.test(raw)) {
    return parseTcpTransport(raw);
  }

  throw new Error(
    `Unsupported Valkey transport scheme in "${raw}". Expected valkey+unix://, redis+unix://, valkey://, valkeys://, redis://, rediss://, or an absolute socket path.`
  );
}

/**
 * Converts a Valkey/Redis URL or absolute UDS path into BullMQ/ioredis connection
 * options with `maxRetriesPerRequest: null` (required by BullMQ workers).
 */
export function toBullMqConnectionOptions(
  urlOrPath: string
): BullMqConnectionOptions {
  const transport = parseValkeyTransportUrl(urlOrPath);

  if (transport.mode === 'uds') {
    return {
      path: transport.socketPath as string,
      ...(transport.username !== undefined ? { username: transport.username } : {}),
      ...(transport.password !== undefined ? { password: transport.password } : {}),
      ...(transport.db !== undefined ? { db: transport.db } : {}),
      maxRetriesPerRequest: null,
    };
  }

  return {
    host: transport.host as string,
    port: transport.port as number,
    ...(transport.username !== undefined ? { username: transport.username } : {}),
    ...(transport.password !== undefined ? { password: transport.password } : {}),
    ...(transport.db !== undefined ? { db: transport.db } : {}),
    ...(transport.tls ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

/**
 * Emits hardened `valkey-server` / `redis-server` CLI arguments that disable TCP
 * listening (`--port 0`) and serve exclusively over a Unix Domain Socket.
 */
export function buildValkeyUnixSocketArgs(
  options: ValkeyUnixSocketArgsOptions
): string[] {
  const socketPath = options.socketPath.trim();
  if (!socketPath.startsWith('/') || socketPath.length < 2 || /\s/.test(socketPath)) {
    throw new Error(
      `Invalid socketPath "${options.socketPath}": must be an absolute path without whitespace`
    );
  }

  const socketPerm = (options.socketPerm ?? DEFAULT_SOCKET_PERM).trim();
  if (!OCTAL_PERM_RE.test(socketPerm)) {
    throw new Error(
      `Invalid socketPerm "${options.socketPerm}": expected 3- or 4-digit octal mode (e.g. "777", "770")`
    );
  }

  const args = [
    '--port',
    '0',
    '--unixsocket',
    socketPath,
    '--unixsocketperm',
    socketPerm,
  ];

  if (options.maxmemory !== undefined) {
    const maxmemory = options.maxmemory.trim();
    if (!maxmemory) {
      throw new Error('maxmemory must not be empty when provided');
    }
    args.push('--maxmemory', maxmemory);
  }

  if (options.maxmemoryPolicy !== undefined) {
    const policy = options.maxmemoryPolicy.trim();
    if (!policy) {
      throw new Error('maxmemoryPolicy must not be empty when provided');
    }
    args.push('--maxmemory-policy', policy);
  }

  if (options.appendonly !== undefined) {
    const value =
      typeof options.appendonly === 'boolean'
        ? options.appendonly
          ? 'yes'
          : 'no'
        : options.appendonly;
    args.push('--appendonly', value);
  }

  if (options.appendfsync !== undefined) {
    args.push('--appendfsync', options.appendfsync);
  }

  return args;
}

/**
 * Emits a Docker Compose `internal: true` bridge network YAML snippet that
 * isolates databases, caches, and message brokers from public egress/ingress.
 */
export function buildInternalNetworkComposeSnippet(networkName: string): string {
  const name = networkName.trim();
  if (!DOCKER_NETWORK_NAME_RE.test(name)) {
    throw new Error(
      `Invalid Docker network name "${networkName}": expected alphanumeric name starting with [a-zA-Z0-9]`
    );
  }

  return [
    'networks:',
    `  ${name}:`,
    '    driver: bridge',
    '    internal: true',
  ].join('\n');
}

/**
 * Emits Caddy edge `handle` blocks that immediately reject public requests to
 * internal-only paths (default: `['/internal/*']`) with HTTP 403 Forbidden.
 */
export function buildCaddyBlockInternalSnippet(paths?: string[]): string {
  const targetPaths =
    paths && paths.length > 0 ? paths : DEFAULT_INTERNAL_PATHS;

  return targetPaths
    .map((rawPath) => {
      const path = rawPath.trim();
      if (!path.startsWith('/') || /\s/.test(path)) {
        throw new Error(
          `Invalid internal Caddy path "${rawPath}": must start with "/" and contain no whitespace`
        );
      }
      return [`handle ${path} {`, '\trespond "Forbidden" 403', '}'].join('\n');
    })
    .join('\n\n');
}
