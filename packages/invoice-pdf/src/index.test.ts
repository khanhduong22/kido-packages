import { describe, it, expect } from 'bun:test';
import {
  computeInvoiceTotals,
  formatCurrencyVND,
  formatDateTimeVN,
  formatDeliverySlipHtml,
  formatInvoiceHtml,
  formatThermalReceiptHtml,
  formatThermalReceiptText,
  generateVietQrFromInvoice,
  getStringDisplayWidth,
  InvoiceData,
  InvoiceDataSchema,
  LineItemSchema,
  numberToVietnameseWords,
  removeVietnameseDiacritics,
  StoreProfileSchema,
} from './index';

const mockStore = {
  name: 'Tiệm Cà Phê & FastFood KT',
  branch: 'Chi nhánh Quận 1',
  address: '123 Đường Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
  phone: '0901234567',
  hotline: '1900 6868',
  email: 'contact@ktfood.vn',
  website: 'https://ktfood.vn',
  taxCode: '0312345678',
  bankInfo: {
    bank: 'MB',
    accountNumber: '0901234567',
    accountName: 'CONG TY TNHH KT FOOD',
  },
  wifiInfo: {
    ssid: 'KT_Coffee_5G',
    password: 'uongcaphekhong',
  },
};

const mockCustomer = {
  name: 'Nguyễn Văn An',
  phone: '0988776655',
  address: '456 Lê Duẩn, Phường Bến Nghé, Quận 1, TP.HCM',
  email: 'an.nguyen@gmail.com',
  note: 'Giao giờ hành chính, gọi trước khi đến 15 phút',
};

const mockItems = [
  {
    id: 'item-1',
    name: 'Cà phê sữa đá Sài Gòn',
    quantity: 2,
    unit: 'ly',
    unitPrice: 35000,
    discount: 0,
    note: 'Ít ngọt, nhiều đá',
  },
  {
    id: 'item-2',
    name: 'Gà rán sốt cay Hàn Quốc',
    quantity: 1,
    unit: 'phần',
    unitPrice: 79000,
    discount: 5000,
    note: 'Cay vừa, thêm tương cà',
  },
];

const mockInvoice: InvoiceData = {
  id: 'HD20260930-001',
  orderCode: 'ORD-8899',
  type: 'invoice',
  createdAt: new Date('2026-09-30T10:30:00Z'),
  creatorName: 'Trần Thị Thu Ngân',
  cashier: 'Thu Ngân 01',
  tableName: 'Bàn số 05 (Lầu 1)',
  orderChannel: 'Tại quán',
  store: mockStore,
  customer: mockCustomer,
  items: mockItems,
  subtotal: 149000,
  discountAmount: 5000,
  shippingFee: 15000,
  vatRate: 8,
  vatAmount: 11520,
  totalAmount: 170520,
  amountPaid: 200000,
  changeAmount: 29480,
  paymentMethod: 'vietqr',
  paymentStatus: 'paid',
  footerMessage: 'Xin cảm ơn Quý khách & Hẹn gặp lại!',
};

describe('@kido/invoice-pdf Package Test Suite', () => {
  describe('1. Type-safe Zod Schema Validation', () => {
    it('should successfully parse valid InvoiceData', () => {
      const parsed = InvoiceDataSchema.parse(mockInvoice);
      expect(parsed.id).toBe('HD20260930-001');
      expect(parsed.items.length).toBe(2);
      expect(parsed.store.bankInfo?.bank).toBe('MB');
      expect(parsed.paymentMethod).toBe('vietqr');
    });

    it('should reject invalid store profile without name or address', () => {
      expect(() => {
        StoreProfileSchema.parse({
          name: '',
          address: '',
          phone: '',
        });
      }).toThrow();
    });

    it('should reject invalid line item with non-positive quantity', () => {
      expect(() => {
        LineItemSchema.parse({
          name: 'Trà chanh',
          quantity: 0,
          unitPrice: 20000,
        });
      }).toThrow();
    });

    it('should reject invoice with empty items list', () => {
      expect(() => {
        InvoiceDataSchema.parse({
          ...mockInvoice,
          items: [],
        });
      }).toThrow();
    });
  });

  describe('2. K80 Thermal Receipt Formatter (Text & HTML)', () => {
    it('should format clean K80 monospace plain text receipt', () => {
      const text = formatThermalReceiptText(mockInvoice, {
        paperWidth: 'k80',
        columns: 48,
        cutPaper: true,
      });

      expect(text.includes('TIỆM CÀ PHÊ & FASTFOOD KT')).toBeTruthy();
      expect(text.includes('HÓA ĐƠN BÁN HÀNG')).toBeTruthy();
      expect(text.includes('Số HĐ: HD20260930-001')).toBeTruthy();
      expect(text.includes('Cà phê sữa đá Sài Gòn')).toBeTruthy();
      expect(text.includes('Gà rán sốt cay Hàn Quốc')).toBeTruthy();
      expect(text.includes('TỔNG THANH TOÁN:')).toBeTruthy();
      expect(text.includes('170.520 đ')).toBeTruthy();
      expect(text.includes('Wifi: KT_Coffee_5G')).toBeTruthy();
      // Verify cut paper command appended
      expect(text.includes('\x1d\x56\x01')).toBeTruthy();
    });

    it('should format production-ready K80 HTML receipt with VietQR embed', () => {
      const html = formatThermalReceiptHtml(mockInvoice, {
        paperWidth: 'k80',
        includeQr: true,
      });

      expect(html.includes('<!DOCTYPE html>')).toBeTruthy();
      expect(html.includes('80mm auto')).toBeTruthy();
      expect(html.includes('border-top: 1px dashed #000;')).toBeTruthy();
      expect(html.includes('TIỆM CÀ PHÊ &amp; FASTFOOD KT')).toBeTruthy();
      expect(html.includes('HD20260930-001')).toBeTruthy();
      expect(html.includes('QUÉT MÃ VIETQR ĐỂ THANH TOÁN')).toBeTruthy();
      expect(html.includes('170.520 đ')).toBeTruthy();
    });
  });

  describe('3. K57 Compact Thermal Receipt Formatter & ASCII Diacritics', () => {
    it('should format compact K57 plain text receipt with 32 columns', () => {
      const text = formatThermalReceiptText(mockInvoice, {
        paperWidth: 'k57',
        columns: 32,
      });

      const lines = text.split('\n');
      for (const line of lines) {
        // Monospace width should not significantly exceed 32 columns
        expect(getStringDisplayWidth(line) <= 34, `Line width should be ~32 cols: "${line}"`).toBeTruthy();
      }
      expect(text.includes('170.520 đ')).toBeTruthy();
    });

    it('should strip Vietnamese diacritics when encoding is ascii_unaccented', () => {
      const text = formatThermalReceiptText(mockInvoice, {
        paperWidth: 'k80',
        encoding: 'ascii_unaccented',
      });

      // No accented characters like 'à', 'ê', 'đ', 'Đ'
      expect(!/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđĐ]/.test(text)).toBeTruthy();
      expect(text.includes('TIEM CA PHE & FASTFOOD KT')).toBeTruthy();
      expect(text.includes('HOA DON BAN HANG')).toBeTruthy();
      expect(text.includes('Ca phe sua da Sai Gon')).toBeTruthy();
    });
  });

  describe('4. Standard Invoice & Delivery Slip HTML Templates', () => {
    it('should format full standard A4 retail invoice HTML with VietQR and signatures', () => {
      const html = formatInvoiceHtml(mockInvoice, {
        paperSize: 'a4',
        showTaxCode: true,
        showSignatures: true,
        showVietQr: true,
      });

      expect(html.includes('<!DOCTYPE html>')).toBeTruthy();
      expect(html.includes('HÓA ĐƠN BÁN HÀNG')).toBeTruthy();
      expect(html.includes('0312345678')).toBeTruthy(); // MST
      expect(html.includes('Nguyễn Văn An')).toBeTruthy(); // Customer
      expect(html.includes('Cà phê sữa đá Sài Gòn')).toBeTruthy();
      expect(html.includes('Số tiền viết bằng chữ:')).toBeTruthy();
      expect(html.includes('QUÉT MÃ VIETQR THANH TOÁN')).toBeTruthy();
      expect(html.includes('Người mua hàng')).toBeTruthy();
      expect(html.includes('Người lập phiếu / Thu ngân')).toBeTruthy();
    });

    it('should format dedicated delivery slip HTML for shipper & COD', () => {
      const deliveryInvoice: InvoiceData = {
        ...mockInvoice,
        type: 'delivery_slip',
        paymentMethod: 'cod',
        paymentStatus: 'pending',
      };

      const html = formatDeliverySlipHtml(deliveryInvoice);

      expect(html.includes('PHIẾU GIAO HÀNG')).toBeTruthy();
      expect(html.includes('TIỀN THU HỘ (COD):')).toBeTruthy();
      expect(html.includes('NGƯỜI GỬI (SENDER)')).toBeTruthy();
      expect(html.includes('NGƯỜI NHẬN (RECEIVER)')).toBeTruthy();
      expect(html.includes('0988776655')).toBeTruthy(); // Recipient phone
      expect(html.includes('Người nhận hàng')).toBeTruthy();
      expect(html.includes('Người giao hàng (Shipper)')).toBeTruthy();
    });

    it('should generate valid VietQR image URL from invoice data', () => {
      const qrUrl = generateVietQrFromInvoice(mockInvoice);
      expect(qrUrl).toBeTruthy();
      if (!qrUrl) throw new Error('Expected VietQR URL');
      expect(qrUrl.includes('img.vietqr.io')).toBeTruthy();
      expect(qrUrl.includes('0901234567')).toBeTruthy(); // Account number
      expect(qrUrl.includes('170520')).toBeTruthy(); // Amount
    });
  });

  describe('5. Vietnamese Currency & Number To Words Formatting', () => {
    it('should correctly convert numbers to Vietnamese spoken currency words', () => {
      expect(numberToVietnameseWords(0)).toBe('Không đồng chẵn');
      expect(numberToVietnameseWords(15000)).toBe('Mười lăm nghìn đồng chẵn');
      expect(numberToVietnameseWords(21000)).toBe('Hai mươi mốt nghìn đồng chẵn');
      expect(numberToVietnameseWords(105000)).toBe('Một trăm lẻ năm nghìn đồng chẵn');
      expect(numberToVietnameseWords(150000)).toBe('Một trăm năm mươi nghìn đồng chẵn');
      expect(numberToVietnameseWords(2500000)).toBe('Hai triệu năm trăm nghìn đồng chẵn');
    });

    it('should format VND currency with dots and suffix', () => {
      expect(formatCurrencyVND(0)).toBe('0 đ');
      expect(formatCurrencyVND(35000)).toBe('35.000 đ');
      expect(formatCurrencyVND(1250000)).toBe('1.250.000 đ');
    });

    it('should remove accents accurately', () => {
      expect(removeVietnameseDiacritics('Cà phê sữa đá & Bánh mì kẹp thịt')).toBe('Ca phe sua da & Banh mi kep thit');
    });

    it('should auto-compute totals when subtotal or totalAmount are not provided', () => {
      const rawData: InvoiceData = {
        ...mockInvoice,
        subtotal: undefined,
        totalAmount: undefined as any,
        vatAmount: undefined,
        discountAmount: 10000,
        shippingFee: 20000,
        vatRate: 10,
      };

      const totals = computeInvoiceTotals(rawData);
      // Items: (2 * 35000 - 0) + (1 * 79000 - 5000) = 70000 + 74000 = 144000
      expect(totals.subtotal).toBe(144000);
      expect(totals.discountAmount).toBe(10000);
      // Taxable: 144000 - 10000 = 134000
      // VAT 10%: 13400
      expect(totals.vatAmount).toBe(13400);
      expect(totals.shippingFee).toBe(20000);
      // Total: 134000 + 13400 + 20000 = 167400
      expect(totals.totalAmount).toBe(167400);
    });
  });
});
