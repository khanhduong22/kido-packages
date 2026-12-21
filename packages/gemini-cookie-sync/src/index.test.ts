import { describe, test, beforeEach, afterEach, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  COOKIE_KEYS,
  COOKIE_ENV_MAP,
  REQUIRED_COOKIE_KEY,
  REQUIRED_ENV_KEY,
  COOKIE_HEADER_NAME,
  COOKIE_STORAGE_KEY,
  DEFAULT_SERVER_PORT,
  DEFAULT_SERVER_URL,
  DEFAULT_SYNC_ENDPOINT,
  DEFAULT_ACTIVE_COOKIES_ENDPOINT,
  DEFAULT_ENV_STATUS_ENDPOINT,
  DEFAULT_DOWNLOAD_EXTENSION_ENDPOINT,
  GEMINI_EVENT_TYPES,
  EXTENSION_VERSION,
  DEFAULT_AI_ENDPOINTS,
  // Server helpers
  extractCookiesFromHeader,
  validateRequiredCookies,
  mapCookiesToEnv,
  syncCookiesToEnvironment,
  computeCrc32,
  createZipBuffer,
  createExtensionZipBuffer,
  createHonoCookieSyncMiddleware,
  // Client helpers
  isAuthOrCookieExpiredError,
  getStoredCookies,
  saveStoredCookies,
  clearStoredCookies,
  isExtensionAvailable,
  getExtensionVersion,
  pingExtension,
  requestCookieSyncFromExtension,
  setupFetchInterceptor,
  teardownFetchInterceptor,
} from './index';

describe('@kido/gemini-cookie-sync Suite', () => {
  describe('Constants & Specifications', () => {
    test('COOKIE_KEYS includes essential Google Gemini auth cookies', () => {
      expect(COOKIE_KEYS.includes('__Secure-1PSID')).toBeTruthy();
      expect(COOKIE_KEYS.includes('__Secure-1PSIDTS')).toBeTruthy();
      expect(COOKIE_KEYS.includes('__Secure-1PSIDCC')).toBeTruthy();
      expect(COOKIE_KEYS.includes('__Secure-1PAPISID')).toBeTruthy();
      expect(COOKIE_KEYS.includes('SID')).toBeTruthy();
      expect(COOKIE_KEYS.length).toBe(13);
    });

    test('COOKIE_ENV_MAP correctly maps all 4 primary cookies', () => {
      expect(COOKIE_ENV_MAP['__Secure-1PSID']).toBe('SECURE_1PSID');
      expect(COOKIE_ENV_MAP['__Secure-1PSIDTS']).toBe('SECURE_1PSIDTS');
      expect(COOKIE_ENV_MAP['__Secure-1PSIDCC']).toBe('SECURE_1PSIDCC');
      expect(COOKIE_ENV_MAP['__Secure-1PAPISID']).toBe('SECURE_1PAPISID');
    });

    test('Required keys and standard endpoints are defined', () => {
      expect(REQUIRED_COOKIE_KEY).toBe('__Secure-1PSID');
      expect(REQUIRED_ENV_KEY).toBe('SECURE_1PSID');
      expect(COOKIE_HEADER_NAME).toBe('X-Gemini-Cookies');
      expect(COOKIE_STORAGE_KEY).toBe('kido_gemini_cookies');
      expect(DEFAULT_SERVER_PORT).toBe(8000);
      expect(DEFAULT_SERVER_URL).toBe('http://localhost:8000');
      expect(DEFAULT_SYNC_ENDPOINT).toBe('/api/v1/settings/sync-cookies');
      expect(DEFAULT_ACTIVE_COOKIES_ENDPOINT).toBe('/api/v1/settings/active-cookies');
      expect(DEFAULT_ENV_STATUS_ENDPOINT).toBe('/api/v1/settings/env-status');
      expect(DEFAULT_DOWNLOAD_EXTENSION_ENDPOINT).toBe('/api/v1/settings/download-extension');
      expect(EXTENSION_VERSION).toBe('1.2.4');
      expect(GEMINI_EVENT_TYPES.SYNC_REQUEST).toBe('GEMINI_SYNC_REQUEST');
      expect(GEMINI_EVENT_TYPES.SYNC_RESPONSE).toBe('GEMINI_SYNC_RESPONSE');
      expect(DEFAULT_AI_ENDPOINTS.includes('/api/v1/posts')).toBeTruthy();
    });
  });

  describe('Server Helper Functions', () => {
    test('extractCookiesFromHeader handles URL-encoded JSON', () => {
      const payload = {
        '__Secure-1PSID': 'psid-test-123',
        '__Secure-1PSIDTS': 'psidts-test-456',
      };
      const headerVal = encodeURIComponent(JSON.stringify(payload));
      const extracted = extractCookiesFromHeader(headerVal);

      expect(extracted).toEqual(payload);
    });

    test('extractCookiesFromHeader handles raw JSON strings', () => {
      const payload = {
        '__Secure-1PSID': 'raw-psid-789',
      };
      const headerVal = JSON.stringify(payload);
      const extracted = extractCookiesFromHeader(headerVal);

      expect(extracted).toEqual(payload);
    });

    test('extractCookiesFromHeader returns null for invalid inputs', () => {
      expect(extractCookiesFromHeader(null)).toBe(null);
      expect(extractCookiesFromHeader(undefined)).toBe(null);
      expect(extractCookiesFromHeader('')).toBe(null);
      expect(extractCookiesFromHeader('   ')).toBe(null);
      expect(extractCookiesFromHeader('not-json')).toBe(null);
      expect(extractCookiesFromHeader('[1, 2, 3]')).toBe(null);
      expect(extractCookiesFromHeader('12345')).toBe(null);
    });

    test('validateRequiredCookies validates primary cookie requirement', () => {
      const validCookies = {
        '__Secure-1PSID': 'psid-val-123',
        '__Secure-1PSIDTS': 'ts-val',
      };
      const resValid = validateRequiredCookies(validCookies);
      expect(resValid.valid).toBe(true);
      expect(resValid.hasRequiredCookie).toBe(true);
      expect(resValid.missingKey).toBe(undefined);
      expect(resValid.cookieCount).toBe(2);

      const invalidCookies = {
        '__Secure-1PSIDTS': 'only-ts',
      };
      const resInvalid = validateRequiredCookies(invalidCookies);
      expect(resInvalid.valid).toBe(false);
      expect(resInvalid.hasRequiredCookie).toBe(false);
      expect(resInvalid.missingKey).toBe('__Secure-1PSID');

      const emptyValCookies = {
        '__Secure-1PSID': '   ',
      };
      const resEmpty = validateRequiredCookies(emptyValCookies);
      expect(resEmpty.valid).toBe(false);

      expect(validateRequiredCookies(null).valid).toBe(false);
      expect(validateRequiredCookies(undefined).valid).toBe(false);
    });

    test('mapCookiesToEnv maps cookies to uppercase environment keys', () => {
      const raw = {
        '__Secure-1PSID': 'psid-value',
        '__Secure-1PSIDTS': 'psidts-value',
        '__Secure-1PAPISID': 'papisid-value',
        unrelated_cookie: 'ignore-me',
      };
      const mapped = mapCookiesToEnv(raw);

      expect(mapped.SECURE_1PSID).toBe('psid-value');
      expect(mapped.SECURE_1PSIDTS).toBe('psidts-value');
      expect(mapped.SECURE_1PAPISID).toBe('papisid-value');
      expect(mapped.SECURE_1PSIDCC).toBeUndefined();
      expect(mapped.unrelated_cookie).toBeUndefined();
    });

    test('syncCookiesToEnvironment updates target env dictionary', () => {
      const targetEnv: Record<string, string | undefined> = {};
      const cookies = {
        '__Secure-1PSID': 'env-psid-test',
        '__Secure-1PSIDCC': 'env-psidcc-test',
      };

      const result = syncCookiesToEnvironment(cookies, targetEnv);
      expect(result.count).toBe(2);
      expect(result.updatedKeys.includes('SECURE_1PSID')).toBeTruthy();
      expect(result.updatedKeys.includes('SECURE_1PSIDCC')).toBeTruthy();
      expect(targetEnv.SECURE_1PSID).toBe('env-psid-test');
      expect(targetEnv.SECURE_1PSIDCC).toBe('env-psidcc-test');
    });

    test('computeCrc32 matches standard IEEE 802.3 CRC-32 test vector', () => {
      // Test vector "123456789" => 0xcbf43926 (3421780262)
      const testBuf = Buffer.from('123456789', 'utf8');
      const crc = computeCrc32(testBuf);
      expect(crc).toBe(0xcbf43926);
    });

    test('createZipBuffer packages entries into valid ZIP format', () => {
      const entries = [
        { name: 'hello.txt', data: 'Hello World!' },
        { name: 'sub/test.json', data: JSON.stringify({ ok: true }) },
      ];

      const zipBuf = createZipBuffer(entries);
      expect(Buffer.isBuffer(zipBuf)).toBeTruthy();
      expect(zipBuf.length > 50).toBeTruthy();

      // Check ZIP Local Header signature PK\x03\x04
      expect(zipBuf[0]).toBe(0x50);
      expect(zipBuf[1]).toBe(0x4b);
      expect(zipBuf[2]).toBe(0x03);
      expect(zipBuf[3]).toBe(0x04);
    });

    test('createExtensionZipBuffer packages extension files from disk', () => {
      const extDir = path.resolve(__dirname, 'extension');
      expect(fs.existsSync(extDir), 'src/extension directory must exist').toBeTruthy();

      const zipBuffer = createExtensionZipBuffer(extDir);
      expect(Buffer.isBuffer(zipBuffer)).toBeTruthy();
      expect(zipBuffer.length > 1000, 'Zip buffer must contain all extension files').toBeTruthy();

      // Check ZIP End of Central Directory signature PK\x05\x06 near end of buffer
      const eocdIndex = zipBuffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      expect(eocdIndex > 0, 'Must have valid EOCD marker').toBeTruthy();
    });

    test('createHonoCookieSyncMiddleware extracts cookies and sets context without mutating process.env by default', async () => {
      const originalEnvValue = process.env.SECURE_1PSID;
      delete process.env.SECURE_1PSID;

      const middleware = createHonoCookieSyncMiddleware(); // default autoSyncEnv = false
      const store: Record<string, unknown> = {};
      const mockContext = {
        req: {
          header: (name: string) => {
            if (name === COOKIE_HEADER_NAME) {
              return encodeURIComponent(JSON.stringify({ '__Secure-1PSID': 'hono-psid' }));
            }
            return undefined;
          },
        },
        set: (key: string, value: unknown) => {
          store[key] = value;
        },
      };

      let nextCalled = false;
      await middleware(mockContext, async () => {
        nextCalled = true;
      });

      expect(nextCalled).toBe(true);
      expect(store.geminiCookies).toEqual({ '__Secure-1PSID': 'hono-psid' });
      expect(process.env.SECURE_1PSID, 'Default middleware must not mutate global process.env').toBe(undefined);

      if (originalEnvValue !== undefined) {
        process.env.SECURE_1PSID = originalEnvValue;
      }
    });
  });

  describe('Client Helper Functions & Error Detection', () => {
    test('isAuthOrCookieExpiredError identifies HTTP 401 and 403 as auth errors', () => {
      expect(isAuthOrCookieExpiredError(401)).toBe(true);
      expect(isAuthOrCookieExpiredError(403)).toBe(true);
    });

    test('isAuthOrCookieExpiredError detects Vietnamese and English cookie error patterns', () => {
      expect(isAuthOrCookieExpiredError(500, 'Lỗi cookie hết hạn phiên làm việc')).toBe(true);
      expect(isAuthOrCookieExpiredError(500, { detail: 'SNlM0e token extraction failed' })).toBe(true);
      expect(isAuthOrCookieExpiredError(400, { detail: 'Thiếu cookie __Secure-1PSID từ Extension' })).toBe(true);
      expect(isAuthOrCookieExpiredError(500, { message: 'User unauthenticated' })).toBe(true);
      expect(isAuthOrCookieExpiredError(502, 'Bad Gateway: token expired')).toBe(true);
      expect(isAuthOrCookieExpiredError(500, 'Yêu cầu phải có cookie Google hợp lệ')).toBe(true);

      // Non-cookie errors return false
      expect(isAuthOrCookieExpiredError(200, 'Success')).toBe(false);
      expect(isAuthOrCookieExpiredError(500, 'Internal Server Error: database connection timeout')).toBe(false);
      expect(isAuthOrCookieExpiredError(404, 'Not Found')).toBe(false);
    });

    describe('Browser Storage & Interceptor in Simulated Environment', () => {
      let storageMock: Record<string, string> = {};
      let messageListeners: Array<(event: MessageEvent) => void> = [];

      beforeEach(() => {
        storageMock = {};
        messageListeners = [];

        // Global mocks for Node test runtime
        (globalThis as unknown as { localStorage: Storage }).localStorage = {
          getItem: (key: string) => storageMock[key] ?? null,
          setItem: (key: string, value: string) => {
            storageMock[key] = String(value);
          },
          removeItem: (key: string) => {
            delete storageMock[key];
          },
          clear: () => {
            storageMock = {};
          },
          length: 0,
          key: () => null,
        };

        const globalWin = {
          localStorage: (globalThis as unknown as { localStorage: Storage }).localStorage,
          postMessage: (data: unknown) => {
            for (const listener of [...messageListeners]) {
              listener({ source: globalWin, data } as unknown as MessageEvent);
            }
          },
          addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
            if (type === 'message' && typeof listener === 'function') {
              messageListeners.push(listener as (event: MessageEvent) => void);
            }
          },
          removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
            if (type === 'message') {
              messageListeners = messageListeners.filter((l) => l !== listener);
            }
          },
          fetch: async () => new Response('ok', { status: 200 }),
        };

        (globalThis as unknown as { window: typeof globalWin }).window = globalWin;

        (globalThis as unknown as { document: { documentElement: { dataset: Record<string, string> } } }).document = {
          documentElement: {
            dataset: {},
          },
        };
      });

      afterEach(() => {
        teardownFetchInterceptor();
        delete (globalThis as unknown as { window?: unknown }).window;
        delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
        delete (globalThis as unknown as { document?: unknown }).document;
      });

      test('getStoredCookies, saveStoredCookies, and clearStoredCookies operate correctly', () => {
        expect(getStoredCookies()).toBe(null);

        const sample = {
          '__Secure-1PSID': 'storage-psid-abc',
          '__Secure-1PSIDTS': 'storage-ts-xyz',
        };

        saveStoredCookies(sample);
        expect(getStoredCookies()).toEqual(sample);

        clearStoredCookies();
        expect(getStoredCookies()).toBe(null);
      });

      test('isExtensionAvailable detects window flag and document dataset', () => {
        expect(isExtensionAvailable()).toBe(false);

        (globalThis as unknown as { window: { __GEMINI_EXTENSION_INSTALLED__?: boolean } }).window.__GEMINI_EXTENSION_INSTALLED__ = true;
        expect(isExtensionAvailable()).toBe(true);

        delete (globalThis as unknown as { window: { __GEMINI_EXTENSION_INSTALLED__?: boolean } }).window.__GEMINI_EXTENSION_INSTALLED__;
        (globalThis as unknown as { document: { documentElement: { dataset: Record<string, string> } } }).document.documentElement.dataset.geminiExtensionInstalled = 'true';
        expect(isExtensionAvailable()).toBe(true);
      });

      test('pingExtension resolves when extension replies', async () => {
        // Mock extension background replying to ping
        window.addEventListener('message', (event) => {
          if (event.data?.type === GEMINI_EVENT_TYPES.PING_REQUEST) {
            window.postMessage({
              type: GEMINI_EVENT_TYPES.PING_RESPONSE,
              requestId: event.data.requestId,
              installed: true,
              version: '1.2.4',
            });
          }
        });

        const result = await pingExtension({ timeoutMs: 500 });
        expect(result.installed).toBe(true);
        expect(result.version).toBe('1.2.4');
        expect(getExtensionVersion()).toBe('1.2.4');
      });

      test('requestCookieSyncFromExtension resolves with cookies on extension response', async () => {
        const mockCookies = {
          '__Secure-1PSID': 'fresh-extension-psid',
          '__Secure-1PSIDTS': 'fresh-extension-ts',
        };

        let capturedTargetUrl: string | undefined;

        // Mock extension background responding to sync
        window.addEventListener('message', (event) => {
          if (event.data?.type === GEMINI_EVENT_TYPES.SYNC_REQUEST) {
            capturedTargetUrl = event.data.targetUrl;
            window.postMessage({
              type: GEMINI_EVENT_TYPES.SYNC_RESPONSE,
              requestId: event.data.requestId,
              payload: {
                ok: true,
                cookies: mockCookies,
                message: 'Đồng bộ thành công!',
              },
            });
          }
        });

        const synced = await requestCookieSyncFromExtension({
          timeoutMs: 500,
          targetUrl: 'https://staging-app.example.com',
        });
        expect(synced).toEqual(mockCookies);
        expect(getStoredCookies()).toEqual(mockCookies);
        expect(isExtensionAvailable()).toBe(true);
        expect(capturedTargetUrl).toBe('https://staging-app.example.com');
      });

      test('setupFetchInterceptor injects X-Gemini-Cookies header on requests', async () => {
        saveStoredCookies({
          '__Secure-1PSID': 'interceptor-psid',
        });

        let capturedHeaders: Headers | null = null;
        window.fetch = Object.assign(
          async (_input: RequestInfo | URL, init?: RequestInit) => {
            capturedHeaders = new Headers(init?.headers);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
          { preconnect: () => {} }
        );

        const teardown = setupFetchInterceptor();

        await window.fetch('/api/v1/posts/generate', { method: 'POST' });

        expect(capturedHeaders).toBeTruthy();
        if (!capturedHeaders) throw new Error('Expected capturedHeaders');
        const headerVal = (capturedHeaders as Headers).get(COOKIE_HEADER_NAME);
        expect(headerVal).toBeTruthy();
        if (!headerVal) throw new Error('Expected X-Gemini-Cookies header');
        expect(extractCookiesFromHeader(headerVal)).toEqual({
          '__Secure-1PSID': 'interceptor-psid',
        });

        teardown();
      });

      test('setupFetchInterceptor recovers seamlessly on 401 AI endpoint error', async () => {
        saveStoredCookies({
          '__Secure-1PSID': 'old-expired-psid',
        });

        const freshCookies = {
          '__Secure-1PSID': 'brand-new-fresh-psid',
        };

        // Simulate extension answering sync request
        window.addEventListener('message', (event) => {
          if (event.data?.type === GEMINI_EVENT_TYPES.SYNC_REQUEST) {
            window.postMessage({
              type: GEMINI_EVENT_TYPES.SYNC_RESPONSE,
              requestId: event.data.requestId,
              payload: {
                ok: true,
                cookies: freshCookies,
              },
            });
          }
        });

        let attemptCount = 0;
        let lastHeader: string | null = null;

        window.fetch = Object.assign(
          async (_input: RequestInfo | URL, init?: RequestInit) => {
            attemptCount++;
            lastHeader = new Headers(init?.headers).get(COOKIE_HEADER_NAME);

            if (attemptCount === 1) {
              return new Response(JSON.stringify({ detail: 'Token expired / Cookie hết hạn' }), {
                status: 401,
              });
            }

            return new Response(JSON.stringify({ status: 'generated_image_success' }), {
              status: 200,
            });
          },
          { preconnect: () => {} }
        );

        let syncSuccessCookies: Record<string, string> | null = null;
        const teardown = setupFetchInterceptor({
          aiEndpoints: ['/api/v1/posts'],
          onSyncSuccess: (cookies) => {
            syncSuccessCookies = cookies;
          },
        });

        const res = await window.fetch('/api/v1/posts', { method: 'POST' });
        expect(res.status).toBe(200);
        expect(attemptCount, 'Should have retried the request after refreshing cookies').toBe(2);
        expect(syncSuccessCookies as Record<string, string> | null).toEqual(freshCookies);

        // Header on second attempt should be updated with new cookie
        expect(lastHeader).toBeTruthy();
        if (!lastHeader) throw new Error('Expected lastHeader on retry');
        expect(extractCookiesFromHeader(lastHeader)).toEqual(freshCookies);

        teardown();
      });
    });
  });
});
