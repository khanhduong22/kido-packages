import { test, describe, expect } from 'bun:test';
import {
  detectCardBrand,
  formatCardNumber,
  formatExpiry,
  checkLuhn,
  validateCardInput,
  createAirwallexPaymentIntent,
  AirwallexClient,
  formatAirwallexAmount,
  verifyAirwallexWebhookSignature,
  parseAirwallexWebhook,
  AIRWALLEX_SUPPORTED_CURRENCIES,
  AIRWALLEX_SUPPORTED_METHODS,
  AIRWALLEX_SANDBOX_CARDS,
} from './index';

describe('@kido/payment-airwallex Suite', () => {
  test('Brand detection detects major card schemes', () => {
    expect(detectCardBrand('4111 1111 1111 1111')).toBe('visa');
    expect(detectCardBrand('5500 0000 0000 0004')).toBe('mastercard');
    expect(detectCardBrand('3782 822463 10005')).toBe('amex');
    expect(detectCardBrand('3530 1113 3330 0000')).toBe('jcb');
    expect(detectCardBrand('6011 0000 0000 0000')).toBe('discover');
    expect(detectCardBrand('')).toBe('unknown');
  });

  test('Format card number spaces correctly', () => {
    expect(formatCardNumber('4111111111111111')).toBe('4111 1111 1111 1111');
    expect(formatCardNumber('378282246310005')).toBe('3782 822463 10005');
  });

  test('Format expiry spaces MM / YY', () => {
    expect(formatExpiry('1228')).toBe('12 / 28');
    expect(formatExpiry('05')).toBe('05');
  });

  test('Luhn algorithm validates properly', () => {
    expect(checkLuhn('4111111111111111')).toBe(true);
    expect(checkLuhn('4111111111111112')).toBe(false);
    expect(checkLuhn('')).toBe(false);
  });

  test('validateCardInput reports errors and passes on good cards', () => {
    const invalid = validateCardInput({
      name: '',
      cardNumber: '',
      expMonth: '99',
      expYear: '20',
      cvc: '1',
    });
    expect(invalid.isValid).toBe(false);
    expect(invalid.errors.name).toBeTruthy();
    expect(invalid.errors.cardNumber).toBeTruthy();
    expect(invalid.errors.expiry).toBeTruthy();
    expect(invalid.errors.cvc).toBeTruthy();

    const valid = validateCardInput({
      name: 'John Doe',
      cardNumber: '4111 1111 1111 1111',
      expMonth: '12',
      expYear: '2028',
      cvc: '123',
    });
    expect(valid.isValid).toBe(true);
    expect(valid.brand).toBe('visa');
  });

  test('Intent creation in mock mode', async () => {
    const intent = await createAirwallexPaymentIntent({
      amount: 49.99,
      currency: 'USD',
      merchantOrderId: 'ord_12345',
      customerEmail: 'test@example.com',
      customerName: 'Test Customer',
    });

    expect(intent.id.startsWith('int_mock_')).toBe(true);
    expect(intent.amount).toBe(49.99);
    expect(intent.currency).toBe('USD');
    expect(intent.merchantOrderId).toBe('ord_12345');
    expect(intent.clientSecret.startsWith('cs_mock_')).toBe(true);
  });

  test('AirwallexClient wrapper', async () => {
    const client = new AirwallexClient('mock_key');
    const intent = await client.createPaymentIntent({
      amount: 18.0,
      currency: 'USD',
      merchantOrderId: 'ord_client_test',
    });
    expect(intent.amount).toBe(18.0);
    expect(intent.merchantOrderId).toBe('ord_client_test');
  });

  test('Currency formatting handles standard and zero-decimal currencies', () => {
    expect(formatAirwallexAmount(24.99, 'USD')).toBe('$24.99');
    expect(formatAirwallexAmount(3000, 'JPY')).toBe('¥3,000');
  });

  test('Webhook signature validation and parsing', () => {
    const secret = 'whsec_test_secret_123';
    const payload = JSON.stringify({
      id: 'evt_123',
      name: 'payment_intent.succeeded',
      accountId: 'acct_123',
      data: { object: { id: 'int_123', amount: 50.0 } },
      createdAt: new Date().toISOString(),
    });

    // Compute valid signature
    const validSignature = new Bun.CryptoHasher('sha256', secret).update(payload).digest('hex');

    expect(verifyAirwallexWebhookSignature(payload, validSignature, secret)).toBe(true);
    expect(verifyAirwallexWebhookSignature(payload, 'bad_sig', secret)).toBe(false);

    const parseResult = parseAirwallexWebhook(payload, validSignature, secret);
    expect(parseResult.isValid).toBe(true);
    expect(parseResult.event?.name).toBe('payment_intent.succeeded');
  });

  test('Metadata constants check', () => {
    expect(AIRWALLEX_SUPPORTED_CURRENCIES.includes('USD')).toBe(true);
    expect(AIRWALLEX_SUPPORTED_METHODS.includes('applepay')).toBe(true);
    expect(AIRWALLEX_SUPPORTED_METHODS.includes('card')).toBe(true);
    expect(AIRWALLEX_SANDBOX_CARDS.length >= 4).toBe(true);
  });
});
