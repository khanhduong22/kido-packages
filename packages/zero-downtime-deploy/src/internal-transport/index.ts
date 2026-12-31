/**
 * @kido/zero-downtime-deploy/internal-transport
 *
 * Internal-only transport hardening helpers for single-VPS and cluster deployments:
 * - Valkey/Redis Unix Domain Socket (UDS) & TCP URL parser + BullMQ options adapter
 * - Pooled vs. direct PostgreSQL URL resolver (`DIRECT_DATABASE_URL` split)
 * - Zero-TCP-port Valkey UDS CLI flag builder (`--port 0 --unixsocket ...`)
 * - PgBouncer transaction pooler Docker Compose YAML snippet builder
 * - 4-Store Valkey topology Docker Compose YAML snippet builder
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
  let bunUrl = raw;
  if (queryStr) {
    const scheme = raw.slice(0, raw.indexOf('://'));
    const params = new URLSearchParams(queryStr);
    const dbParam = params.get('db');
    if (params.has('db')) {
      if (dbParam !== null && dbParam !== '') {
        db = parseDbIndex(dbParam, raw);
      }
      params.delete('db');
      const remaining = params.toString();
      bunUrl = `${scheme}://${withoutQuery}${remaining ? `?${remaining}` : ''}`;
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
    bunUrl,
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

export interface ResolveDatabaseUrlsInput {
  databaseUrl?: string;
  directDatabaseUrl?: string;
}

export interface ResolvedDatabaseUrls {
  pooledUrl: string;
  directUrl: string;
}

/**
 * Resolves pooled (runtime via PgBouncer) and direct (migrations & PostgreSQL
 * session advisory locks) database URLs, preferring `directDatabaseUrl` for
 * direct connections and falling back symmetrically when only one is set.
 */
export function resolveDatabaseUrls(
  input: ResolveDatabaseUrlsInput
): ResolvedDatabaseUrls {
  const pooled = input.databaseUrl?.trim() ?? '';
  const direct = input.directDatabaseUrl?.trim() ?? '';
  const pooledUrl = pooled || direct;
  const directUrl = direct || pooled;

  if (!pooledUrl) {
    throw new Error(
      'At least one of databaseUrl or directDatabaseUrl must be provided'
    );
  }

  return { pooledUrl, directUrl };
}

export interface PgBouncerComposeOptions {
  serviceName?: string;
  image?: string;
  dbHost?: string;
  dbPort?: number;
  dbUserEnv?: string;
  dbPasswordEnv?: string;
  poolMode?: 'transaction' | 'session' | 'statement';
  authType?: string;
  maxClientConn?: number;
  defaultPoolSize?: number;
  reservePoolSize?: number;
  maxPreparedStatements?: number;
  ignoreStartupParameters?: string;
  memLimit?: string;
  networkName?: string;
  dependsOnService?: string;
}

function assertDockerIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!DOCKER_NETWORK_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${label} "${value}": expected alphanumeric name starting with [a-zA-Z0-9]`
    );
  }
  return trimmed;
}

/**
 * Emits a hardened PgBouncer transaction pooler Docker Compose service snippet
 * modeled on the `edoburu/pgbouncer:v1.26.2-p0` SCRAM-SHA-256 production config.
 * Exposes port 5432 internally only (zero host port bindings).
 */
export function buildPgBouncerComposeSnippet(
  opts: PgBouncerComposeOptions = {}
): string {
  const serviceName = assertDockerIdentifier(
    opts.serviceName ?? 'pgbouncer',
    'PgBouncer service name'
  );
  const image = (opts.image ?? 'edoburu/pgbouncer:v1.26.2-p0').trim();
  const dbHost = assertDockerIdentifier(opts.dbHost ?? 'postgres', 'DB host');
  const dbPort = opts.dbPort ?? 5432;
  if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65_535) {
    throw new Error(`Invalid PgBouncer dbPort "${opts.dbPort}"`);
  }
  const dbUserEnv = opts.dbUserEnv ?? '${POSTGRES_USER:-postgres}';
  const dbPasswordEnv =
    opts.dbPasswordEnv ?? '${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}';
  const poolMode = opts.poolMode ?? 'transaction';
  const authType = (opts.authType ?? 'scram-sha-256').trim();
  const maxClientConn = opts.maxClientConn ?? 200;
  const defaultPoolSize = opts.defaultPoolSize ?? 25;
  const reservePoolSize = opts.reservePoolSize ?? 5;
  const maxPreparedStatements = opts.maxPreparedStatements ?? 100;
  const ignoreStartupParameters =
    opts.ignoreStartupParameters ?? 'extra_float_digits';
  const memLimit = (opts.memLimit ?? '64m').trim();
  const networkName = assertDockerIdentifier(
    opts.networkName ?? 'internal',
    'Docker network name'
  );
  const dependsOn = assertDockerIdentifier(
    opts.dependsOnService ?? dbHost,
    'depends_on service name'
  );

  return [
    `  ${serviceName}:`,
    `    image: ${image}`,
    '    restart: unless-stopped',
    '    expose:',
    `      - "${dbPort}"`,
    '    environment:',
    `      - DB_HOST=${dbHost}`,
    `      - DB_PORT=${dbPort}`,
    `      - DB_USER=${dbUserEnv}`,
    `      - DB_PASSWORD=${dbPasswordEnv}`,
    `      - POOL_MODE=${poolMode}`,
    `      - AUTH_TYPE=${authType}`,
    `      - MAX_CLIENT_CONN=${maxClientConn}`,
    `      - DEFAULT_POOL_SIZE=${defaultPoolSize}`,
    `      - RESERVE_POOL_SIZE=${reservePoolSize}`,
    `      - MAX_PREPARED_STATEMENTS=${maxPreparedStatements}`,
    `      - IGNORE_STARTUP_PARAMETERS=${ignoreStartupParameters}`,
    '    depends_on:',
    `      ${dependsOn}:`,
    '        condition: service_healthy',
    `    mem_limit: ${memLimit}`,
    '    healthcheck:',
    `      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -p ${dbPort} || exit 1"]`,
    '      interval: 10s',
    '      timeout: 3s',
    '      retries: 5',
    '      start_period: 5s',
    '    networks:',
    `      - ${networkName}`,
  ].join('\n');
}

export interface FourStoreValkeyComposeOptions {
  image?: string;
  networkName?: string;
  socketPerm?: string;
  cacheFeMaxMemory?: string;
  cacheBeMaxMemory?: string;
  stateMaxMemory?: string;
  queueMaxMemory?: string;
}

export interface FourStoreValkeyComposeSnippets {
  'valkey-cache-fe': string;
  'valkey-cache-be': string;
  'valkey-state': string;
  'valkey-queue': string;
  volumes: string;
  combined: string;
}

function formatYamlArg(arg: string): string {
  if (
    arg === '' ||
    arg === '0' ||
    arg === 'yes' ||
    arg === 'no' ||
    /^\d+$/.test(arg)
  ) {
    return `"${arg}"`;
  }
  return arg;
}

interface ValkeyStoreSpec {
  serviceName: 'valkey-cache-fe' | 'valkey-cache-be' | 'valkey-state' | 'valkey-queue';
  comment: string;
  socketVolume: string;
  dataVolume?: string;
  maxmemory: string;
  maxmemoryPolicy: 'allkeys-lru' | 'noeviction';
  persistent: boolean;
}

function buildSingleValkeyStoreYaml(
  spec: ValkeyStoreSpec,
  image: string,
  networkName: string,
  socketPerm: string
): string {
  const socketDir = `/run/${spec.serviceName}`;
  const socketPath = `${socketDir}/valkey.sock`;
  const args = buildValkeyUnixSocketArgs({
    socketPath,
    socketPerm,
    maxmemory: spec.maxmemory,
    maxmemoryPolicy: spec.maxmemoryPolicy,
    appendonly: spec.persistent ? 'yes' : 'no',
    ...(spec.persistent ? { appendfsync: 'everysec' as const } : {}),
  });
  if (!spec.persistent) {
    args.push('--save', '');
  }

  const dirs = spec.persistent ? `${socketDir} /data` : socketDir;
  const lines = [
    `  # ${spec.comment}`,
    `  ${spec.serviceName}:`,
    `    image: ${image}`,
    '    restart: unless-stopped',
    '    entrypoint:',
    '      - sh',
    '      - -c',
    `      - "mkdir -p ${dirs} && chown -R valkey:valkey ${dirs} && exec tini -- valkey-server \\"$@\\""`,
    '      - --',
    '    command:',
    ...args.map((arg) => `      - ${formatYamlArg(arg)}`),
    '    volumes:',
    `      - ${spec.socketVolume}:${socketDir}`,
    ...(spec.dataVolume ? [`      - ${spec.dataVolume}:/data`] : []),
    '    healthcheck:',
    `      test: ["CMD-SHELL", "valkey-cli -s ${socketPath} ping | grep -q PONG"]`,
    '      interval: 10s',
    '      timeout: 3s',
    '      retries: 5',
    '      start_period: 5s',
    '    networks:',
    `      - ${networkName}`,
  ];
  return lines.join('\n');
}

/**
 * Emits hardened Docker Compose YAML blocks for the 4-store Valkey topology:
 * - `valkey-cache-fe` (`allkeys-lru`, `--save ""`, no AOF)
 * - `valkey-cache-be` (`allkeys-lru`, `--save ""`, no AOF)
 * - `valkey-state` (`noeviction` + AOF `everysec`; `/0` BE locks/sessions, `/1` FE BFF state)
 * - `valkey-queue` (`noeviction` + AOF `everysec`; dedicated BullMQ broker)
 *
 * Every store listens strictly over a Unix Domain Socket (`--port 0 --unixsocket ...
 * --unixsocketperm 777`) using a `tini` ownership wrapper.
 */
export function buildFourStoreValkeyComposeSnippets(
  opts: FourStoreValkeyComposeOptions = {}
): FourStoreValkeyComposeSnippets {
  const image = (opts.image ?? 'valkey/valkey:9-alpine').trim();
  const networkName = assertDockerIdentifier(
    opts.networkName ?? 'internal',
    'Docker network name'
  );
  const socketPerm = (opts.socketPerm ?? DEFAULT_SOCKET_PERM).trim();

  const specs: ValkeyStoreSpec[] = [
    {
      serviceName: 'valkey-cache-fe',
      comment: 'FE ephemeral cache (allkeys-lru, persistence disabled)',
      socketVolume: 'valkey_cache_fe_sock',
      maxmemory: opts.cacheFeMaxMemory ?? '128mb',
      maxmemoryPolicy: 'allkeys-lru',
      persistent: false,
    },
    {
      serviceName: 'valkey-cache-be',
      comment: 'BE ephemeral cache (allkeys-lru, persistence disabled)',
      socketVolume: 'valkey_cache_be_sock',
      maxmemory: opts.cacheBeMaxMemory ?? '128mb',
      maxmemoryPolicy: 'allkeys-lru',
      persistent: false,
    },
    {
      serviceName: 'valkey-state',
      comment: 'Shared durable state (noeviction + AOF; /0 BE state, /1 FE BFF state)',
      socketVolume: 'valkey_state_sock',
      dataVolume: 'valkey_state_data',
      maxmemory: opts.stateMaxMemory ?? '128mb',
      maxmemoryPolicy: 'noeviction',
      persistent: true,
    },
    {
      serviceName: 'valkey-queue',
      comment: 'Dedicated BullMQ job queue (noeviction + AOF)',
      socketVolume: 'valkey_queue_sock',
      dataVolume: 'valkey_queue_data',
      maxmemory: opts.queueMaxMemory ?? '256mb',
      maxmemoryPolicy: 'noeviction',
      persistent: true,
    },
  ];

  const blocks = Object.fromEntries(
    specs.map((spec) => [
      spec.serviceName,
      buildSingleValkeyStoreYaml(spec, image, networkName, socketPerm),
    ])
  ) as Record<ValkeyStoreSpec['serviceName'], string>;

  const volumes = [
    'volumes:',
    '  valkey_cache_fe_sock:',
    '  valkey_cache_be_sock:',
    '  valkey_state_sock:',
    '  valkey_state_data:',
    '  valkey_queue_sock:',
    '  valkey_queue_data:',
  ].join('\n');

  const combined = [
    'services:',
    blocks['valkey-cache-fe'],
    '',
    blocks['valkey-cache-be'],
    '',
    blocks['valkey-state'],
    '',
    blocks['valkey-queue'],
    '',
    volumes,
  ].join('\n');

  return {
    'valkey-cache-fe': blocks['valkey-cache-fe'],
    'valkey-cache-be': blocks['valkey-cache-be'],
    'valkey-state': blocks['valkey-state'],
    'valkey-queue': blocks['valkey-queue'],
    volumes,
    combined,
  };
}
