import { test, expect } from 'bun:test';
import {
  AhaMoveAdapter,
  CalculateShippingInputSchema,
  CoordinatesSchema,
  DEFAULT_SHIPPING_RULE,
  GHTKAdapter,
  GrabExpressAdapter,
  STANDARD_DELIVERY_SLOTS,
  calculateHaversineDistance,
  calculateShippingFee,
  getAllCarrierQuotes,
  getAvailableDeliverySlots,
  isWithinRadius,
  validateDeliverySlot,
} from './index';

// Coordinates for testing in Ho Chi Minh City
const STORE_COORDS = { latitude: 10.7951, longitude: 106.7218 }; // Landmark 81, Binh Thanh
const CUSTOMER_NEAR = { latitude: 10.7995, longitude: 106.7180 }; // ~0.65 km (under 2km)
const CUSTOMER_DISTANT = { latitude: 10.7725, longitude: 106.6980 }; // Ben Thanh Market (~3.53 km)
const CUSTOMER_FAR = { latitude: 10.8500, longitude: 106.7700 }; // Thu Duc (~8.0 km)

test('Haversine distance calculator - accurate distance calculation and zero distance test', () => {
  // Test same point
  const zeroDist = calculateHaversineDistance(STORE_COORDS, STORE_COORDS);
  expect(zeroDist).toBe(0);

  // Test Landmark 81 to Ben Thanh Market (~3.53 km)
  const dist = calculateHaversineDistance(STORE_COORDS, CUSTOMER_DISTANT);
  expect(dist).toBeGreaterThanOrEqual(3.4);
  expect(dist).toBeLessThanOrEqual(3.7);

  // Test with lat/lng alias keys
  const aliasDist = calculateHaversineDistance(
    { lat: 10.7951, lng: 106.7218 },
    { lat: 10.7725, lng: 106.6980 }
  );
  expect(aliasDist).toBe(dist);

  // Test isWithinRadius
  expect(isWithinRadius(STORE_COORDS, CUSTOMER_NEAR, 2)).toBe(true);
  expect(isWithinRadius(STORE_COORDS, CUSTOMER_FAR, 5)).toBe(false);
});

test('Haversine distance calculator - validates coordinates and rejects invalid lat/lng', () => {
  // Invalid latitude (> 90)
  expect(() => {
    CoordinatesSchema.parse({ latitude: 95.0, longitude: 106.7 });
  }).toThrow();

  // Invalid longitude (< -180)
  expect(() => {
    CoordinatesSchema.parse({ latitude: 10.0, longitude: -185.0 });
  }).toThrow();

  // Missing latitude or longitude
  expect(() => {
    CoordinatesSchema.parse({ latitude: 10.0 });
  }).toThrow();
});

test('Tiered Shipping Pricing Engine - base distance and extra km calculation', () => {
  // Within base distance (<= 2km)
  const nearQuote = calculateShippingFee({
    origin: STORE_COORDS,
    destination: CUSTOMER_NEAR,
    orderTotal: 150000,
    isPeakHour: false,
    isRainy: false,
    isNight: false,
  });

  expect(nearQuote.distanceKm <= 2).toBe(true);
  expect(nearQuote.fee).toBe(15000); // 15,000 VND base fee
  expect(nearQuote.breakdown.distanceFee).toBe(0);
  expect(nearQuote.breakdown.isFreeShipping).toBe(false);

  // Beyond base distance: Landmark 81 to Ben Thanh Market (~3.53 km)
  // Distance: 3.53 km -> extra distance = 1.53 km.
  // Ceil extra distance: 2 km -> extra fee = 2 * 5,000 = 10,000 VND.
  // Total = 15,000 + 10,000 = 25,000 VND.
  const distantQuote = calculateShippingFee({
    origin: STORE_COORDS,
    destination: CUSTOMER_DISTANT,
    orderTotal: 200000,
    isPeakHour: false,
    isRainy: false,
    isNight: false,
  });

  expect(distantQuote.fee).toBe(25000);
  expect(distantQuote.breakdown.baseFee).toBe(15000);
  expect(distantQuote.breakdown.distanceFee).toBe(10000);
});

test('Tiered Shipping Pricing Engine - free shipping threshold logic', () => {
  // Order below threshold (350,000 < 500,000)
  const paidQuote = calculateShippingFee({
    origin: STORE_COORDS,
    destination: CUSTOMER_DISTANT,
    orderTotal: 350000,
    isPeakHour: false,
    isRainy: false,
    isNight: false,
  });
  expect(paidQuote.fee).toBe(25000);
  expect(paidQuote.breakdown.isFreeShipping).toBe(false);
  expect(paidQuote.breakdown.discount).toBe(0);

  // Order above threshold (550,000 >= 500,000)
  const freeQuote = calculateShippingFee({
    origin: STORE_COORDS,
    destination: CUSTOMER_DISTANT,
    orderTotal: 550000,
    isPeakHour: false,
    isRainy: false,
    isNight: false,
  });
  expect(freeQuote.fee).toBe(0);
  expect(freeQuote.breakdown.isFreeShipping).toBe(true);
  expect(freeQuote.breakdown.discount).toBe(25000);
});

test('Tiered Shipping Pricing Engine - surcharges for peak hour, rain, and night delivery', () => {
  // Base delivery without surcharge: 25,000 VND for CUSTOMER_DISTANT
  // 1. Peak hour surcharge: multiplier 1.2 (+20%) -> +5,000 VND
  const peakQuote = calculateShippingFee({
    origin: STORE_COORDS,
    destination: CUSTOMER_DISTANT,
    orderTotal: 100000,
    isPeakHour: true,
    isRainy: false,
    isNight: false,
  });
  expect(peakQuote.breakdown.surcharges.peakHour).toBe(5000);
  expect(peakQuote.fee).toBe(30000);

  // 2. Rainy weather surcharge: multiplier 1.25 (+25% of 25,000 = 6,250) + 5,000 flat = 11,250 VND
  const rainQuote = calculateShippingFee({
    origin: STORE_COORDS,
    destination: CUSTOMER_DISTANT,
    orderTotal: 100000,
    isPeakHour: false,
    isRainy: true,
    isNight: false,
  });
  expect(rainQuote.breakdown.surcharges.rain).toBe(11250);
  expect(rainQuote.fee).toBe(25000 + 11250);

  // 3. Night delivery surcharge: multiplier 1.3 (+30% of 25,000 = 7,500) + 10,000 flat = 17,500 VND
  const nightQuote = calculateShippingFee({
    origin: STORE_COORDS,
    destination: CUSTOMER_DISTANT,
    orderTotal: 100000,
    isPeakHour: false,
    isRainy: false,
    isNight: true,
  });
  expect(nightQuote.breakdown.surcharges.night).toBe(17500);
  expect(nightQuote.fee).toBe(25000 + 17500);

  // 4. Combined surcharges with slot surcharge
  const combinedQuote = calculateShippingFee({
    origin: STORE_COORDS,
    destination: CUSTOMER_DISTANT,
    orderTotal: 100000,
    isPeakHour: true,
    isRainy: true,
    isNight: false,
    slotType: 'EXPRESS_1H_2H', // +10,000 VND slot surcharge
  });
  expect(combinedQuote.breakdown.surcharges.slot).toBe(10000);
  expect(combinedQuote.fee).toBe(25000 + 5000 + 11250 + 10000);
});

test('Tiered Shipping Pricing Engine - max delivery distance validation', () => {
  // Coordinate in Hanoi (~1140 km from HCMC)
  const HANOI_COORDS = { latitude: 21.0285, longitude: 105.8542 };

  expect(() => {
    calculateShippingFee({
      origin: STORE_COORDS,
      destination: HANOI_COORDS,
      orderTotal: 100000,
    });
  }).toThrow(/vượt quá giới hạn tối đa/);
});

test('Delivery Slot Validator - validates express, morning, afternoon, evening slots', () => {
  // Test 1: Express 1h-2h at 14:00 today (during store hours) -> Valid
  const orderTime1400 = new Date('2026-09-30T14:00:00+07:00');
  const expressRes = validateDeliverySlot('EXPRESS_1H_2H', {
    orderTime: orderTime1400,
    targetDate: orderTime1400,
  });
  expect(expressRes.isValid).toBe(true);
  expect(expressRes.estimatedDeliveryWindow).toBeTruthy();

  // Test 2: Express 1h-2h at 23:00 today (outside store hours) -> Invalid
  const orderTime2300 = new Date('2026-09-30T23:00:00+07:00');
  const lateExpressRes = validateDeliverySlot('EXPRESS_1H_2H', {
    orderTime: orderTime2300,
    targetDate: orderTime2300,
  });
  expect(lateExpressRes.isValid).toBe(false);
  expect(lateExpressRes.reason?.includes('Đã quá giờ nhận đơn hỏa tốc')).toBe(true);

  // Test 3: Morning slot (cutoff 10:30) evaluated at 11:00 am same day -> Invalid
  const orderTime1100 = new Date('2026-09-30T11:00:00+07:00');
  const morningExpiredRes = validateDeliverySlot('MORNING', {
    orderTime: orderTime1100,
    targetDate: orderTime1100,
  });
  expect(morningExpiredRes.isValid).toBe(false);
  expect(morningExpiredRes.reason?.includes('Đã qua thời gian nhận đơn')).toBe(true);

  // Test 4: Morning slot evaluated at 09:00 am same day -> Valid
  const orderTime0900 = new Date('2026-09-30T09:00:00+07:00');
  const morningValidRes = validateDeliverySlot('MORNING', {
    orderTime: orderTime0900,
    targetDate: orderTime0900,
  });
  expect(morningValidRes.isValid).toBe(true);

  // Test 5: Morning slot for next day -> Valid even if ordered at 22:00
  const tomorrow = new Date('2026-10-01T10:00:00+07:00');
  const futureRes = validateDeliverySlot('MORNING', {
    orderTime: orderTime2300,
    targetDate: tomorrow,
  });
  expect(futureRes.isValid).toBe(true);

  // Test 6: Past date -> Invalid
  const yesterday = new Date('2026-09-29T10:00:00+07:00');
  const pastRes = validateDeliverySlot('AFTERNOON', {
    orderTime: orderTime0900,
    targetDate: yesterday,
  });
  expect(pastRes.isValid).toBe(false);
  expect(pastRes.reason?.includes('quá khứ')).toBe(true);

  // Test 7: getAvailableDeliverySlots returns array of available slots
  const available = getAvailableDeliverySlots({ orderTime: orderTime1400 });
  expect(Array.isArray(available)).toBe(true);
  expect(available.length > 0).toBe(true);
  expect(available.some((s) => s.id === 'AFTERNOON')).toBe(true);
  expect(available.some((s) => s.id === 'EVENING')).toBe(true);
});

test('Carrier Mock Adapters - calculates quotes for AhaMove, GrabExpress, and GHTK', async () => {
  const input = {
    origin: STORE_COORDS,
    destination: CUSTOMER_DISTANT, // ~3.53 km
    orderTotal: 200000,
    isPeakHour: false,
    isRainy: false,
  };

  // AhaMove: 3km = 16,000, +1km (ceil of 0.53km) * 5,500 = 21,500 VND
  const ahaMove = new AhaMoveAdapter();
  const ahaQuote = await ahaMove.getQuote(input);
  expect(ahaQuote.carrierId).toBe('ahamove');
  expect(ahaQuote.fee).toBe(21500);
  expect(ahaQuote.estimatedMinutes.min > 0).toBe(true);

  // AhaMove with rain surge (+20% of 21,500 = 4,300 -> 25,800 VND)
  const ahaRainQuote = await ahaMove.getQuote({ ...input, isRainy: true });
  expect(ahaRainQuote.fee).toBe(21500 + 4300);

  // GrabExpress: 2km = 15,000, +2km (ceil of 1.53km) * 5,000 = 25,000 VND
  const grab = new GrabExpressAdapter();
  const grabQuote = await grab.getQuote(input);
  expect(grabQuote.carrierId).toBe('grabexpress');
  expect(grabQuote.fee).toBe(25000);

  // GrabExpress with peak hour surge (+25% of 25,000 = 6,250 -> 31,250 VND)
  const grabPeakQuote = await grab.getQuote({ ...input, isPeakHour: true });
  expect(grabPeakQuote.fee).toBe(31250);

  // GHTK: 5km flat = 22,000 VND (3.53 km is under 5km)
  const ghtk = new GHTKAdapter();
  const ghtkQuote = await ghtk.getQuote(input);
  expect(ghtkQuote.carrierId).toBe('ghtk');
  expect(ghtkQuote.fee).toBe(22000);

  // getAllCarrierQuotes returns quotes from all 3 carriers sorted by price
  const allQuotes = await getAllCarrierQuotes(input);
  expect(allQuotes.length).toBe(3);
  expect(allQuotes[0].fee <= allQuotes[1].fee).toBe(true);
  expect(allQuotes[1].fee <= allQuotes[2].fee).toBe(true);
});

test('Zod Schemas - validates CalculateShippingInput and defaults', () => {
  const parsed = CalculateShippingInputSchema.parse({
    origin: { lat: 10.7951, lng: 106.7218 },
    destination: { lat: 10.7725, lng: 106.6980 },
  });

  expect(parsed.origin.latitude).toBe(10.7951);
  expect(parsed.origin.longitude).toBe(106.7218);
  expect(parsed.orderTotal).toBe(0); // default
});
