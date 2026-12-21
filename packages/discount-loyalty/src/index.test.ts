import { describe, it, expect } from 'bun:test';
import {
  VoucherSchema,
  LoyaltyAccountSchema,
  MemberTierSchema,
  DiscountResultSchema,
  VoucherEngine,
  calculateVoucherDiscount,
  validateVoucher,
  LoyaltyEngine,
  determineMemberTier,
  calculatePointsToEarn,
  calculateRedeemDiscount,
  processLoyaltyTransaction,
  DEFAULT_LOYALTY_CONFIG,
} from './index';

describe('@kido/discount-loyalty test suite', () => {
  describe('Voucher & Coupon Engine', () => {
    it('should calculate percentage discount with max discount cap (20% max 50k)', () => {
      const voucher = VoucherSchema.parse({
        id: 'vouch-1',
        code: 'SALE20',
        name: 'Giảm 20% tối đa 50k',
        type: 'PERCENTAGE',
        value: 20, // 20%
        maxDiscountAmount: 50_000, // max 50k cap
        minOrderValue: 100_000,
      });

      // Case A: 200,000đ order -> 20% = 40,000đ (under cap)
      const resA = calculateVoucherDiscount(voucher, {
        items: [{ id: 'item-1', name: 'Burger', price: 100_000, quantity: 2 }],
      });

      expect(resA.isValid).toBe(true);
      expect(resA.subtotal).toBe(200_000);
      expect(resA.discountAmount).toBe(40_000);
      expect(resA.finalTotal).toBe(160_000);

      // Case B: 500,000đ order -> 20% = 100,000đ -> capped at 50,000đ
      const resB = calculateVoucherDiscount(voucher, {
        items: [{ id: 'item-1', name: 'Party Set', price: 500_000, quantity: 1 }],
      });

      expect(resB.isValid).toBe(true);
      expect(resB.subtotal).toBe(500_000);
      expect(resB.discountAmount).toBe(50_000);
      expect(resB.finalTotal).toBe(450_000);
    });

    it('should calculate fixed cash discount with minimum order value (-30k for order from 200k)', () => {
      const voucher = VoucherSchema.parse({
        id: 'vouch-2',
        code: 'MINUS30K',
        name: 'Giảm 30k cho đơn từ 200k',
        type: 'FIXED_AMOUNT',
        value: 30_000,
        minOrderValue: 200_000,
      });

      // Under minimum order value (150k < 200k) -> Invalid
      const resUnder = calculateVoucherDiscount(voucher, {
        items: [{ id: 'item-1', name: 'Combo 1', price: 150_000, quantity: 1 }],
      });
      expect(resUnder.isValid).toBe(false);
      expect(resUnder.discountAmount).toBe(0);
      expect(resUnder.finalTotal).toBe(150_000);
      expect(resUnder.reason ?? '').toMatch(/minimum order value/i);

      // Meets minimum order value (250k >= 200k) -> Valid
      const resValid = calculateVoucherDiscount(voucher, {
        items: [{ id: 'item-1', name: 'Combo 2', price: 250_000, quantity: 1 }],
      });
      expect(resValid.isValid).toBe(true);
      expect(resValid.discountAmount).toBe(30_000);
      expect(resValid.finalTotal).toBe(220_000);
    });

    it('should validate conditions: date validity, usage limit, category filtering, and member tier', () => {
      const now = new Date('2026-09-30T12:00:00Z');

      // 1. Expired voucher
      const expiredVoucher = VoucherSchema.parse({
        id: 'vouch-exp',
        code: 'EXPIRED',
        name: 'Hết hạn',
        type: 'FIXED_AMOUNT',
        value: 10_000,
        validTo: new Date('2026-09-01T00:00:00Z'),
      });
      const resExpired = validateVoucher(expiredVoucher, {
        items: [{ id: 'i1', price: 100_000, quantity: 1 }],
        currentDate: now,
      });
      expect(resExpired.isValid).toBe(false);
      expect(resExpired.reason ?? '').toMatch(/expired/i);

      // 2. Usage limit reached
      const limitVoucher = VoucherSchema.parse({
        id: 'vouch-lim',
        code: 'LIMITED',
        name: 'Hết lượt',
        type: 'FIXED_AMOUNT',
        value: 10_000,
        usageLimit: 10,
        usedCount: 10,
      });
      const resLimit = validateVoucher(limitVoucher, {
        items: [{ id: 'i1', price: 100_000, quantity: 1 }],
        currentDate: now,
      });
      expect(resLimit.isValid).toBe(false);
      expect(resLimit.reason ?? '').toMatch(/usage limit reached/i);

      // 3. Category restriction
      const foodVoucher = VoucherSchema.parse({
        id: 'vouch-food',
        code: 'FOODONLY',
        name: 'Chỉ áp dụng đồ ăn',
        type: 'PERCENTAGE',
        value: 50,
        applicableCategories: ['CATEGORY_FOOD'],
      });

      // Cart with only DRINK items -> invalid
      const resDrink = calculateVoucherDiscount(foodVoucher, {
        items: [{ id: 'drink-1', price: 50_000, quantity: 2, categoryId: 'CATEGORY_DRINK' }],
      });
      expect(resDrink.isValid).toBe(false);

      // Cart with 1 FOOD (100k) and 1 DRINK (50k) -> 50% discount applies ONLY to FOOD
      const resMixed = calculateVoucherDiscount(foodVoucher, {
        items: [
          { id: 'food-1', price: 100_000, quantity: 1, categoryId: 'CATEGORY_FOOD' },
          { id: 'drink-1', price: 50_000, quantity: 1, categoryId: 'CATEGORY_DRINK' },
        ],
      });
      expect(resMixed.isValid).toBe(true);
      expect(resMixed.subtotal).toBe(150_000);
      expect(resMixed.eligibleAmount).toBe(100_000); // only food
      expect(resMixed.discountAmount).toBe(50_000); // 50% of 100k
      expect(resMixed.finalTotal).toBe(100_000);

      // 4. Minimum tier requirement
      const vipVoucher = VoucherSchema.parse({
        id: 'vouch-vip',
        code: 'VIPGOLD',
        name: 'Chỉ cho GOLD',
        type: 'FIXED_AMOUNT',
        value: 50_000,
        minTier: 'GOLD',
      });

      const resBronze = validateVoucher(vipVoucher, {
        items: [{ id: 'i1', price: 200_000, quantity: 1 }],
        userTier: 'BRONZE',
      });
      expect(resBronze.isValid).toBe(false);
      expect(resBronze.reason ?? '').toMatch(/minimum tier GOLD/i);

      const resGold = validateVoucher(vipVoucher, {
        items: [{ id: 'i1', price: 200_000, quantity: 1 }],
        userTier: 'GOLD',
      });
      expect(resGold.isValid).toBe(true);
    });

    it('should support VoucherEngine manager class and normalize voucher codes', () => {
      const engine = new VoucherEngine([
        {
          id: 'v1',
          code: 'welcome',
          name: 'Welcome New User',
          type: 'FIXED_AMOUNT',
          value: 20_000,
        },
      ]);

      // Code normalized to uppercase
      expect(engine.getVoucher('WELCOME')).toBeTruthy();
      expect(engine.getVoucher('welcome')).toBeTruthy();

      const result = engine.applyVoucherCode('  welcome  ', {
        items: [{ id: 'i1', price: 50_000, quantity: 1 }],
      });
      expect(result.isValid).toBe(true);
      expect(result.discountAmount).toBe(20_000);
      expect(result.finalTotal).toBe(30_000);
    });
  });

  describe('Loyalty Points & Membership Tier Engine', () => {
    it('should calculate earn points based on earn rate (10k = 1 pt) and tier multipliers', () => {
      // BRONZE (multiplier 1.0x) -> 100,000đ = 10 points
      const bronzePts = calculatePointsToEarn(100_000, 'BRONZE');
      expect(bronzePts).toBe(10);

      // SILVER (multiplier 1.2x) -> 100,000đ = 10 * 1.2 = 12 points
      const silverPts = calculatePointsToEarn(100_000, 'SILVER');
      expect(silverPts).toBe(12);

      // GOLD (multiplier 1.5x) -> 100,000đ = 10 * 1.5 = 15 points
      const goldPts = calculatePointsToEarn(100_000, 'GOLD');
      expect(goldPts).toBe(15);

      // DIAMOND (multiplier 2.0x) -> 100,000đ = 10 * 2.0 = 20 points
      const diamondPts = calculatePointsToEarn(100_000, 'DIAMOND');
      expect(diamondPts).toBe(20);
    });

    it('should calculate point redemption (1 pt = 1,000đ) and enforce caps', () => {
      const account = LoyaltyAccountSchema.parse({
        userId: 'user-123',
        balance: 100, // 100 points
      });

      // Order 200,000đ. Redeem 50 points = 50,000đ (<= 50% cap = 100k)
      const res = calculateRedeemDiscount(account, 50, 200_000);
      expect(res.success).toBe(true);
      expect(res.pointsRedeemed).toBe(50);
      expect(res.discountAmount).toBe(50_000);
      expect(res.remainingBalance).toBe(50);

      // Exceed balance check
      const resOver = calculateRedeemDiscount(account, 150, 200_000);
      expect(resOver.success).toBe(false);
      expect(resOver.reason ?? '').toMatch(/insufficient/i);

      // 50% max order value cap: Order 60,000đ -> max redeem 50% = 30,000đ (30 points)
      const resCapped = calculateRedeemDiscount(account, 50, 60_000);
      expect(resCapped.success).toBe(true);
      expect(resCapped.pointsRedeemed).toBe(30);
      expect(resCapped.discountAmount).toBe(30_000);
      expect(resCapped.remainingBalance).toBe(70);
    });

    it('should determine membership tiers accurately by cumulative spend', () => {
      expect(determineMemberTier(0)).toBe('BRONZE');
      expect(determineMemberTier(1_999_999)).toBe('BRONZE');
      expect(determineMemberTier(2_000_000)).toBe('SILVER');
      expect(determineMemberTier(4_999_999)).toBe('SILVER');
      expect(determineMemberTier(5_000_000)).toBe('GOLD');
      expect(determineMemberTier(14_999_999)).toBe('GOLD');
      expect(determineMemberTier(15_000_000)).toBe('DIAMOND');
      expect(determineMemberTier(50_000_000)).toBe('DIAMOND');
    });

    it('should process order transaction with auto-tier upgrade and accurate balances', () => {
      const loyalty = new LoyaltyEngine();
      const initialAccount = loyalty.createAccount('cust-001', 0);

      expect(initialAccount.tier).toBe('BRONZE');
      expect(initialAccount.totalSpend).toBe(0);

      // Transaction 1: Customer spends 2,500,000đ
      // At BRONZE: earns 2,500,000 / 10,000 * 1.0 = 250 points
      // New total spend = 2,500,000đ >= 2,000,000đ -> Auto upgraded to SILVER!
      const tx1 = loyalty.processOrder(initialAccount, 2_500_000);

      expect(tx1.previousTier).toBe('BRONZE');
      expect(tx1.currentTier).toBe('SILVER');
      expect(tx1.tierUpgraded).toBe(true);
      expect(tx1.pointsEarned).toBe(250);
      expect(tx1.account.balance).toBe(250);
      expect(tx1.account.totalSpend).toBe(2_500_000);

      // Transaction 2: Customer spends 3,000,000đ and redeems 50 points (50k)
      // Net spend = 2,950,000đ
      // At SILVER (1.2x): earns floor(2,950,000 / 10,000 * 1.2) = 295 * 1.2 = 354 points
      // Points balance: 250 - 50 + 354 = 554 points
      // Total spend: 2,500,000 + 2,950,000 = 5,450,000đ >= 5,000,000đ -> Auto upgraded to GOLD!
      const tx2 = loyalty.processOrder(tx1.account, 3_000_000, 50);

      expect(tx2.previousTier).toBe('SILVER');
      expect(tx2.currentTier).toBe('GOLD');
      expect(tx2.tierUpgraded).toBe(true);
      expect(tx2.pointsRedeemed).toBe(50);
      expect(tx2.pointsDiscountAmount).toBe(50_000);
      expect(tx2.pointsEarned).toBe(354);
      expect(tx2.account.balance).toBe(554);
      expect(tx2.account.totalSpend).toBe(5_450_000);
    });

    it('should validate Zod schemas with type-safety', () => {
      // Validate MemberTier
      expect(MemberTierSchema.parse('DIAMOND')).toBe('DIAMOND');
      expect(() => MemberTierSchema.parse('PLATINUM')).toThrow();

      // Validate Voucher code uppercase transform and required fields
      const parsed = VoucherSchema.parse({
        id: '1',
        code: '   promo10   ',
        name: 'Promo 10%',
        type: 'PERCENTAGE',
        value: 10,
      });
      expect(parsed.code).toBe('PROMO10');

      // Validate DiscountResult
      const discountRes = DiscountResultSchema.parse({
        isValid: true,
        voucherCode: 'PROMO10',
        discountAmount: 10000,
        finalTotal: 90000,
        subtotal: 100000,
        eligibleAmount: 100000,
      });
      expect(discountRes.finalTotal).toBe(90000);
    });
  });
});
