import { describe, it, test, expect } from 'bun:test';
import {
  haversineDistance,
  haversineDistanceMeters,
  estimateRoadDistance,
  estimateTravelTimeMinutes,
  VIETNAM_AIRPORTS,
  AIRPORT_FIXED_ROUTES,
  getAirportByCode,
  getFixedRouteById,
  findMatchingAirportRoute,
  calculateFare,
  createRouteQuote,
  isNightTime,
  isPeakHour,
  calculateDepositAmount,
  getOsrmRoute,
  RideBookingInputSchema,
  RouteQuoteSchema,
} from './index';

describe('@kido/geocoding-routing Package Test Suite', () => {
  // Test 1: Haversine distance & curvature estimation
  it('1. Calculates Haversine distance and estimates road distance with curvature factor', () => {
    // Noi Bai Airport to Hoan Kiem Lake
    const noiBai = { lat: 21.2212, lon: 105.8072 };
    const hoanKiem = { lat: 21.0285, lon: 105.8542 };

    const directKm = haversineDistance(noiBai, hoanKiem);
    const directMeters = haversineDistanceMeters(noiBai, hoanKiem);

    expect(directKm > 20 && directKm < 25, `Expected directKm ~21-23km, got ${directKm}`).toBeTruthy();
    expect(directMeters).toBe(Math.round(directKm * 1000));

    // Road distance with default 1.3 factor
    const roadKm = estimateRoadDistance(noiBai, hoanKiem);
    expect(roadKm > directKm, 'Road distance must be greater than straight-line distance').toBeTruthy();
    expect(roadKm >= directKm * 1.25 && roadKm <= directKm * 1.35, 'Road distance within curvature factor range').toBeTruthy();

    // Travel time estimate
    const travelMinutes = estimateTravelTimeMinutes(roadKm);
    expect(travelMinutes >= 30 && travelMinutes <= 60, `Expected 30-60 mins, got ${travelMinutes}`).toBeTruthy();
  });

  // Test 2: Vietnam airport hubs lookup and fixed routes
  it('2. Correctly loads Vietnam airport hubs and validates fixed routes', () => {
    expect(VIETNAM_AIRPORTS.length >= 7, 'Must have at least 7 major airports').toBeTruthy();

    const han = getAirportByCode('HAN');
    expect(han, 'Should find Noi Bai Airport HAN').toBeTruthy();
    expect(han?.city).toBe('Hà Nội');

    const sgn = getAirportByCode('sgn'); // Case-insensitive
    expect(sgn, 'Should find Tan Son Nhat Airport SGN').toBeTruthy();
    expect(sgn?.city).toBe('TP. Hồ Chí Minh');

    const hanRoute = getFixedRouteById('HAN-HN-CENTER');
    expect(hanRoute, 'Should find HAN-HN-CENTER fixed route').toBeTruthy();
    expect(hanRoute?.fares.SEDAN_4).toBe(220000);
    expect(hanRoute?.fares.SUV_7).toBe(260000);
    expect(hanRoute?.fares.VIP_CARNIVAL).toBe(450000);

    // Matching route helper
    const matched = findMatchingAirportRoute(
      { lat: 21.2212, lon: 105.8072 }, // at Noi Bai
      { lat: 21.0285, lon: 105.8542 }  // at Hoan Kiem
    );
    expect(matched, 'Should match fixed route for HAN -> Hoan Kiem').toBeTruthy();
    expect(matched?.id).toBe('HAN-HN-CENTER');
  });

  // Test 3: Airport fixed route fare calculation with night & deposit logic
  it('3. Calculates airport fixed route fare, vehicle surcharge, and deposits', () => {
    // Daytime Sedan 4c
    const quote4c = calculateFare({
      distanceKm: 30,
      airportRouteId: 'HAN-HN-CENTER',
      vehicleType: 'SEDAN_4',
      pickupTime: '14:00',
    });
    expect(quote4c.isFixedAirportRoute).toBe(true);
    expect(quote4c.totalFare).toBe(220000);
    expect(quote4c.depositAmount).toBe(100000);

    // SUV 7c at 23:30 (Night surcharge +50k)
    const quote7cNight = calculateFare({
      distanceKm: 30,
      airportRouteId: 'HAN-HN-CENTER',
      vehicleType: 'SUV_7',
      pickupTime: '23:30',
    });
    expect(quote7cNight.isFixedAirportRoute).toBe(true);
    expect(quote7cNight.baseFare).toBe(260000);
    expect(quote7cNight.nightSurcharge).toBe(50000);
    expect(quote7cNight.totalFare).toBe(310000); // 260k + 50k
    expect(quote7cNight.depositAmount).toBe(200000); // >= 300k deposit is 200k

    // VIP Carnival
    const quoteVip = calculateFare({
      distanceKm: 30,
      airportRouteId: 'HAN-HN-CENTER',
      vehicleType: 'VIP_CARNIVAL',
      pickupTime: '10:00',
    });
    expect(quoteVip.totalFare).toBe(450000);
  });

  // Test 4: Tiered km distance fare calculation (1-5km, 6-30km, >30km discount)
  it('4. Computes tiered km distance fares with long-distance 15% discount', () => {
    // 10km Sedan 4c: 5km * 14000 + 5km * 12000 = 70000 + 60000 = 130000
    const fare10km = calculateFare({
      distanceKm: 10,
      vehicleType: 'SEDAN_4',
      pickupTime: '12:00',
    });
    expect(fare10km.isFixedAirportRoute).toBe(false);
    expect(fare10km.distanceFare).toBe(130000);
    expect(fare10km.totalFare).toBe(130000);
    expect(fare10km.tieredCharges.length).toBe(2);

    // 50km Long-distance: 5km * 14k + 25km * 12k + 20km * (12k * 0.85 = 10.2k)
    // 70,000 + 300,000 + 204,000 = 574,000
    const fare50km = calculateFare({
      distanceKm: 50,
      vehicleType: 'SEDAN_4',
      pickupTime: '12:00',
    });
    expect(fare50km.distanceFare).toBe(574000);
    expect(fare50km.totalFare).toBe(574000);
    expect(fare50km.tieredCharges.length).toBe(3);
    expect(fare50km.tieredCharges[2].ratePerKm).toBe(10200);
  });

  // Test 5: Round trip discount and peak hours surcharge
  it('5. Handles 20% round trip discount and morning peak hour surcharge', () => {
    // Morning rush hour: 08:15 (peak surcharge +30k)
    expect(isPeakHour('08:15')).toBe(true);
    expect(isPeakHour('12:00')).toBe(false);
    expect(isPeakHour('17:45')).toBe(true);
    expect(isNightTime('23:00')).toBe(true);
    expect(isNightTime('03:30')).toBe(true);
    expect(isNightTime('09:00')).toBe(false);

    // Round trip 20km each way (total 40km) with morning peak hour
    const rtFare = calculateFare({
      distanceKm: 20,
      isRoundTrip: true,
      vehicleType: 'SEDAN_4',
      pickupTime: '08:00',
    });
    // 40km total: 5km * 14k + 25km * 12k + 10km * 10.2k = 70k + 300k + 102k = 472,000
    // Vehicle: 4c multiplier 1.0
    // Peak surcharge: +30,000
    // Subtotal before discount: 472k + 30k = 502k
    // Round trip discount: 20% of 472,000 = 94,400
    // Total fare: 502,000 - 94,400 = 407,600 -> rounded to 408,000
    expect(rtFare.roundTripDiscount > 0, 'Round trip discount must be applied').toBeTruthy();
    expect(rtFare.peakSurcharge).toBe(30000);
    expect(rtFare.totalFare).toBe(408000);
  });

  // Test 6: OSRM Client and graceful fallback to Haversine
  it('6. OSRM routing works with mock fetch and gracefully falls back to Haversine on error', async () => {
    // Test 6a: Successful OSRM mock response
    const mockSuccessFetch = Object.assign(
      async () => {
        return {
          ok: true,
          json: async () => ({
            code: 'Ok',
            routes: [{ distance: 30000, duration: 2400 }],
          }),
        } as any;
      },
      { preconnect: () => {} }
    );

    const resSuccess = await getOsrmRoute(
      { lat: 21.0, lon: 105.8 },
      { lat: 21.2, lon: 105.8 },
      { fetchFn: mockSuccessFetch }
    );
    expect(resSuccess.isFallback).toBe(false);
    expect(resSuccess.source).toBe('osrm');
    expect(resSuccess.distanceKm).toBe(30);
    expect(resSuccess.durationMinutes).toBe(40);

    // Test 6b: Network failure triggers graceful Haversine fallback
    const mockFailingFetch = Object.assign(
      async () => {
        throw new Error('Network timeout');
      },
      { preconnect: () => {} }
    );

    const resFallback = await getOsrmRoute(
      { lat: 21.0, lon: 105.8 },
      { lat: 21.2, lon: 105.8 },
      { fetchFn: mockFailingFetch }
    );
    expect(resFallback.isFallback).toBe(true);
    expect(resFallback.source).toBe('haversine_fallback');
    expect(resFallback.distanceKm > 20, 'Fallback calculates distance via Haversine').toBeTruthy();
    expect(resFallback.durationMinutes > 0, 'Fallback calculates duration').toBeTruthy();
  });

  // Test 7: Zod Schemas Validation
  it('7. Zod schemas validate ride booking input and route quotes', () => {
    const validBooking = {
      customerName: 'Nguyễn Văn An',
      customerPhone: '0988123456',
      customerEmail: 'an.nguyen@vietride.vn',
      pickupAddress: '22 Hàng Buồm, Hoàn Kiếm, Hà Nội',
      dropoffAddress: 'Sân bay Quốc tế Nội Bài T2',
      vehicleType: 'SEDAN_4' as const,
      pickupTime: '2026-10-05T08:30',
      isRoundTrip: false,
      flightNumber: 'VN123',
    };

    const parsed = RideBookingInputSchema.safeParse(validBooking);
    expect(parsed.success).toBe(true);

    // Invalid phone number test
    const invalidPhone = { ...validBooking, customerPhone: '123' };
    const parsedInvalid = RideBookingInputSchema.safeParse(invalidPhone);
    expect(parsedInvalid.success).toBe(false);

    // Route quote creation helper
    const quote = createRouteQuote({
      pickupAddress: validBooking.pickupAddress,
      dropoffAddress: validBooking.dropoffAddress,
      distanceKm: 30,
      durationMinutes: 45,
      vehicleType: 'SEDAN_4',
      pickupTime: validBooking.pickupTime,
    });
    const quoteParsed = RouteQuoteSchema.safeParse(quote);
    expect(quoteParsed.success).toBe(true);
    expect(quote.totalFare > 0).toBe(true);
  });
});
