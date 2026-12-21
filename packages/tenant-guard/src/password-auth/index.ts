/**
 * @kido/tenant-guard/password-auth
 *
 * Runtime-adaptive password hashing (`Bun.password` Argon2id with `node:crypto`
 * `scryptSync` fallback), lazy hash-upgrade verification, SHA-256-normalized
 * constant-time equality, Bearer secret matching, and PII masking helpers.
 *
 * Zero external dependencies and zero environment variable lookups.
 */

import { scryptSync, timingSafeEqual } from 'node:crypto';
import {
  maskAddress,
  maskName,
  maskPhone,
  normalizePhoneDigits,
  type NormalizePhoneOptions,
} from './pii-mask';

export { maskAddress, maskName, maskPhone, normalizePhoneDigits, type NormalizePhoneOptions };

export const DEFAULT_ARGON2_MEMORY_COST = 65_536; // 64 MiB
export const DEFAULT_ARGON2_TIME_COST = 2;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_LENGTH = 64;
const HEX_PATTERN = /^[0-9a-f]+$/i;

interface BunPasswordApi {
  hash?: (
    password: string,
    options: { algorithm: 'argon2id'; memoryCost: number; timeCost: number }
  ) => Promise<string>;
  verify?: (password: string, hash: string) => Promise<boolean>;
}

export interface HashPasswordOptions {
  /** Argon2id memory cost in KiB when using Bun.password (default: 65536 = 64 MiB). */
  memoryCost?: number;
  /** Argon2id iteration count when using Bun.password (default: 2). */
  timeCost?: number;
  /** Force node:crypto scryptSync fallback even when running on Bun (default: false). */
  forceScryptFallback?: boolean;
}

export interface VerifyPasswordOptions {
  /**
   * Allow verifying non-hashed legacy plaintext records using SHA-256-normalized
   * constant-time comparison. MUST be explicitly opted in (default: false).
   */
  allowLegacyPlaintext?: boolean;
  /** Optional warning sink for malformed hash verification failures. */
  onWarn?: (message: string, error?: unknown) => void;
}

export interface VerifyPasswordWithRehashOptions
  extends VerifyPasswordOptions,
    HashPasswordOptions {
  /** Invoked asynchronously with the upgraded hash when a verified secret needs rehashing. */
  onRehash?: (upgradedHash: string) => Promise<void> | void;
  /** Optional predicate overriding when a verified hash should be upgraded. */
  needsRehash?: (storedValue: string) => boolean;
}

export interface VerifyPasswordWithRehashResult {
  verified: boolean;
  upgradedHash?: string;
}

function getBunPasswordApi(): BunPasswordApi | undefined {
  return (globalThis as { Bun?: { password?: BunPasswordApi } }).Bun?.password;
}

/**
 * Returns true if the stored string matches a supported password hash prefix
 * (`$argon2`, `$2`, or `$scrypt$`).
 */
export function isPasswordHash(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  return value.startsWith('$argon2') || value.startsWith('$2') || value.startsWith('$scrypt$');
}

/**
 * Constant-time string comparison normalized via SHA-256 digests so differing
 * input lengths never short-circuit or leak secret length via timing.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const digestA = new Bun.CryptoHasher('sha256').update(a).digest();
  const digestB = new Bun.CryptoHasher('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Verifies an HTTP `Authorization: Bearer <token>` header against an expected
 * secret using SHA-256-normalized constant-time comparison.
 */
export function verifyBearerSecret(
  authorizationHeader: string | null | undefined,
  expectedSecret: string | null | undefined
): boolean {
  if (typeof authorizationHeader !== 'string' || typeof expectedSecret !== 'string') {
    return false;
  }
  const expected = expectedSecret.trim();
  if (!expected) return false;

  const prefix = 'Bearer ';
  if (!authorizationHeader.startsWith(prefix)) return false;
  const provided = authorizationHeader.slice(prefix.length).trim();
  if (!provided) return false;

  return constantTimeEqual(provided, expected);
}

/**
 * Compares two normalized phone numbers in constant time (default min 7 digits).
 */
export function phonesMatchConstantTime(
  storedPhone?: string | null,
  queryPhone?: string | null,
  options?: NormalizePhoneOptions & { minDigits?: number }
): boolean {
  const minDigits = options?.minDigits ?? 7;
  const stored = normalizePhoneDigits(storedPhone, options);
  const query = normalizePhoneDigits(queryPhone, options);
  if (stored.length < minDigits || query.length < minDigits) return false;
  return constantTimeEqual(stored, query);
}

/**
 * Hashes a plaintext password using native `Bun.password` (Argon2id, 64 MiB, timeCost 2)
 * when available, falling back to `node:crypto` `scryptSync` outside Bun.
 */
export async function hashPassword(
  plainPassword: string,
  options?: HashPasswordOptions
): Promise<string> {
  if (typeof plainPassword !== 'string' || plainPassword.length === 0) {
    throw new Error('Password must be a non-empty string');
  }

  const bunPassword = options?.forceScryptFallback ? undefined : getBunPasswordApi();
  if (bunPassword && typeof bunPassword.hash === 'function') {
    return bunPassword.hash(plainPassword, {
      algorithm: 'argon2id',
      memoryCost: options?.memoryCost ?? DEFAULT_ARGON2_MEMORY_COST,
      timeCost: options?.timeCost ?? DEFAULT_ARGON2_TIME_COST,
    });
  }

  const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(SCRYPT_SALT_BYTES))).toString('hex');
  const derived = scryptSync(plainPassword, salt, SCRYPT_KEY_LENGTH).toString('hex');
  return `$scrypt$${salt}$${derived}`;
}

/**
 * Verifies a plaintext password against an Argon2/bcrypt hash (via `Bun.password`)
 * or a `$scrypt$` hash (via `node:crypto` `scryptSync` + `timingSafeEqual`).
 * Legacy plaintext comparison is disabled by default (`allowLegacyPlaintext: false`).
 */
export async function verifyPassword(
  plainPassword: string,
  storedValue: string,
  options?: VerifyPasswordOptions
): Promise<boolean> {
  if (
    typeof plainPassword !== 'string' ||
    !plainPassword ||
    typeof storedValue !== 'string' ||
    !storedValue
  ) {
    return false;
  }

  if (storedValue.startsWith('$argon2') || storedValue.startsWith('$2')) {
    const bunPassword = getBunPasswordApi();
    if (bunPassword && typeof bunPassword.verify === 'function') {
      try {
        return Boolean(await bunPassword.verify(plainPassword, storedValue));
      } catch (err: unknown) {
        options?.onWarn?.('[PasswordAuth] Failed to verify native password hash', err);
        return false;
      }
    }
    return false;
  }

  if (storedValue.startsWith('$scrypt$')) {
    const parts = storedValue.split('$');
    if (parts.length !== 4) return false;
    const salt = parts[2];
    const expectedHex = parts[3];
    if (
      !salt ||
      !expectedHex ||
      expectedHex.length % 2 !== 0 ||
      !HEX_PATTERN.test(expectedHex)
    ) {
      return false;
    }
    try {
      const derived = scryptSync(plainPassword, salt, SCRYPT_KEY_LENGTH);
      const expected = Buffer.from(expectedHex, 'hex');
      if (derived.length !== expected.length) return false;
      return timingSafeEqual(derived, expected);
    } catch (err: unknown) {
      options?.onWarn?.('[PasswordAuth] Failed to verify scrypt password hash', err);
      return false;
    }
  }

  if (options?.allowLegacyPlaintext === true) {
    return constantTimeEqual(plainPassword, storedValue);
  }

  return false;
}

function defaultNeedsRehash(storedValue: string, forceScryptFallback?: boolean): boolean {
  if (!isPasswordHash(storedValue)) {
    return true;
  }
  const bunPassword = forceScryptFallback ? undefined : getBunPasswordApi();
  const canUseArgon2 = Boolean(bunPassword && typeof bunPassword.hash === 'function');
  if (canUseArgon2 && (storedValue.startsWith('$scrypt$') || storedValue.startsWith('$2'))) {
    return true;
  }
  return false;
}

/**
 * Verifies a password and lazily upgrades legacy hashes (or opted-in plaintext)
 * via `onRehash` without failing login if persistence temporarily errors.
 */
export async function verifyPasswordWithRehash(
  plainPassword: string,
  storedValue: string,
  options?: VerifyPasswordWithRehashOptions
): Promise<VerifyPasswordWithRehashResult> {
  const verified = await verifyPassword(plainPassword, storedValue, options);
  if (!verified) {
    return { verified: false };
  }

  const shouldRehash =
    !isPasswordHash(storedValue) ||
    (options?.needsRehash
      ? options.needsRehash(storedValue)
      : defaultNeedsRehash(storedValue, options?.forceScryptFallback));

  if (!shouldRehash) {
    return { verified: true };
  }

  const upgradedHash = await hashPassword(plainPassword, options);
  if (options?.onRehash) {
    try {
      await options.onRehash(upgradedHash);
    } catch (err: unknown) {
      options.onWarn?.('[PasswordAuth] Failed to persist lazy password rehash', err);
    }
  }

  return { verified: true, upgradedHash };
}
