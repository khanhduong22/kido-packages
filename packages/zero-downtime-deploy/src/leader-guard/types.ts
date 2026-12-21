export type LeaderRole = 'standby' | 'leader' | 'draining' | 'stopped';

export interface AdvisoryLockConnection {
  unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
  release(): void | Promise<void>;
}

export interface AdvisoryLockPool {
  reserve(): Promise<AdvisoryLockConnection>;
}

export interface LeaderGuardLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

export interface LeaderState {
  role: LeaderRole;
  lockKey: number;
  lockName: string;
  slot: string;
  promotedAt: string | null;
  demotedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
}

export interface LeaderGuardOptions {
  /** Pool capable of reserving a dedicated session connection for advisory locks. */
  pool: AdvisoryLockPool;
  /** Logical worker lock identifier hashed via FNV-1a into a signed 32-bit int4 key. */
  lockName: string;
  /** Optional deployment slot label (e.g. "blue" or "green") used in telemetry/logs. */
  slot?: string;
  /** Disable election to promote immediately in single-instance mode (default: true). */
  enabled?: boolean;
  /** Standby retry poll interval in milliseconds (default: 3000, minimum: 250). */
  pollIntervalMs?: number;
  /** Callback executed after acquiring the session advisory lock (rollback unlocks on throw). */
  onPromote: () => Promise<void> | void;
  /** Callback executed when yielding leadership during graceful drain or shutdown. */
  onDemote: () => Promise<void> | void;
  /** Optional structured logger; defaults to silent no-op. */
  logger?: LeaderGuardLogger;
  /** Optional clock provider for deterministic tests. */
  now?: () => Date;
}

export interface BlueGreenHandshakeOptions {
  oldSlot: string;
  candidateSlot: string;
  /** Trigger drain + leader yield on the active (old) slot. */
  signalDrain: (slot: string) => Promise<void>;
  /**
   * Poll whether active workloads in the old slot have drained.
   * Return `true` when idle or `null` if the old slot is already unreachable.
   */
  checkIdle: (slot: string) => Promise<boolean | null>;
  /** Optional stop/remove hook executed after drain completes or times out. */
  stopOldSlot?: (slot: string) => Promise<void>;
  /** Trigger immediate promotion check on the candidate slot after the old slot yields. */
  signalPromote: (slot: string) => Promise<void>;
  /** Maximum time to wait for idle drain in milliseconds (default: 60000). */
  maxDrainMs?: number;
  /** Polling interval between idle checks in milliseconds (default: 3000). */
  pollIntervalMs?: number;
  /** Optional logger for swap progress. */
  logger?: LeaderGuardLogger;
  /** Optional clock override for testing. */
  now?: () => number;
  /** Optional sleep override for testing. */
  sleep?: (ms: number) => Promise<void>;
}

export interface BlueGreenHandshakeResult {
  drainSignaled: boolean;
  drained: boolean;
  timedOut: boolean;
  stoppedOldSlot: boolean;
  promoted: boolean;
  elapsedMs: number;
  drainError?: string;
}

export interface BlueGreenHandshakeBashOptions {
  currentActiveVar?: string;
  candidateVar?: string;
  internalPort: number;
  drainPath: string;
  statusPath: string;
  promotePath: string;
  maxDrainSeconds?: number;
  stopGraceSeconds?: number;
  pollIntervalSeconds?: number;
  idleGrepPattern?: string;
  runningGrepPattern?: string;
}
