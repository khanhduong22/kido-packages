/**
 * @kido/zero-downtime-deploy/health-probe
 *
 * Bounded dependency health probe helpers with deterministic strong ETag
 * generation (excluding volatile uptime/timestamp fields) and RFC 9110
 * `If-None-Match` conditional 304 matching.
 *
 * Zero external dependencies (uses `node:crypto`).
 */

import { createHash } from 'node:crypto';

export const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 1500;

const VOLATILE_HEALTH_FIELDS = new Set([
  'uptime',
  'uptimeSeconds',
  'time',
  'timestamp',
  'checkedAt',
]);

export type HealthProbeStatus = 'ok' | 'degraded';

export interface BuildStandardHealthPayloadInput {
  service: string;
  mode?: string;
  dbStatus: string;
  dependencies?: Record<string, string>;
  uptimeSeconds?: number;
  version?: string;
  timestamp?: string;
}

export interface StandardHealthBody {
  status: HealthProbeStatus;
  service: string;
  mode?: string;
  database: string;
  dependencies: Record<string, string>;
  uptimeSeconds: number;
  timestamp: string;
  version?: string;
}

export interface StandardHealthResult {
  status: HealthProbeStatus;
  httpStatus: 200 | 503;
  etag: string;
  body: StandardHealthBody;
}

/**
 * Races an async dependency probe against a bounded timeout and always clears
 * the timer in `finally` to prevent timer leaks and hung shutdowns.
 *
 * On timeout or rejection, resolves to `fallback` (or `undefined` if omitted).
 */
export function probeWithTimeout<T, F = T>(
  probe: Promise<T>,
  timeoutMs: number | undefined,
  fallback: F
): Promise<T | F>;
export function probeWithTimeout<T>(
  probe: Promise<T>,
  timeoutMs?: number
): Promise<T | undefined>;
export function probeWithTimeout<T, F = T>(
  probe: Promise<T>,
  timeoutMs: number = DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
  fallback?: F
): Promise<T | F | undefined> {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? timeoutMs
      : DEFAULT_HEALTH_PROBE_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<F | undefined>((resolve) => {
    timer = setTimeout(() => resolve(fallback), effectiveTimeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
  });

  return Promise.race([
    probe.catch(() => fallback),
    timeoutPromise,
  ]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a strong quoted SHA-1 hex ETag for a health payload while stripping
 * top-level volatile fields (`uptime`, `uptimeSeconds`, `time`, `timestamp`,
 * `checkedAt`) and canonicalizing object key order.
 */
export function computeHealthEtag(
  stablePayload: Record<string, unknown>
): string {
  const filtered: Record<string, unknown> = {};
  for (const key of Object.keys(stablePayload).sort()) {
    if (VOLATILE_HEALTH_FIELDS.has(key)) continue;
    const value = stablePayload[key];
    if (value !== undefined) {
      filtered[key] = canonicalizeValue(value);
    }
  }
  const digest = createHash('sha1')
    .update(JSON.stringify(filtered))
    .digest('hex');
  return `"${digest}"`;
}

/**
 * Checks whether an HTTP `If-None-Match` header matches a given ETag.
 * Supports `*`, weak prefixes (`W/`), and comma-separated ETag lists.
 */
export function matchesIfNoneMatch(
  headerValue: string | undefined,
  etag: string
): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const normalizedEtag = etag.startsWith('W/') ? etag.slice(2) : etag;
  const candidates = trimmed.split(',').map((part) => part.trim());
  return candidates.some(
    (candidate) =>
      candidate === '*' ||
      candidate === normalizedEtag ||
      candidate === `W/${normalizedEtag}`
  );
}

/**
 * Builds a standardized health response envelope with HTTP status (`200` when DB
 * is `ok` or `connected`, otherwise `503`), volatile runtime metadata, and a
 * stable SHA-1 ETag suitable for conditional `304 Not Modified` responses.
 */
export function buildStandardHealthPayload(
  input: BuildStandardHealthPayloadInput
): StandardHealthResult {
  const isDbHealthy =
    input.dbStatus === 'ok' || input.dbStatus === 'connected';
  const status: HealthProbeStatus = isDbHealthy ? 'ok' : 'degraded';
  const httpStatus: 200 | 503 = isDbHealthy ? 200 : 503;
  const dependencies: Record<string, string> = { ...(input.dependencies ?? {}) };

  const stableForEtag: Record<string, unknown> = {
    status,
    service: input.service,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    database: input.dbStatus,
    dependencies,
    ...(input.version !== undefined ? { version: input.version } : {}),
  };

  const body: StandardHealthBody = {
    status,
    service: input.service,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    database: input.dbStatus,
    dependencies,
    uptimeSeconds: input.uptimeSeconds ?? Math.floor(process.uptime()),
    timestamp: input.timestamp ?? new Date().toISOString(),
    ...(input.version !== undefined ? { version: input.version } : {}),
  };

  return {
    status,
    httpStatus,
    etag: computeHealthEtag(stableForEtag),
    body,
  };
}
