/**
 * Deduplicated, chunked Cloudflare cache purge helpers with timeout bounds
 * and optional Enterprise prefix purge gating.
 *
 * Uses dependency-injected `fetchImpl` so callers can unit-test cleanly or
 * bind custom transport/proxy clients across Node, Bun, and Edge runtimes.
 */

/** Default Cloudflare REST API base URL. */
export const DEFAULT_CLOUDFLARE_API_BASE_URL = 'https://api.cloudflare.com/client/v4';

/** Cloudflare Free/Pro/Business max URLs per single-file purge request. */
export const DEFAULT_PURGE_BATCH_SIZE = 100;

/** Conservative batch size for prefix purge requests. */
export const DEFAULT_PREFIX_PURGE_BATCH_SIZE = 30;

/** Default per-batch HTTP timeout in milliseconds so hung sockets cannot stall webhooks. */
export const DEFAULT_PURGE_TIMEOUT_MS = 10_000;

export interface CloudflarePurgeErrorInfo {
  batchIndex: number;
  batchSize: number;
  status?: number;
  errors: string[];
  reason: string;
}

export interface CloudflarePurgeConfig {
  /** Cloudflare Zone ID (URL-encoded when building the endpoint). */
  zoneId: string;
  /** Scoped Cloudflare API token with Cache Purge permission. */
  apiToken: string;
  /** Master kill-switch (default: `true`). When `false`, purge returns success without network calls. */
  enabled?: boolean;
  /** Max URLs/prefixes per request (default: `100` for URLs, `30` for prefixes). */
  batchSize?: number;
  /** Per-batch abort timeout in milliseconds (default: `10_000`). */
  timeoutMs?: number;
  /** Override API base URL for testing or proxies. */
  apiBaseUrl?: string;
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  fetchImpl?: typeof fetch;
  /** Explicit gate required for Enterprise prefix purge (default: `false`). */
  enablePrefixPurge?: boolean;
  /** Stop immediately after the first failed batch instead of processing remaining batches (default: `false`). */
  stopOnError?: boolean;
  /** Optional sanitized error callback (never receives `apiToken`). */
  onBatchError?: (info: CloudflarePurgeErrorInfo) => void;
}

export interface CloudflarePurgeResult {
  success: boolean;
  purgedCount: number;
  batchCount: number;
  failedBatches: number;
  reason?: string;
  errors?: string[];
}

interface CloudflareApiErrorEntry {
  code?: number;
  message?: string;
}

interface CloudflareApiPurgeBody {
  success?: boolean;
  errors?: Array<CloudflareApiErrorEntry | string>;
}

/**
 * Builds a safe Cloudflare cache purge endpoint URL with encoded `zoneId`.
 */
export function buildCloudflarePurgeUrl(
  zoneId: string,
  apiBaseUrl: string = DEFAULT_CLOUDFLARE_API_BASE_URL,
): string {
  const trimmedZone = zoneId.trim();
  if (!trimmedZone) {
    throw new RangeError('Cloudflare zoneId must be a non-empty string');
  }
  const base = apiBaseUrl.trim().replace(/\/+$/, '');
  return `${base}/zones/${encodeURIComponent(trimmedZone)}/purge_cache`;
}

/**
 * Trims, filters empty entries, deduplicates preserving first-seen order,
 * and splits items into fixed-size batches.
 */
export function dedupeAndChunkItems(
  items: readonly string[],
  batchSize: number,
): { uniqueItems: string[]; batches: string[][] } {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`batchSize must be a positive integer, got ${batchSize}`);
  }

  const seen = new Set<string>();
  const uniqueItems: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueItems.push(trimmed);
  }

  const batches: string[][] = [];
  for (let i = 0; i < uniqueItems.length; i += batchSize) {
    batches.push(uniqueItems.slice(i, i + batchSize));
  }

  return { uniqueItems, batches };
}

function extractApiErrors(body: CloudflareApiPurgeBody | null): string[] {
  if (!body || !Array.isArray(body.errors)) return [];
  const messages: string[] = [];
  for (const entry of body.errors) {
    if (typeof entry === 'string' && entry.trim()) {
      messages.push(entry.trim());
    } else if (entry && typeof entry === 'object' && typeof entry.message === 'string' && entry.message.trim()) {
      messages.push(entry.message.trim());
    }
  }
  return messages;
}

async function executePurgeBatches(
  config: CloudflarePurgeConfig,
  payloadKey: 'files' | 'prefixes',
  items: readonly string[],
  defaultBatchSize: number,
): Promise<CloudflarePurgeResult> {
  if (config.enabled === false) {
    return {
      success: true,
      purgedCount: 0,
      batchCount: 0,
      failedBatches: 0,
      reason: 'disabled',
    };
  }

  if (payloadKey === 'prefixes' && config.enablePrefixPurge !== true) {
    return {
      success: true,
      purgedCount: 0,
      batchCount: 0,
      failedBatches: 0,
      reason: 'prefix-purge-disabled',
    };
  }

  const zoneId = config.zoneId.trim();
  const apiToken = config.apiToken.trim();
  if (!zoneId || !apiToken) {
    return {
      success: false,
      purgedCount: 0,
      batchCount: 0,
      failedBatches: 0,
      reason: 'missing-credentials',
    };
  }

  const batchSize = config.batchSize ?? defaultBatchSize;
  const timeoutMs = config.timeoutMs ?? DEFAULT_PURGE_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, got ${timeoutMs}`);
  }

  const { batches } = dedupeAndChunkItems(items, batchSize);
  if (batches.length === 0) {
    return {
      success: true,
      purgedCount: 0,
      batchCount: 0,
      failedBatches: 0,
    };
  }

  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available for Cloudflare cache purge');
  }

  const endpoint = buildCloudflarePurgeUrl(zoneId, config.apiBaseUrl);
  const aggregatedErrors: string[] = [];
  let purgedCount = 0;
  let failedBatches = 0;
  let firstReason: string | undefined;

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ [payloadKey]: batch }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const body = (await response.json().catch(() => null)) as CloudflareApiPurgeBody | null;
      const ok = response.ok && body?.success === true;

      if (ok) {
        purgedCount += batch.length;
        continue;
      }

      const apiErrors = extractApiErrors(body);
      const reason = !response.ok ? `HTTP ${response.status}` : 'API success=false';
      failedBatches++;
      firstReason ??= reason;
      aggregatedErrors.push(...(apiErrors.length > 0 ? apiErrors : [reason]));
      config.onBatchError?.({
        batchIndex,
        batchSize: batch.length,
        status: response.status,
        errors: apiErrors,
        reason,
      });

      if (config.stopOnError) break;
    } catch (error) {
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      failedBatches++;
      firstReason ??= reason;
      aggregatedErrors.push(reason);
      config.onBatchError?.({
        batchIndex,
        batchSize: batch.length,
        errors: [reason],
        reason,
      });

      if (config.stopOnError) break;
    }
  }

  return {
    success: failedBatches === 0,
    purgedCount,
    batchCount: batches.length,
    failedBatches,
    ...(firstReason !== undefined ? { reason: firstReason } : {}),
    ...(aggregatedErrors.length > 0 ? { errors: aggregatedErrors } : {}),
  };
}

/**
 * Purges specific full URLs from Cloudflare edge cache in deduplicated, timeout-bounded batches.
 */
export async function purgeCloudflareUrls(
  config: CloudflarePurgeConfig,
  urls: readonly string[],
): Promise<CloudflarePurgeResult> {
  return executePurgeBatches(config, 'files', urls, DEFAULT_PURGE_BATCH_SIZE);
}

/**
 * Purges URL prefixes from Cloudflare edge cache (Enterprise feature).
 * Disabled unless `config.enablePrefixPurge` is explicitly `true`.
 */
export async function purgeCloudflarePrefixes(
  config: CloudflarePurgeConfig,
  prefixes: readonly string[],
): Promise<CloudflarePurgeResult> {
  return executePurgeBatches(config, 'prefixes', prefixes, DEFAULT_PREFIX_PURGE_BATCH_SIZE);
}
