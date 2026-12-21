import { test, expect } from 'bun:test';
import webpush from 'web-push';
import {
  createWebPushNotifier,
  generateVAPIDKeys,
  sendWebPush,
  WebPushError,
  WebPushNotifier,
  WebPushPayload,
  WebPushPayloadSchema,
  WebPushSubscription,
  WebPushSubscriptionSchema,
} from './index';

const mockSubscription: WebPushSubscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/test-token-12345',
  keys: {
    p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM=',
    auth: 'tBHItJI5svbpez7KI4CCXg==',
  },
};

const mockVapid = {
  subject: 'mailto:admin@example.com',
  publicKey: 'test-public-key-base64',
  privateKey: 'test-private-key-base64',
};

const mockPayload: WebPushPayload = {
  title: '💰 Cơ hội mua! Gap +120 VND',
  body: 'Binance thấp hơn chợ đen 120 VND',
  icon: '/icon-192x192.png',
  url: '/markets/p2p',
  data: {
    gap: 120,
    symbol: 'USDT/VND',
  },
};

test('generateVAPIDKeys generates valid base64url public and private keys', () => {
  const keys = generateVAPIDKeys();
  expect(typeof keys.publicKey === 'string' && keys.publicKey.length > 50).toBeTruthy();
  expect(typeof keys.privateKey === 'string' && keys.privateKey.length > 20).toBeTruthy();
});

test('WebPushSubscriptionSchema validates correct subscription structure', () => {
  const valid = WebPushSubscriptionSchema.safeParse(mockSubscription);
  expect(valid.success).toBe(true);

  const invalid = WebPushSubscriptionSchema.safeParse({
    endpoint: '',
    keys: { p256dh: '' },
  });
  expect(invalid.success).toBe(false);
});

test('WebPushPayloadSchema validates and preserves custom metadata and actions', () => {
  const valid = WebPushPayloadSchema.safeParse(mockPayload);
  expect(valid.success).toBe(true);
  if (valid.success) {
    expect(valid.data.title).toBe('💰 Cơ hội mua! Gap +120 VND');
    expect(valid.data.url).toBe('/markets/p2p');
    expect(valid.data.data).toStrictEqual({ gap: 120, symbol: 'USDT/VND' });
  }
});

test('sendWebPush successfully sends notification when web-push succeeds', async () => {
  const originalSendNotification = webpush.sendNotification;
  let capturedSub: unknown;
  let capturedPayload: unknown;
  let capturedOptions: unknown;

  webpush.sendNotification = async (sub: any, payload: any, options: any) => {
    capturedSub = sub;
    capturedPayload = payload;
    capturedOptions = options;
    return {
      statusCode: 201,
      body: '',
      headers: { 'content-type': 'text/plain' },
    };
  };

  try {
    const result = await sendWebPush(mockSubscription, mockPayload, mockVapid);

    expect(result.success).toBe(true);
    expect(result.statusCode).toBe(201);
    expect(result.isExpired).toBe(false);
    expect(result.error).toBe(undefined);

    // Verify arguments passed to webpush.sendNotification
    expect(capturedSub).toStrictEqual({
      endpoint: mockSubscription.endpoint,
      keys: mockSubscription.keys,
    });
    expect(capturedPayload).toBe(JSON.stringify(mockPayload));
    expect((capturedOptions as any)?.vapidDetails).toStrictEqual({
      subject: mockVapid.subject,
      publicKey: mockVapid.publicKey,
      privateKey: mockVapid.privateKey,
    });
  } finally {
    webpush.sendNotification = originalSendNotification;
  }
});

test('sendWebPush accepts pre-serialized string payload', async () => {
  const originalSendNotification = webpush.sendNotification;
  let capturedPayload: unknown;

  webpush.sendNotification = async (_sub: any, payload: any) => {
    capturedPayload = payload;
    return { statusCode: 200, body: 'ok', headers: {} };
  };

  try {
    const rawString = JSON.stringify({ hello: 'world' });
    const result = await sendWebPush(mockSubscription, rawString, mockVapid);

    expect(result.success).toBe(true);
    expect(capturedPayload).toBe(rawString);
  } finally {
    webpush.sendNotification = originalSendNotification;
  }
});

test('sendWebPush flags isExpired: true when subscription returns HTTP 410 Gone', async () => {
  const originalSendNotification = webpush.sendNotification;

  webpush.sendNotification = async () => {
    const err = new WebPushError(
      'Received unexpected response code: 410',
      410,
      {},
      'Unregistered',
      mockSubscription.endpoint
    );
    throw err;
  };

  try {
    const result = await sendWebPush(mockSubscription, mockPayload, mockVapid);

    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(410);
    expect(result.isExpired).toBe(true);
    expect(result.error?.includes('410')).toBeTruthy();
  } finally {
    webpush.sendNotification = originalSendNotification;
  }
});

test('sendWebPush flags isExpired: true when subscription returns HTTP 404 Not Found', async () => {
  const originalSendNotification = webpush.sendNotification;

  webpush.sendNotification = async () => {
    const err = new WebPushError(
      'Received unexpected response code: 404',
      404,
      {},
      'Not Found',
      mockSubscription.endpoint
    );
    throw err;
  };

  try {
    const result = await sendWebPush(mockSubscription, mockPayload, mockVapid);

    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(404);
    expect(result.isExpired).toBe(true);
    expect(result.error?.includes('404')).toBeTruthy();
  } finally {
    webpush.sendNotification = originalSendNotification;
  }
});

test('sendWebPush flags isExpired: false on network or connection errors', async () => {
  const originalSendNotification = webpush.sendNotification;

  webpush.sendNotification = async () => {
    throw new Error('connect ECONNREFUSED 142.250.190.46:443');
  };

  try {
    const result = await sendWebPush(mockSubscription, mockPayload, mockVapid);

    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(undefined);
    expect(result.isExpired).toBe(false);
    expect(result.error?.includes('ECONNREFUSED')).toBeTruthy();
  } finally {
    webpush.sendNotification = originalSendNotification;
  }
});

test('sendWebPush flags isExpired: false on server 500 error', async () => {
  const originalSendNotification = webpush.sendNotification;

  webpush.sendNotification = async () => {
    const err = new WebPushError(
      'Internal Server Error',
      500,
      {},
      'Internal Error',
      mockSubscription.endpoint
    );
    throw err;
  };

  try {
    const result = await sendWebPush(mockSubscription, mockPayload, mockVapid);

    expect(result.success).toBe(false);
    expect(result.statusCode).toBe(500);
    expect(result.isExpired).toBe(false);
    expect(result.error?.includes('Internal Server Error')).toBeTruthy();
  } finally {
    webpush.sendNotification = originalSendNotification;
  }
});

test('sendWebPush validates invalid subscription arguments upfront', async () => {
  const invalidSub = { endpoint: '', keys: { p256dh: '', auth: '' } } as any;
  const result = await sendWebPush(invalidSub, mockPayload, mockVapid);

  expect(result.success).toBe(false);
  expect(result.isExpired).toBe(false);
  expect(result.error?.includes('Invalid push subscription')).toBeTruthy();
});

test('sendWebPush validates missing VAPID credentials upfront', async () => {
  const invalidVapid = { subject: '', publicKey: '', privateKey: '' } as any;
  const result = await sendWebPush(mockSubscription, mockPayload, invalidVapid);

  expect(result.success).toBe(false);
  expect(result.isExpired).toBe(false);
  expect(result.error?.includes('VAPID credentials missing')).toBeTruthy();
});

test('WebPushNotifier class and createWebPushNotifier helper work correctly', async () => {
  const originalSendNotification = webpush.sendNotification;

  webpush.sendNotification = async () => {
    return { statusCode: 201, body: '', headers: {} };
  };

  try {
    const notifier = createWebPushNotifier(mockVapid);
    expect(notifier instanceof WebPushNotifier).toBeTruthy();

    const result = await notifier.send(mockSubscription, mockPayload, { TTL: 3600 });
    expect(result.success).toBe(true);
    expect(result.statusCode).toBe(201);
    expect(result.isExpired).toBe(false);
  } finally {
    webpush.sendNotification = originalSendNotification;
  }
});
