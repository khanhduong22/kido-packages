import { RELEASE_LOCK_LUA } from '../flashsale-engine/scripts';

/**
 * Atomic compare-and-delete lease release script.
 * Reuses `RELEASE_LOCK_LUA` from `flashsale-engine/scripts` so no duplicate script drifts.
 *
 * KEYS[1]: lock key
 * ARGV[1]: owner token
 * Returns: 1 if released by owner, 0 if expired or held by another owner.
 */
export const COMPARE_AND_DELETE_LOCK_LUA = RELEASE_LOCK_LUA;

/**
 * Atomic compare-and-pexpire lease renewal script (millisecond precision).
 *
 * KEYS[1]: lock key
 * ARGV[1]: owner token
 * ARGV[2]: new TTL in milliseconds
 * Returns: 1 if renewed by owner, 0 if expired or held by another owner.
 */
export const COMPARE_AND_EXPIRE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("pexpire", KEYS[1], ARGV[2])
else
    return 0
end
`.trim();
