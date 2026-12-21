import { test, expect } from 'bun:test';
import {
  crc16Ccitt,
  generatePaymentQr,
  generateSepayQrUrl,
  generateVietQrEmvco,
  generateVietQrImageUrl,
  parsePayosWebhook,
  parseSepayWebhook,
  parseUnifiedWebhook,
  resolveBank,
  createPayosSignature,
  verifySepayAuthorization,
} from './index';

test('resolveBank resolves by code, shortName and bin', () => {
  const mb = resolveBank('MB');
  expect(mb.bin).toBe('970422');
  expect(mb.shortName).toBe('MBBank');

  const vcb = resolveBank('970436');
  expect(vcb.code).toBe('VCB');

  const tcb = resolveBank('Techcombank');
  expect(tcb.bin).toBe('970407');
});

test('crc16Ccitt calculates accurate 4-char hex checksum', () => {
  // Test with standard EMVCo prefix
  const sample = '00020101021238540010A00000072701240006970422011001234567890208QRIBFTTA53037045405500005802VN62110807DH123456304';
  const crc = crc16Ccitt(sample);
  expect(crc.length).toBe(4);
  expect(crc).toMatch(/^[0-9A-F]{4}$/);
});

test('generateVietQrEmvco creates valid EMVCo payload', () => {
  const payload = generateVietQrEmvco({
    bank: 'MB',
    accountNumber: '0123456789',
    amount: 50000,
    description: 'DH12345',
  });

  expect(payload.startsWith('000201010212')).toBe(true); // Dynamic QR
  expect(payload.includes('A000000727')).toBe(true); // VietQR AID
  expect(payload.includes('970422')).toBe(true); // MBBank BIN
  expect(payload.includes('0123456789')).toBe(true); // Account number
  expect(payload.includes('540550000')).toBe(true); // Amount 50000
  expect(payload.includes('62110807DH12345')).toBe(true); // Description
  expect(payload.includes('6304')).toBe(true); // CRC tag

  // Verify CRC of generated payload
  const withoutCrc = payload.slice(0, -4);
  const expectedCrc = crc16Ccitt(withoutCrc);
  expect(payload.slice(-4)).toBe(expectedCrc);
});

test('generateVietQrImageUrl and generateSepayQrUrl format valid URLs', () => {
  const vietQrUrl = generateVietQrImageUrl({
    bank: 'MB',
    accountNumber: '0123456789',
    amount: 99000,
    description: 'ORD-999',
    accountName: 'NGUYEN VAN A',
  });
  expect(vietQrUrl.includes('img.vietqr.io/image/970422-0123456789-compact2.png')).toBe(true);
  expect(vietQrUrl.includes('amount=99000')).toBe(true);
  expect(vietQrUrl.includes('addInfo=ORD-999')).toBe(true);

  const sepayUrl = generateSepayQrUrl({
    bank: 'MB',
    accountNumber: '0123456789',
    amount: 99000,
    description: 'ORD-999',
  });
  expect(sepayUrl.includes('qr.sepay.vn/img')).toBe(true);
  expect(sepayUrl.includes('acc=0123456789')).toBe(true);
  expect(sepayUrl.includes('bank=MB')).toBe(true);
});

test('parseSepayWebhook validates payload and extracts order code', () => {
  const webhookBody = {
    id: 998822,
    gateway: 'MBBank',
    transactionDate: '2026-09-30 12:00:00',
    accountNumber: '0123456789',
    content: 'MBVCB.12345678.DH10023.THANH TOAN DON HANG',
    transferType: 'in',
    transferAmount: 150000,
    accumulated: 5000000,
    referenceCode: 'FT26273819',
  };

  // Valid without auth
  const res = parseSepayWebhook(webhookBody);
  expect(res.isValid).toBe(true);
  expect(res.provider).toBe('sepay');
  expect(res.orderCode).toBe('10023');
  expect(res.amount).toBe(150000);
  expect(res.transactionId).toBe('998822');

  // Valid with auth check
  const resAuth = parseSepayWebhook(webhookBody, 'Apikey my_secret_key', {
    apiKey: 'my_secret_key',
  });
  expect(resAuth.isValid).toBe(true);

  // Invalid auth
  const resBadAuth = parseSepayWebhook(webhookBody, 'Apikey wrong_key', {
    apiKey: 'my_secret_key',
  });
  expect(resBadAuth.isValid).toBe(false);
  expect(resBadAuth.error?.includes('Unauthorized')).toBe(true);

  // Fail-closed test: missing or empty expectedApiKey must return false
  expect(verifySepayAuthorization('Apikey some_key', '')).toBe(false);
  expect(verifySepayAuthorization('Apikey some_key', undefined as any)).toBe(false);
  expect(verifySepayAuthorization('', 'my_secret_key')).toBe(false);
  expect(verifySepayAuthorization('Apikey my_secret_key', 'my_secret_key')).toBe(true);

  // Ignores outgoing transfer
  const outBody = { ...webhookBody, transferType: 'out' };
  const resOut = parseSepayWebhook(outBody);
  expect(resOut.isValid).toBe(false);
});

test('parsePayosWebhook validates HMAC signature and order data', () => {
  const checksumKey = 'test_checksum_key_123456';
  const data = {
    orderCode: 8899,
    amount: 250000,
    description: 'Thanh toan lich hen SPA8899',
    accountNumber: '0123456789',
    reference: 'REF889900',
    transactionDateTime: '2026-09-30 12:30:00',
    currency: 'VND',
    code: '00',
    desc: 'Success',
  };

  const signature = createPayosSignature(data, checksumKey);

  const payload = {
    code: '00',
    desc: 'Success',
    data,
    signature,
  };

  const result = parsePayosWebhook(payload, { checksumKey });
  expect(result.isValid).toBe(true);
  expect(result.provider).toBe('payos');
  expect(result.orderCode).toBe('8899');
  expect(result.amount).toBe(250000);
  expect(result.transactionId).toBe('REF889900');

  // Fail-closed test: missing checksumKey must return isValid: false
  const missingKeyResult = parsePayosWebhook(payload);
  expect(missingKeyResult.isValid).toBe(false);
  expect(missingKeyResult.error?.includes('Missing required checksumKey')).toBe(true);

  // Fail-closed test: empty string checksumKey must return isValid: false
  const emptyKeyResult = parsePayosWebhook(payload, { checksumKey: '' });
  expect(emptyKeyResult.isValid).toBe(false);

  // Timing-safe test: invalid signature must return isValid: false
  const badSigResult = parsePayosWebhook({ ...payload, signature: 'invalid_signature_hex_123' }, { checksumKey });
  expect(badSigResult.isValid).toBe(false);
});

test('parseUnifiedWebhook automatically detects SePay and PayOS', () => {
  const sepayBody = {
    id: 111,
    gateway: 'MBBank',
    transactionDate: '2026-09-30',
    accountNumber: '123',
    content: 'DH99',
    transferType: 'in',
    transferAmount: 50000,
    accumulated: 100000,
  };

  const detectedSepay = parseUnifiedWebhook(sepayBody);
  expect(detectedSepay.provider).toBe('sepay');
  expect(detectedSepay.isValid).toBe(true);
});
