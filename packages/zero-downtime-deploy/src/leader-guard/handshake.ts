/**
 * Blue-Green Leader Drain & Promote Handshake Helpers
 *
 * Coordinates active-slot drain signaling, idle polling, graceful stop,
 * and immediate candidate promotion across overlapping deployment slots.
 */

import type {
  BlueGreenHandshakeBashOptions,
  BlueGreenHandshakeOptions,
  BlueGreenHandshakeResult,
} from './types';

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertValidPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`internalPort must be an integer between 1 and 65535 (received ${port})`);
  }
  return port;
}

function assertLoopbackPath(path: string, label: string): string {
  const trimmed = path.trim();
  if (!trimmed.startsWith('/') || /[\s"'`$\\;]/.test(trimmed)) {
    throw new Error(`${label} must start with '/' and contain no shell metacharacters`);
  }
  return trimmed;
}

/**
 * Coordinates the Blue-Green leader handoff sequence:
 * 1) Signal old slot to drain & yield advisory lock.
 * 2) Poll old slot until idle (or unreachable, or maxDrainMs expires).
 * 3) Stop old slot if a stop hook is supplied.
 * 4) Signal candidate slot to promote immediately.
 */
export async function executeBlueGreenHandshake(
  options: BlueGreenHandshakeOptions
): Promise<BlueGreenHandshakeResult> {
  const maxDrainMs = options.maxDrainMs ?? 60_000;
  const pollIntervalMs = options.pollIntervalMs ?? 3_000;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const logger = options.logger ?? {};
  const startedAt = now();

  let drainSignaled = false;
  let drainError: string | undefined;
  try {
    logger.info?.(`[Handshake] Signaling slot [${options.oldSlot}] to drain and yield leadership.`);
    await options.signalDrain(options.oldSlot);
    drainSignaled = true;
  } catch (err: unknown) {
    drainError = err instanceof Error ? err.message : String(err);
    logger.warn?.(`[Handshake] Drain signal error for [${options.oldSlot}]: ${drainError}`);
  }

  let drained = false;
  let timedOut = false;
  while (true) {
    const elapsed = now() - startedAt;
    if (elapsed >= maxDrainMs) {
      timedOut = true;
      logger.warn?.(
        `[Handshake] Max drain window (${maxDrainMs}ms) reached for [${options.oldSlot}].`
      );
      break;
    }

    let idle: boolean | null;
    try {
      idle = await options.checkIdle(options.oldSlot);
    } catch {
      idle = null;
    }

    if (idle === true || idle === null) {
      drained = true;
      logger.info?.(
        `[Handshake] Old slot [${options.oldSlot}] drained cleanly in ${now() - startedAt}ms.`
      );
      break;
    }

    await sleep(pollIntervalMs);
  }

  let stoppedOldSlot = false;
  if (options.stopOldSlot) {
    await options.stopOldSlot(options.oldSlot);
    stoppedOldSlot = true;
  }

  logger.info?.(`[Handshake] Signaling candidate [${options.candidateSlot}] to promote.`);
  await options.signalPromote(options.candidateSlot);

  return {
    drainSignaled,
    drained,
    timedOut,
    stoppedOldSlot,
    promoted: true,
    elapsedMs: Math.max(0, now() - startedAt),
    drainError,
  };
}

/**
 * Generates a parameterized bash snippet executing the Blue-Green drain/promote
 * handshake against internal loopback endpoints via `docker exec`.
 */
export function buildBlueGreenLeaderHandshakeBash(
  options: BlueGreenHandshakeBashOptions
): string {
  const currentVar = options.currentActiveVar || 'CURRENT_ACTIVE';
  const candidateVar = options.candidateVar || 'CANDIDATE_CONTAINER';
  const port = assertValidPort(options.internalPort);
  const drainPath = assertLoopbackPath(options.drainPath, 'drainPath');
  const statusPath = assertLoopbackPath(options.statusPath, 'statusPath');
  const promotePath = assertLoopbackPath(options.promotePath, 'promotePath');
  const maxDrain = options.maxDrainSeconds ?? 60;
  const stopGrace = options.stopGraceSeconds ?? 15;
  const pollSec = options.pollIntervalSeconds ?? 3;
  const idlePattern = options.idleGrepPattern || '"activeSessions":0';
  const runningPattern = options.runningGrepPattern || '"status":"running"';

  return [
    `echo "Signaling $${currentVar} to drain and yield background worker leadership..."`,
    `docker exec "$${currentVar}" curl -fsS -X POST "http://127.0.0.1:${port}${drainPath}" >/dev/null 2>&1 || true`,
    `DRAIN_START=$(date +%s)`,
    `while true; do`,
    `  DRAIN_ELAPSED=$(( $(date +%s) - DRAIN_START ))`,
    `  if [ "$DRAIN_ELAPSED" -ge ${maxDrain} ]; then`,
    `    echo "WARN: Max drain window (${maxDrain}s) reached; stopping $${currentVar}."`,
    `    break`,
    `  fi`,
    `  STATUS_JSON=$(docker exec "$${currentVar}" curl -fsS "http://127.0.0.1:${port}${statusPath}" 2>/dev/null || echo "")`,
    `  if [ -z "$STATUS_JSON" ]; then`,
    `    break`,
    `  fi`,
    `  IS_IDLE=$(echo "$STATUS_JSON" | grep -qE '${idlePattern}' && ! echo "$STATUS_JSON" | grep -qE '${runningPattern}' && echo "yes" || echo "no")`,
    `  if [ "$IS_IDLE" = "yes" ]; then`,
    `    echo "Old slot $${currentVar} drained cleanly in \${DRAIN_ELAPSED}s."`,
    `    break`,
    `  fi`,
    `  echo "Waiting for active workloads in $${currentVar} to drain (\${DRAIN_ELAPSED}s/${maxDrain}s)..."`,
    `  sleep ${pollSec}`,
    `done`,
    `echo "Stopping and removing drained container $${currentVar}..."`,
    `docker stop -t ${stopGrace} "$${currentVar}" >/dev/null 2>&1 || true`,
    `docker rm -f "$${currentVar}" >/dev/null 2>&1 || true`,
    `docker exec "$${candidateVar}" curl -fsS -X POST "http://127.0.0.1:${port}${promotePath}" >/dev/null 2>&1 || true`,
  ].join('\n');
}
