import { describe, expect, it } from 'bun:test';
import {
  isIpInCidr,
  isSpoofedInternalBypass,
  isTrustedInternalRequest,
  isTrustedPeerIp,
  normalizeIpAddress,
  resolveTrustedClientIp,
  stripCacheBustingParams,
  stripCacheBustingQuery,
} from './trusted-ip';

describe('trusted-ip & cache-busting guards', () => {
  it('normalizes IPv4, IPv6, and IPv4-mapped IPv6 addresses while rejecting malformed values', () => {
    expect(normalizeIpAddress(' 127.0.0.1 ')).toBe('127.0.0.1');
    expect(normalizeIpAddress('::ffff:192.0.2.10')).toBe('192.0.2.10');
    expect(normalizeIpAddress('0:0:0:0:0:0:0:1')).toBe('::1');
    expect(normalizeIpAddress('[2001:db8::1]')).toBe('2001:db8::1');
    expect(normalizeIpAddress('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeIpAddress('999.0.0.1')).toBeNull();
    expect(normalizeIpAddress('10.0.0.01')).toBeNull();
    expect(normalizeIpAddress('not-an-ip')).toBeNull();
  });

  it('matches IPv4 and IPv6 CIDRs accurately and fails closed on invalid input', () => {
    expect(isIpInCidr('10.42.0.5', '10.0.0.0/8')).toBe(true);
    expect(isIpInCidr('172.16.5.4', '172.16.0.0/12')).toBe(true);
    expect(isIpInCidr('172.32.0.1', '172.16.0.0/12')).toBe(false);
    expect(isIpInCidr('::ffff:192.168.1.50', '192.168.0.0/16')).toBe(true);
    expect(isIpInCidr('2001:db8:abcd::1', '2001:db8::/32')).toBe(true);
    expect(isIpInCidr('2001:db9::1', '2001:db8::/32')).toBe(false);
    expect(isIpInCidr('203.0.113.10', '203.0.113.10')).toBe(true);
    expect(isIpInCidr('10.0.0.1', '10.0.0.0/99')).toBe(false);
    expect(isIpInCidr('bad', '10.0.0.0/8')).toBe(false);
  });

  it('verifies trusted peer IPs including custom CIDRs', () => {
    expect(isTrustedPeerIp('127.0.0.1')).toBe(true);
    expect(isTrustedPeerIp('::1')).toBe(true);
    expect(isTrustedPeerIp('10.2.3.4')).toBe(true);
    expect(isTrustedPeerIp('198.51.100.20')).toBe(false);
    expect(isTrustedPeerIp('198.51.100.20', { trustedCidrs: ['198.51.100.0/24'] })).toBe(true);
    expect(
      isTrustedPeerIp('127.0.0.1', {
        trustedCidrs: ['198.51.100.0/24'],
        includeDefaultPrivateRanges: false,
      }),
    ).toBe(false);
  });

  it('trusts CF-Connecting-IP and X-Forwarded-For only from trusted socket peers', () => {
    // Trusted proxy peer -> extracts CF-Connecting-IP first
    expect(
      resolveTrustedClientIp({
        socket: { remoteAddress: '10.0.0.5' },
        headers: new Headers({
          'CF-Connecting-IP': '198.51.100.42',
          'X-Forwarded-For': '203.0.113.7, 10.0.0.5',
        }),
      }),
    ).toBe('198.51.100.42');

    // Trusted proxy peer without CF-Connecting-IP -> first valid X-Forwarded-For IP
    expect(
      resolveTrustedClientIp({
        socket: { remoteAddress: '::ffff:172.17.0.2' },
        headers: {
          'x-forwarded-for': 'garbage, 203.0.113.9, 172.17.0.2',
        },
      }),
    ).toBe('203.0.113.9');

    // Untrusted public peer spoofing forwarding headers AND mismatched req.ip -> ignored!
    expect(
      resolveTrustedClientIp({
        socket: { remoteAddress: '198.51.100.99' },
        ip: '127.0.0.1',
        headers: {
          'cf-connecting-ip': '127.0.0.1',
          'x-forwarded-for': '10.0.0.1',
        },
      }),
    ).toBe('198.51.100.99');

    // Custom trusted proxy CIDR
    expect(
      resolveTrustedClientIp(
        {
          raw: { socket: { remoteAddress: '203.0.113.50' } },
          headers: { 'cf-connecting-ip': '198.51.100.77' },
        },
        { trustedCidrs: ['203.0.113.0/24'] },
      ),
    ).toBe('198.51.100.77');
  });

  it('rejects spoofed internal bypass headers on forwarding headers or mismatched peer IP', () => {
    // Legitimate direct internal call with zero forwarding headers
    expect(
      isTrustedInternalRequest({
        socket: { remoteAddress: '10.0.1.8' },
        ip: '10.0.1.8',
        headers: { 'x-internal-bypass': '1' },
      }),
    ).toBe(true);
    expect(
      isSpoofedInternalBypass({
        socket: { remoteAddress: '10.0.1.8' },
        ip: '10.0.1.8',
        headers: { 'x-internal-bypass': '1' },
      }),
    ).toBe(false);

    // Private socket but forwarding header present -> spoofed!
    expect(
      isSpoofedInternalBypass({
        socket: { remoteAddress: '10.0.1.8' },
        headers: {
          'x-internal-bypass': 'true',
          'x-forwarded-for': '198.51.100.5',
        },
      }),
    ).toBe(true);

    // Private socket but non-internal req.ip -> spoofed!
    expect(
      isSpoofedInternalBypass({
        socket: { remoteAddress: '127.0.0.1' },
        ip: '198.51.100.55',
        headers: { 'x-skip-rate-limit': '1' },
      }),
    ).toBe(true);

    // Public socket claiming custom bypass header -> spoofed!
    expect(
      isSpoofedInternalBypass(
        {
          socket: { remoteAddress: '198.51.100.55' },
          headers: { 'x-service-bypass': '1' },
        },
        { bypassHeaderNames: ['x-service-bypass'] },
      ),
    ).toBe(true);

    // No bypass header -> not flagged
    expect(
      isSpoofedInternalBypass({
        socket: { remoteAddress: '198.51.100.55' },
        headers: {},
      }),
    ).toBe(false);
  });

  it('strips cache-busting noise params while preserving encoding, order, and hash fragments', () => {
    expect(
      stripCacheBustingParams('/items?page=2&_t=123&t=456&_rsc=xyz&skipCache=true&q=a%20b#top'),
    ).toBe('/items?page=2&q=a%20b#top');

    // Percent-encoded noise param key is also stripped
    expect(stripCacheBustingParams('/items?%5Ft=999&keep=1')).toBe('/items?keep=1');

    // All params stripped leaves no dangling `?`
    expect(stripCacheBustingParams('/items?_t=1&skipCache=1#sec')).toBe('/items#sec');

    // Malformed percent-encoding does not throw
    expect(stripCacheBustingParams('/items?%E0%A4%A=1&_t=2')).toBe('/items?%E0%A4%A=1');

    // Custom list
    expect(stripCacheBustingParams('/items?cb=1&t=2', ['cb'])).toBe('/items?t=2');

    // Parsed query helper returns a fresh shallow copy
    const original = { page: '1', _t: '999', skipCache: 'true', _rsc: 'abc', sort: 'asc' };
    expect(stripCacheBustingQuery(original)).toEqual({ page: '1', sort: 'asc' });
    expect(original._t).toBe('999');
  });
});
