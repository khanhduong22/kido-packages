import { describe, it, expect } from 'bun:test';
import {
  DEFAULT_TIMEZONE,
  DEFAULT_TIMEZONE_LOCK_COOLDOWN_MS,
  DEFAULT_MIN_PHYSICAL_INTERVAL_MS,
  isValidIanaTimezone,
  normalizeIanaTimezone,
  formatTimestampInTimezone,
  getTimezoneMomentMs,
  verifyCloudflareGeoIpTimezone,
  evaluateTimezoneLockCooldown,
  evaluatePhysicalBiologicalInterval,
} from './timezone-guard';

describe('Timezone Guard & Cloudflare Edge GeoIP Attestation Suite', () => {
  describe('1. IANA Timezone Validation & Normalization', () => {
    it('should validate valid IANA timezones', () => {
      expect(isValidIanaTimezone('Asia/Ho_Chi_Minh')).toBe(true);
      expect(isValidIanaTimezone('America/Toronto')).toBe(true);
      expect(isValidIanaTimezone('UTC')).toBe(true);
      expect(isValidIanaTimezone('Europe/London')).toBe(true);
      expect(isValidIanaTimezone('Asia/Tokyo')).toBe(true);
    });

    it('should reject invalid or malformed timezones', () => {
      expect(isValidIanaTimezone('Mars/Olympus_Mons')).toBe(false);
      expect(isValidIanaTimezone('Fake/Zone')).toBe(false);
      expect(isValidIanaTimezone('')).toBe(false);
      expect(isValidIanaTimezone(null)).toBe(false);
      expect(isValidIanaTimezone(undefined)).toBe(false);
    });

    it('should normalize invalid timezones to fallback', () => {
      expect(normalizeIanaTimezone('America/New_York')).toBe('America/New_York');
      expect(normalizeIanaTimezone('Invalid/Zone')).toBe(DEFAULT_TIMEZONE);
      expect(normalizeIanaTimezone(null, 'UTC')).toBe('UTC');
    });
  });

  describe('2. Wall-Clock Formatting & Epoch Calculation', () => {
    it('should accurately format millisecond timestamp into wall-clock parts', () => {
      // 2026-10-20 05:30:00 UTC = 2026-10-20 12:30:00 Asia/Ho_Chi_Minh (UTC+7)
      const epochMs = Date.UTC(2026, 9, 20, 5, 30, 0, 0);
      const parts = formatTimestampInTimezone(epochMs, 'Asia/Ho_Chi_Minh');

      expect(parts !== null).toBeTruthy();
      if (!parts) throw new Error('Expected timezone parts');
      expect(parts.dateStr).toBe('2026-10-20');
      expect(parts.hours24).toBe(12);
      expect(parts.mins).toBe(30);
      expect(parts.time24h).toBe('12:30');
      expect(parts.time12h).toBe('12:30 PM');
      expect(parts.minutes).toBe(12 * 60 + 30);
    });

    it('should format correctly across different global timezones (Toronto UTC-4)', () => {
      // 2026-10-20 05:30:00 UTC = 2026-10-20 01:30:00 America/Toronto (EDT, UTC-4)
      const epochMs = Date.UTC(2026, 9, 20, 5, 30, 0, 0);
      const parts = formatTimestampInTimezone(epochMs, 'America/Toronto');

      expect(parts !== null).toBeTruthy();
      if (!parts) throw new Error('Expected Toronto timezone parts');
      expect(parts.dateStr).toBe('2026-10-20');
      expect(parts.hours24).toBe(1);
      expect(parts.mins).toBe(30);
      expect(parts.time12h).toBe('01:30 AM');
    });

    it('should return null for invalid or non-positive timestamps', () => {
      expect(formatTimestampInTimezone(0)).toBe(null);
      expect(formatTimestampInTimezone(-1000)).toBe(null);
      expect(formatTimestampInTimezone(NaN)).toBe(null);
    });

    it('should calculate roundtrip epoch moment with getTimezoneMomentMs', () => {
      const dateStr = '2026-10-20';
      const hours = 5;
      const mins = 15;
      const tz = 'America/Toronto';

      const momentMs = getTimezoneMomentMs(dateStr, hours, mins, tz);
      const roundtripParts = formatTimestampInTimezone(momentMs, tz);

      expect(roundtripParts !== null).toBeTruthy();
      if (!roundtripParts) throw new Error('Expected roundtrip timezone parts');
      expect(roundtripParts.dateStr).toBe(dateStr);
      expect(roundtripParts.hours24).toBe(hours);
      expect(roundtripParts.mins).toBe(mins);
    });
  });

  describe('3. Cloudflare Edge GeoIP Attestation Guard', () => {
    it('should allow user switching to default home timezone regardless of GeoIP', () => {
      const res = verifyCloudflareGeoIpTimezone({
        targetTimezone: 'Asia/Ho_Chi_Minh',
        cfIpCountry: 'CA',
      });
      expect(res.allowed).toBe(true);
      expect(res.normalizedTimezone).toBe('Asia/Ho_Chi_Minh');
    });

    it('should reject user in Vietnam (VN) attempting to spoof overseas timezone', () => {
      const res = verifyCloudflareGeoIpTimezone({
        targetTimezone: 'America/Toronto',
        cfIpCountry: 'VN',
      });
      expect(res.allowed).toBe(false);
      expect(res.reason?.includes('Cloudflare GeoIP detected IP located in VN')).toBeTruthy();
    });

    it('should allow athlete physically in Canada (CA) to switch to Toronto timezone', () => {
      const res = verifyCloudflareGeoIpTimezone({
        targetTimezone: 'America/Toronto',
        cfIpCountry: 'CA',
      });
      expect(res.allowed).toBe(true);
      expect(res.normalizedTimezone).toBe('America/Toronto');
    });

    it('should allow switching when cfIpCountry header is absent (e.g. dev/staging bypass)', () => {
      const res = verifyCloudflareGeoIpTimezone({
        targetTimezone: 'Europe/Paris',
        cfIpCountry: null,
      });
      expect(res.allowed).toBe(true);
      expect(res.normalizedTimezone).toBe('Europe/Paris');
    });
  });

  describe('4. Timezone Lock Cooldown Guard (30-day Commitment)', () => {
    it('should lock user who changed timezone 10 days ago', () => {
      const tenDaysMs = 10 * 24 * 60 * 60 * 1000;
      const lastUpdated = Date.now() - tenDaysMs;

      const res = evaluateTimezoneLockCooldown({
        lastUpdatedAtMs: lastUpdated,
      });

      expect(res.canChange).toBe(false);
      expect(res.remainingDays).toBe(20);
      expect(res.reason?.includes('wait 20 more day(s)')).toBeTruthy();
    });

    it('should allow user who changed timezone 31 days ago to update', () => {
      const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000;
      const lastUpdated = Date.now() - thirtyOneDaysMs;

      const res = evaluateTimezoneLockCooldown({
        lastUpdatedAtMs: lastUpdated,
      });

      expect(res.canChange).toBe(true);
      expect(res.remainingMs).toBe(0);
      expect(res.remainingDays).toBe(0);
    });
  });

  describe('5. Biological Physical Interval Guard (Anti-Time-Travel)', () => {
    it('should reject check-in if less than 20 hours have elapsed', () => {
      const lastWakeup = 10000000;
      const currentWakeup = lastWakeup + 12 * 3600 * 1000; // 12 hours later

      const res = evaluatePhysicalBiologicalInterval({
        lastEventTimestampMs: lastWakeup,
        currentEventTimestampMs: currentWakeup,
      });

      expect(res.allowed).toBe(false);
      expect(res.reason?.includes('remaining: 8.0h')).toBeTruthy();
    });

    it('should allow check-in if 21 hours have elapsed', () => {
      const lastWakeup = 10000000;
      const currentWakeup = lastWakeup + 21 * 3600 * 1000; // 21 hours later

      const res = evaluatePhysicalBiologicalInterval({
        lastEventTimestampMs: lastWakeup,
        currentEventTimestampMs: currentWakeup,
      });

      expect(res.allowed).toBe(true);
      expect(res.elapsedMs).toBe(21 * 3600 * 1000);
    });
  });
});
