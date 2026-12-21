import { test, expect } from 'bun:test';
import {
  CustomerProfileSchema,
  ZaloOAuthError,
  ZaloPhonePayloadSchema,
  ZaloTokensSchema,
  calculateTokenExpiresAt,
  decryptPhoneNumberAes,
  encryptPhoneNumberAes,
  exchangeCodeForTokens,
  fetchPhoneNumberFromZalo,
  formatVietnamesePhoneNumber,
  getZaloLoginUrl,
  isTokenExpired,
  isValidVietnamesePhoneNumber,
  mapToCustomerProfile,
  mapZaloMiniAppToCustomerProfile,
  mapZaloOAuthToCustomerProfile,
  normalizeVietnamesePhoneNumber,
  refreshZaloAccessToken,
} from './index';

test('1. getZaloLoginUrl generates valid Zalo OAuth 2.0 authorization URL', () => {
  const urlString = getZaloLoginUrl({
    appId: '1234567890',
    redirectUri: 'https://myapp.vn/callback',
    state: 'csrf-secret-123',
    codeChallenge: 'pkce-challenge-xyz',
  });

  const url = new URL(urlString);
  expect(url.origin).toBe('https://oauth.zaloapp.com');
  expect(url.pathname).toBe('/v4/permission');
  expect(url.searchParams.get('app_id')).toBe('1234567890');
  expect(url.searchParams.get('redirect_uri')).toBe('https://myapp.vn/callback');
  expect(url.searchParams.get('state')).toBe('csrf-secret-123');
  expect(url.searchParams.get('code_challenge')).toBe('pkce-challenge-xyz');
});

test('2. isTokenExpired and calculateTokenExpiresAt accurately handle expiration', () => {
  const now = new Date('2026-09-30T10:00:00Z');
  const expiresAt = calculateTokenExpiresAt(3600, now);
  expect(expiresAt.getTime()).toBe(now.getTime() + 3600 * 1000);

  // Buffer test: token expires in 30 seconds, buffer is 60 seconds -> should be treated as expired
  const almostExpired = new Date(Date.now() + 30 * 1000);
  expect(isTokenExpired(almostExpired, 60)).toBe(true);

  // Fresh token: expires in 500 seconds, buffer 60 -> not expired
  const freshToken = new Date(Date.now() + 500 * 1000);
  expect(isTokenExpired(freshToken, 60)).toBe(false);
});

test('3. exchangeCodeForTokens exchanges auth code for tokens', async () => {
  const mockFetch: typeof fetch = Object.assign(
    async (input: URL | RequestInfo, init?: RequestInit) => {
      expect(input).toBe('https://oauth.zaloapp.com/v4/access_token');
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>)?.secret_key).toBe('my-secret-key');

      return {
        ok: true,
        json: async () => ({
          access_token: 'mock-access-token-123',
          refresh_token: 'mock-refresh-token-456',
          expires_in: 3600,
        }),
      } as unknown as Response;
    },
    { preconnect: () => {} }
  );

  const result = await exchangeCodeForTokens({
    appId: '123456789',
    secretKey: 'my-secret-key',
    code: 'oauth-code-abc',
    codeVerifier: 'verifier-xyz',
    fetchFn: mockFetch,
  });

  expect(result.access_token).toBe('mock-access-token-123');
  expect(result.refresh_token).toBe('mock-refresh-token-456');
  expect(result.expires_in).toBe(3600);
  expect(result.expiresAt instanceof Date).toBe(true);
});

test('4. exchangeCodeForTokens handles Zalo OAuth error response', async () => {
  const mockFetch: typeof fetch = Object.assign(
    async () => {
      return {
        ok: true,
        json: async () => ({
          error: -14002,
          message: 'Invalid authorization code',
          error_description: 'Code is expired or already used',
        }),
      } as unknown as Response;
    },
    { preconnect: () => {} }
  );

  let caught: unknown;
  try {
    await exchangeCodeForTokens({
      appId: '123456789',
      secretKey: 'my-secret-key',
      code: 'expired-code',
      fetchFn: mockFetch,
    });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ZaloOAuthError);
  expect((caught as ZaloOAuthError).code).toBe(-14002);
  expect((caught as ZaloOAuthError).message).toContain('expired or already used');
});

test('5. refreshZaloAccessToken refreshes token successfully', async () => {
  const mockFetch: typeof fetch = Object.assign(
    async () => {
      return {
        ok: true,
        json: async () => ({
          access_token: 'refreshed-access-token-999',
          refresh_token: 'new-refresh-token-000',
          expires_in: '7200',
        }),
      } as unknown as Response;
    },
    { preconnect: () => {} }
  );

  const result = await refreshZaloAccessToken({
    appId: '123456789',
    secretKey: 'my-secret-key',
    refreshToken: 'old-refresh-token',
    fetchFn: mockFetch,
  });

  expect(result.access_token).toBe('refreshed-access-token-999');
  expect(result.refresh_token).toBe('new-refresh-token-000');
  expect(result.expires_in).toBe(7200);
  expect(result.expiresAt instanceof Date).toBe(true);
});

test('6. decryptPhoneNumberAes and encryptPhoneNumberAes roundtrip with AES-128-CBC', () => {
  const secretKey = '1234567890123456'; // 16 bytes
  const iv = 'abcdef0123456789'; // 16 bytes
  const phonePayload = { number: '84912345678' };

  const encrypted = encryptPhoneNumberAes({
    data: phonePayload,
    secretKey,
    iv,
    outputFormat: 'base64',
  });

  const decrypted = decryptPhoneNumberAes({
    encryptedData: encrypted,
    secretKey,
    iv,
  });

  expect(decrypted.phoneNumber).toBe('0912345678');
  expect(decrypted.payload?.number).toBe('84912345678');

  // Test with plain string encryption
  const plainEncrypted = encryptPhoneNumberAes({
    data: '0987654321',
    secretKey,
    iv,
  });
  const plainDecrypted = decryptPhoneNumberAes({
    encryptedData: plainEncrypted,
    secretKey,
    iv,
  });
  expect(plainDecrypted.phoneNumber).toBe('0987654321');
});

test('7. fetchPhoneNumberFromZalo retrieves and normalizes phone number from OpenAPI', async () => {
  const mockFetch: typeof fetch = Object.assign(
    async (input: URL | RequestInfo, init?: RequestInit) => {
      expect(input).toBe('https://graph.zalo.me/v2.0/me/info');
      const headers = init?.headers as Record<string, string>;
      expect(headers.access_token).toBe('mock-access-token');
      expect(headers.code).toBe('mini-app-phone-token');
      expect(headers.secret_key).toBe('app-secret');

      return {
        ok: true,
        json: async () => ({
          data: {
            number: '84988776655',
          },
          error: 0,
          message: 'Success',
        }),
      } as unknown as Response;
    },
    { preconnect: () => {} }
  );

  const result = await fetchPhoneNumberFromZalo({
    token: 'mini-app-phone-token',
    accessToken: 'mock-access-token',
    secretKey: 'app-secret',
    fetchFn: mockFetch,
  });

  expect(result.rawNumber).toBe('84988776655');
  expect(result.phoneNumber).toBe('0988776655');
});

test('8. normalizeVietnamesePhoneNumber and formatting handles diverse input variations', () => {
  expect(normalizeVietnamesePhoneNumber('+84912345678')).toBe('0912345678');
  expect(normalizeVietnamesePhoneNumber('84912345678')).toBe('0912345678');
  expect(normalizeVietnamesePhoneNumber('840912345678')).toBe('0912345678');
  expect(normalizeVietnamesePhoneNumber('912345678')).toBe('0912345678');
  expect(normalizeVietnamesePhoneNumber('0912 345 678')).toBe('0912345678');
  expect(normalizeVietnamesePhoneNumber('0912-345-678')).toBe('0912345678');
  expect(normalizeVietnamesePhoneNumber('0912.345.678')).toBe('0912345678');

  expect(isValidVietnamesePhoneNumber('0912345678')).toBe(true);
  expect(isValidVietnamesePhoneNumber('0388123456')).toBe(true);
  expect(isValidVietnamesePhoneNumber('12345')).toBe(false);

  expect(formatVietnamesePhoneNumber('0912345678', 'national')).toBe('0912 345 678');
  expect(formatVietnamesePhoneNumber('0912345678', 'dotted')).toBe('0912.345.678');
  expect(formatVietnamesePhoneNumber('0912345678', 'international')).toBe('+84912345678');
});

test('9. mapZaloOAuthToCustomerProfile maps OAuth profile to unified CustomerProfile DTO', () => {
  const rawOAuth = {
    id: 'zalo-user-9988',
    name: 'Nguyễn Văn A',
    picture: {
      data: {
        url: 'https://zalo.me/avatar/9988.jpg',
      },
    },
  };

  const profile = mapZaloOAuthToCustomerProfile(rawOAuth, {
    phoneNumber: '+84901234567',
    metadata: { role: 'CUSTOMER' },
  });

  expect(profile.zaloId).toBe('zalo-user-9988');
  expect(profile.name).toBe('Nguyễn Văn A');
  expect(profile.phoneNumber).toBe('0901234567');
  expect(profile.avatar).toBe('https://zalo.me/avatar/9988.jpg');
  expect(profile.source).toBe('zalo_oauth');
  expect(profile.metadata?.role).toBe('CUSTOMER');
});

test('10. mapZaloMiniAppToCustomerProfile and mapToCustomerProfile map Mini App user info', () => {
  const miniAppInfo = {
    id: 'mini-user-7788',
    name: 'Trần Thị B',
    avatar: 'https://avatar.zalo.me/7788.png',
    idByOA: 'oa-user-12345',
    followedOA: true,
  };

  const profile = mapToCustomerProfile({
    source: 'zalo_mini_app',
    userInfo: miniAppInfo,
    phoneNumber: '84933445566',
    metadata: { appVersion: '2.1.0' },
  });

  expect(profile.zaloId).toBe('mini-user-7788');
  expect(profile.name).toBe('Trần Thị B');
  expect(profile.phoneNumber).toBe('0933445566');
  expect(profile.avatar).toBe('https://avatar.zalo.me/7788.png');
  expect(profile.source).toBe('zalo_mini_app');
  expect(profile.metadata?.idByOA).toBe('oa-user-12345');
  expect(profile.metadata?.followedOA).toBe(true);
  expect(profile.metadata?.appVersion).toBe('2.1.0');
});

test('11. Zod schemas validate correctly and reject invalid inputs', () => {
  // ZaloTokensSchema
  const validTokens = ZaloTokensSchema.parse({
    access_token: 'token-abc',
    refresh_token: 'refresh-xyz',
    expires_in: '3600',
  });
  expect(validTokens.expires_in).toBe(3600);

  expect(() => {
    ZaloTokensSchema.parse({
      access_token: '',
      expires_in: 3600,
    });
  }).toThrow();

  // ZaloPhonePayloadSchema
  const tokenPayload = ZaloPhonePayloadSchema.parse({ token: 'test-token' });
  expect(tokenPayload).toEqual({ token: 'test-token' });

  const directPayload = ZaloPhonePayloadSchema.parse({ number: '0912345678' });
  expect(directPayload).toEqual({ number: '0912345678' });

  // CustomerProfileSchema
  const validProfile = CustomerProfileSchema.parse({
    zaloId: 'z-123',
    name: 'Customer 1',
    phoneNumber: '0912345678',
    avatar: null,
    source: 'zalo_oauth',
  });
  expect(validProfile.zaloId).toBe('z-123');
});
