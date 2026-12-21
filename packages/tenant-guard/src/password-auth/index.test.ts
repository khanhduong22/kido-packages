import { describe, it, expect } from 'bun:test';
import {
  constantTimeEqual,
  hashPassword,
  isPasswordHash,
  maskAddress,
  maskName,
  maskPhone,
  normalizePhoneDigits,
  phonesMatchConstantTime,
  verifyBearerSecret,
  verifyPassword,
  verifyPasswordWithRehash,
} from './index';

describe('@kido/tenant-guard/password-auth', () => {
  it('hashes and verifies via native Bun Argon2id when running on Bun', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!42');
    expect(isPasswordHash(hash)).toBe(true);
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword('CorrectHorseBatteryStaple!42', hash)).toBe(true);
    expect(await verifyPassword('wrong-password', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('supports node:crypto scryptSync fallback outside Bun and rejects tampered hashes', async () => {
    const hash = await hashPassword('FallbackSecret#99', { forceScryptFallback: true });
    expect(isPasswordHash(hash)).toBe(true);
    expect(hash.startsWith('$scrypt$')).toBe(true);
    expect(await verifyPassword('FallbackSecret#99', hash)).toBe(true);
    expect(await verifyPassword('FallbackSecret#98', hash)).toBe(false);
    expect(await verifyPassword('FallbackSecret#99', '$scrypt$onlytwo')).toBe(false);
    expect(await verifyPassword('FallbackSecret#99', '$scrypt$abc$not-hex!')).toBe(false);
    expect(await verifyPassword('FallbackSecret#99', '$scrypt$abc$123')).toBe(false);
  });

  it('rejects legacy plaintext passwords by default and requires explicit opt-in', async () => {
    expect(isPasswordHash('legacy-plain-pass')).toBe(false);
    expect(await verifyPassword('legacy-plain-pass', 'legacy-plain-pass')).toBe(false);
    expect(
      await verifyPassword('legacy-plain-pass', 'legacy-plain-pass', {
        allowLegacyPlaintext: false,
      })
    ).toBe(false);
    expect(
      await verifyPassword('legacy-plain-pass', 'legacy-plain-pass', {
        allowLegacyPlaintext: true,
      })
    ).toBe(true);
    expect(
      await verifyPassword('wrong-pass', 'legacy-plain-pass', {
        allowLegacyPlaintext: true,
      })
    ).toBe(false);
  });

  it('lazily upgrades opted-in plaintext and scrypt hashes to Argon2id via onRehash', async () => {
    let rehashedFromPlain: string | undefined;
    const plainRes = await verifyPasswordWithRehash('LegacyPass123!', 'LegacyPass123!', {
      allowLegacyPlaintext: true,
      onRehash: async (nextHash) => {
        rehashedFromPlain = nextHash;
      },
    });
    expect(plainRes.verified).toBe(true);
    expect(plainRes.upgradedHash?.startsWith('$argon2id$')).toBe(true);
    expect(rehashedFromPlain).toBe(plainRes.upgradedHash);

    // Without allowLegacyPlaintext, plaintext must NOT verify or rehash
    let called = false;
    const blocked = await verifyPasswordWithRehash('LegacyPass123!', 'LegacyPass123!', {
      onRehash: () => {
        called = true;
      },
    });
    expect(blocked.verified).toBe(false);
    expect(blocked.upgradedHash).toBeUndefined();
    expect(called).toBe(false);

    // Scrypt hash upgrades to Argon2id automatically under Bun
    const scryptHash = await hashPassword('MigrateMe!7', { forceScryptFallback: true });
    let upgradedFromScrypt: string | undefined;
    const warnMessages: string[] = [];
    const upgraded = await verifyPasswordWithRehash('MigrateMe!7', scryptHash, {
      onRehash: async () => {
        throw new Error('transient db write failure');
      },
      onWarn: (msg) => {
        warnMessages.push(msg);
      },
    });
    upgradedFromScrypt = upgraded.upgradedHash;
    expect(upgraded.verified).toBe(true);
    expect(upgradedFromScrypt?.startsWith('$argon2id$')).toBe(true);
    expect(warnMessages.length).toBe(1);

    // Already Argon2id hash does not rehash unless custom predicate requests it
    const alreadyModern = await verifyPasswordWithRehash('MigrateMe!7', upgradedFromScrypt!);
    expect(alreadyModern.verified).toBe(true);
    expect(alreadyModern.upgradedHash).toBeUndefined();
  });

  it('rejects empty passwords in hashPassword', async () => {
    await expect(hashPassword('')).rejects.toThrow(/non-empty/i);
  });

  it('performs SHA-256-normalized constant-time equality and bearer verification across lengths', () => {
    expect(constantTimeEqual('short', 'short')).toBe(true);
    expect(constantTimeEqual('short', 'a-much-longer-secret-value')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
    expect(verifyBearerSecret('Bearer top-secret-token', 'top-secret-token')).toBe(true);
    expect(verifyBearerSecret('Bearer wrong', 'top-secret-token')).toBe(false);
    expect(verifyBearerSecret('Basic top-secret-token', 'top-secret-token')).toBe(false);
    expect(verifyBearerSecret('Bearer top-secret-token', '')).toBe(false);
    expect(verifyBearerSecret(undefined, 'top-secret-token')).toBe(false);
  });

  it('masks generic PII fields and compares normalized phones in constant time', () => {
    expect(normalizePhoneDigits('+1 (555) 234-5678')).toBe('15552345678');
    expect(
      normalizePhoneDigits('84912345678', {
        stripCountryCode: { code: '84', localPrefix: '0', minDigits: 10 },
      })
    ).toBe('0912345678');
    expect(
      phonesMatchConstantTime('+84 912 345 678', '0912-345-678', {
        stripCountryCode: { code: '84', localPrefix: '0', minDigits: 10 },
      })
    ).toBe(true);
    expect(phonesMatchConstantTime('12345', '12345')).toBe(false); // < minDigits (7)

    expect(maskPhone('0912345678')).toBe('091****678');
    expect(maskPhone('123456')).toBe('12***6');
    expect(maskPhone('1234')).toBe('****');
    expect(maskName('Jane A Doe')).toBe('J*** * D***');
    expect(maskAddress('742 Evergreen Terrace, Suite 2, Springfield')).toBe('***, Springfield');
    expect(maskAddress('SingleLineAddress')).toBe('***');
  });
});
