import { describe, it, expect } from 'bun:test';
import {
  InvoiceSeriesSchema,
  InvoiceNumberSchema,
  SellerSchema,
  BuyerSchema,
  InvoiceSchema,
  calculateLineItem,
  calculateVatRateSummaries,
  calculateInvoiceTax,
  numberToVietnameseWords,
  formatInvoiceNumber,
  validateInvoiceSeries,
  generateTaxAuthorityQRPayload,
  parseTaxAuthorityQRPayload,
  generateTaxAuthorityLookupUrl,
  generateMockTaxAuthorityCode,
  buildInvoiceXml,
  canonicalizeXml,
  computeXmlDigest,
  signInvoiceXml,
  verifyInvoiceXmlSignature,
  generateSelfSignedCert,
  MockEInvoiceAdapter,
  VNPTInvoiceAdapter,
  ViettelSInvoiceAdapter,
  MisaMeInvoiceAdapter,
  type IssueInvoiceInput,
} from './index';

describe('@kido/einvoice-vn Package Suite', () => {
  // -------------------------------------------------------------
  // 1. Zod Schemas & Types Validation
  // -------------------------------------------------------------
  describe('Zod Schemas & Types (TT78 / ND123)', () => {
    it('1. should validate valid invoice series (TT78) and reject invalid format', () => {
      // Valid series
      expect(validateInvoiceSeries('C26TKT')).toBe(true);
      expect(validateInvoiceSeries('K26TKT')).toBe(true);
      expect(validateInvoiceSeries('C26MKT')).toBe(true);
      expect(validateInvoiceSeries('C26NAA')).toBe(true);

      // Invalid series
      expect(validateInvoiceSeries('X26TKT')).toBe(false); // Invalid first char
      expect(validateInvoiceSeries('C26XKT')).toBe(false); // Invalid type char 'X'
      expect(validateInvoiceSeries('C26T')).toBe(false);   // Too short
      expect(validateInvoiceSeries('C26TKT1')).toBe(false); // Too long
    });

    it('2. should format and validate 8-digit invoice numbers', () => {
      expect(formatInvoiceNumber(1)).toBe('00000001');
      expect(formatInvoiceNumber('15')).toBe('00000015');
      expect(formatInvoiceNumber('00000123')).toBe('00000123');
      expect(formatInvoiceNumber(99999999)).toBe('99999999');

      expect(() => InvoiceNumberSchema.parse('100000000')).toThrow(); // > 8 digits
      expect(() => InvoiceNumberSchema.parse('ABC')).toThrow();       // Non-digit
    });

    it('3. should validate Seller and Buyer schemas correctly', () => {
      // Valid 10-digit MST
      const validSeller = SellerSchema.parse({
        sellerTaxCode: '0109876543',
        sellerName: 'CÔNG TY TNHH CÔNG NGHỆ KHÁNH TÂM',
        sellerAddress: '123 Đường Công Nghệ, Quận 1, TP. Hồ Chí Minh',
        sellerEmail: 'tax@khanhtam.vn',
      });
      expect(validSeller.sellerTaxCode).toBe('0109876543');

      // Valid 13-digit MST (chi nhánh)
      const validBranch = SellerSchema.parse({
        sellerTaxCode: '0109876543-001',
        sellerName: 'CHI NHÁNH CÔNG TY KHÁNH TÂM',
        sellerAddress: 'Hà Nội',
      });
      expect(validBranch.sellerTaxCode).toBe('0109876543-001');

      // Invalid MST
      expect(() =>
        SellerSchema.parse({
          sellerTaxCode: '123',
          sellerName: 'Test',
          sellerAddress: 'Test',
        })).toThrow();

      // Valid Buyer
      const validBuyer = BuyerSchema.parse({
        buyerName: 'Nguyễn Văn An',
        buyerTaxCode: '0312345678',
        buyerEmail: 'an.nguyen@example.com',
      });
      expect(validBuyer.buyerName).toBe('Nguyễn Văn An');
    });
  });

  // -------------------------------------------------------------
  // 2. Tax Calculator & Number-to-Words
  // -------------------------------------------------------------
  describe('Tax Calculator & Accounting Rules', () => {
    it('4. should calculate line items and single 10% VAT accurately', () => {
      const line = calculateLineItem({
        itemName: 'Phần mềm Bán hàng POS',
        quantity: 2,
        unitPrice: 500000,
        vatRate: '10%',
      });

      expect(line.amount).toBe(1000000);
      expect(line.vatAmount).toBe(100000);
      expect(line.unit).toBe('Cái');
    });

    it('5. should handle discounts on line items (percentage and amount)', () => {
      const lineWithPercentDiscount = calculateLineItem({
        itemName: 'Dịch vụ Cloud Server',
        quantity: 1,
        unitPrice: 1000000,
        discountRate: 10, // 10%
        vatRate: '10%',
      });
      expect(lineWithPercentDiscount.amount).toBe(900000);
      expect(lineWithPercentDiscount.discountAmount).toBe(100000);
      expect(lineWithPercentDiscount.vatAmount).toBe(90000);

      const lineWithFixedDiscount = calculateLineItem({
        itemName: 'Dịch vụ Tên miền',
        quantity: 1,
        unitPrice: 200000,
        discountAmount: 50000,
        vatRate: '8%',
      });
      expect(lineWithFixedDiscount.amount).toBe(150000);
      expect(lineWithFixedDiscount.vatAmount).toBe(12000); // 8% of 150000
    });

    it('6. should separate multiple VAT rate groups (0%, 5%, 8%, 10%, KCT) and calculate totals', () => {
      const rawItems = [
        { itemName: 'Phần mềm kế toán (KCT)', quantity: 1, unitPrice: 2000000, vatRate: 'KCT' as const },
        { itemName: 'Dịch vụ xuất khẩu (0%)', quantity: 1, unitPrice: 1000000, vatRate: '0%' as const },
        { itemName: 'Nông sản sơ chế (5%)', quantity: 2, unitPrice: 100000, vatRate: '5%' as const }, // 200,000 -> 10,000 VAT
        { itemName: 'Vật tư CNTT (8%)', quantity: 1, unitPrice: 500000, vatRate: '8%' as const },      // 500,000 -> 40,000 VAT
        { itemName: 'Dịch vụ tư vấn (10%)', quantity: 1, unitPrice: 1000000, vatRate: '10%' as const }, // 1,000,000 -> 100,000 VAT
      ];

      const { items, taxSummary } = calculateInvoiceTax(rawItems);

      expect(items.length).toBe(5);
      expect(taxSummary.totalUntaxedAmount).toBe(4700000);
      expect(taxSummary.totalVatAmount).toBe(150000); // 0 + 0 + 10000 + 40000 + 100000
      expect(taxSummary.totalAmount).toBe(4850000);

      // Verify VAT rate summaries group
      const kctGroup = taxSummary.vatSummaries.find((v) => v.vatRate === 'KCT');
      expect(kctGroup?.taxableAmount).toBe(2000000);
      expect(kctGroup?.vatAmount).toBe(0);

      const vat8Group = taxSummary.vatSummaries.find((v) => v.vatRate === '8%');
      expect(vat8Group?.taxableAmount).toBe(500000);
      expect(vat8Group?.vatAmount).toBe(40000);

      const vat10Group = taxSummary.vatSummaries.find((v) => v.vatRate === '10%');
      expect(vat10Group?.taxableAmount).toBe(1000000);
      expect(vat10Group?.vatAmount).toBe(100000);
    });

    it('7. should convert money amount to Vietnamese words correctly', () => {
      expect(numberToVietnameseWords(0)).toBe('Không đồng chẵn.');
      expect(numberToVietnameseWords(1000000)).toBe('Một triệu đồng chẵn.');
      expect(numberToVietnameseWords(1234567)).toBe('Một triệu hai trăm ba mươi tư nghìn năm trăm sáu mươi bảy đồng chẵn.');
      expect(numberToVietnameseWords(105000)).toBe('Một trăm lẻ năm nghìn đồng chẵn.');
      expect(numberToVietnameseWords(21000000)).toBe('Hai mươi mốt triệu đồng chẵn.');
      expect(numberToVietnameseWords(15)).toBe('Mười lăm đồng chẵn.');
      expect(numberToVietnameseWords(1000000005)).toBe('Một tỷ không trăm lẻ năm đồng chẵn.');
      expect(numberToVietnameseWords(-500000)).toBe('Âm Năm trăm nghìn đồng chẵn.');
    });
  });

  // -------------------------------------------------------------
  // 3. Tax Authority QR Code & URL
  // -------------------------------------------------------------
  describe('Tax Authority QR Code & Lookup URL', () => {
    it('8. should generate and parse standard TT78 QR pipe-delimited payload', () => {
      const mockTaxCode = generateMockTaxAuthorityCode(2026);
      expect(mockTaxCode.length).toBe(34);
      expect(mockTaxCode.startsWith('0026')).toBe(true);

      const qrInput = {
        sellerTaxCode: '0109876543',
        invoiceSeries: 'C26TKT',
        invoiceNumber: 1,
        issuedDate: '2026-09-30',
        totalAmount: 1100000,
        vatAmount: 100000,
        taxAuthorityCode: mockTaxCode,
        lookupCode: 'TRACUU8899',
      };

      const payload = generateTaxAuthorityQRPayload(qrInput);
      expect(payload).toBe(`0109876543|C26TKT|00000001|2026-09-30|1100000|100000|${mockTaxCode}|TRACUU8899`);

      // Parse payload
      const parsed = parseTaxAuthorityQRPayload(payload);
      expect(parsed).toBeTruthy();
      if (!parsed) throw new Error('Expected parsed QR payload');
      expect(parsed.sellerTaxCode).toBe('0109876543');
      expect(parsed.invoiceSeries).toBe('C26TKT');
      expect(parsed.invoiceNumber).toBe('00000001');
      expect(parsed.issuedDate).toBe('2026-09-30');
      expect(parsed.totalAmount).toBe(1100000);
      expect(parsed.vatAmount).toBe(100000);
      expect(parsed.taxAuthorityCode).toBe(mockTaxCode);
      expect(parsed.lookupCode).toBe('TRACUU8899');
    });

    it('9. should generate and parse direct lookup URL', () => {
      const qrInput = {
        sellerTaxCode: '0109876543',
        invoiceSeries: 'C26TKT',
        invoiceNumber: '00000042',
        issuedDate: '2026-09-30',
        totalAmount: 540000,
        vatAmount: 40000,
        taxAuthorityCode: '0026A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5',
        lookupCode: 'CODE123',
      };

      const url = generateTaxAuthorityLookupUrl(qrInput, 'https://einvoice.khanhtam.vn');
      expect(url.includes('https://einvoice.khanhtam.vn/tra-cuu')).toBeTruthy();
      expect(url.includes('mst=0109876543')).toBeTruthy();
      expect(url.includes('kh=C26TKT')).toBeTruthy();
      expect(url.includes('shd=00000042')).toBeTruthy();

      // Parse URL
      const parsed = parseTaxAuthorityQRPayload(url);
      expect(parsed).toBeTruthy();
      if (!parsed) throw new Error('Expected parsed lookup URL');
      expect(parsed.sellerTaxCode).toBe('0109876543');
      expect(parsed.invoiceSeries).toBe('C26TKT');
      expect(parsed.invoiceNumber).toBe('00000042');
      expect(parsed.totalAmount).toBe(540000);
    });
  });

  // -------------------------------------------------------------
  // 4. W3C XMLDSig Signing & Verification
  // -------------------------------------------------------------
  describe('W3C XMLDSig Signing & Verification', () => {
    it('10. should build valid Circular 78 XML document from Invoice data', () => {
      const sampleInvoice = {
        invoiceType: 1 as const,
        invoiceSeries: 'C26TKT',
        invoiceNumber: '00000001',
        issuedDate: '2026-09-30',
        currency: 'VND',
        exchangeRate: 1,
        paymentMethod: 'TM/CK',
        status: 'SIGNED' as const,
        seller: {
          sellerTaxCode: '0109876543',
          sellerName: 'CÔNG TY TNHH CÔNG NGHỆ KHÁNH TÂM',
          sellerAddress: '123 Đường Công Nghệ, Quận 1, TP. HCM',
        },
        buyer: {
          buyerName: 'Công ty Cổ phần Alpha',
          buyerTaxCode: '0312345678',
        },
        items: [
          {
            lineNumber: 1,
            itemType: 1 as const,
            itemName: 'Gói Dịch vụ Phần mềm',
            unit: 'Gói',
            quantity: 1,
            unitPrice: 1000000,
            vatRate: '10%' as const,
            amount: 1000000,
            vatAmount: 100000,
          },
        ],
        taxSummary: {
          vatSummaries: [{ vatRate: '10%' as const, taxableAmount: 1000000, vatAmount: 100000 }],
          totalUntaxedAmount: 1000000,
          totalDiscountAmount: 0,
          totalVatAmount: 100000,
          totalAmount: 1100000,
          amountInWords: 'Một triệu một trăm nghìn đồng chẵn.',
        },
      };

      const xml = buildInvoiceXml(sampleInvoice, 'data-invoice-test');
      expect(xml.includes('<HDon>')).toBeTruthy();
      expect(xml.includes('<DLHDon Id="data-invoice-test">')).toBeTruthy();
      expect(xml.includes('<KHHDon>C26TKT</KHHDon>')).toBeTruthy();
      expect(xml.includes('<SHDon>00000001</SHDon>')).toBeTruthy();
      expect(xml.includes('<MST>0109876543</MST>')).toBeTruthy();
      expect(xml.includes('<TgTTTBSo>1100000</TgTTTBSo>')).toBeTruthy();
    });

    it('11. should sign XML document using RSA-SHA256 enveloped signature and verify it', () => {
      const keys = generateSelfSignedCert({ commonName: 'KT Test Certificate' });
      expect(keys.privateKeyPem.includes('BEGIN PRIVATE KEY')).toBeTruthy();
      expect(keys.certificatePem.includes('BEGIN CERTIFICATE')).toBeTruthy();

      const rawXml = `<HDon>
  <DLHDon Id="data-test">
    <TTChung>
      <KHHDon>C26TKT</KHHDon>
      <SHDon>00000001</SHDon>
    </TTChung>
    <TToan>
      <TgTTTBSo>1000000</TgTTTBSo>
    </TToan>
  </DLHDon>
</HDon>`;

      const signResult = signInvoiceXml({
        xml: rawXml,
        privateKeyPem: keys.privateKeyPem,
        certificatePem: keys.certificatePem,
        elementId: 'data-test',
      });

      expect(signResult.signedXml.includes('<ds:Signature')).toBeTruthy();
      expect(signResult.signedXml.includes('<ds:DigestValue>')).toBeTruthy();
      expect(signResult.signedXml.includes('<ds:SignatureValue>')).toBeTruthy();
      expect(signResult.signedXml.includes('<ds:X509Certificate>')).toBeTruthy();

      // Verify signature
      const verifyResult = verifyInvoiceXmlSignature(signResult.signedXml);
      expect(verifyResult.valid).toBe(true);
      expect(verifyResult.digestValid).toBe(true);
      expect(verifyResult.signatureValid).toBe(true);
    });

    it('12. should detect tampering and fail verification when XML content is modified', () => {
      const keys = generateSelfSignedCert();
      const rawXml = `<HDon>
  <DLHDon Id="data-tamper">
    <TTChung>
      <KHHDon>C26TKT</KHHDon>
      <SHDon>00000001</SHDon>
    </TTChung>
    <TToan>
      <TgTTTBSo>1000000</TgTTTBSo>
    </TToan>
  </DLHDon>
</HDon>`;

      const signResult = signInvoiceXml({
        xml: rawXml,
        privateKeyPem: keys.privateKeyPem,
        certificatePem: keys.certificatePem,
        elementId: 'data-tamper',
      });

      // Tamper with data inside DLHDon
      const tamperedXml = signResult.signedXml.replace(
        '<TgTTTBSo>1000000</TgTTTBSo>',
        '<TgTTTBSo>9999999</TgTTTBSo>'
      );

      const verifyResult = verifyInvoiceXmlSignature(tamperedXml);
      expect(verifyResult.valid).toBe(false);
      expect(verifyResult.digestValid).toBe(false);
      expect(verifyResult.error?.includes('chỉnh sửa')).toBeTruthy();
    });
  });

  // -------------------------------------------------------------
  // 5. Adapters (Mock, VNPT, Viettel, MISA)
  // -------------------------------------------------------------
  describe('E-Invoice Adapters Lifecycle', () => {
    const mockAdapter = new MockEInvoiceAdapter({
      portalBaseUrl: 'https://test-einvoice.khanhtam.vn',
    });

    const sampleSeller = {
      sellerTaxCode: '0109876543',
      sellerName: 'CÔNG TY TNHH CÔNG NGHỆ KHÁNH TÂM',
      sellerAddress: '123 Đường Công Nghệ, Quận 1, TP. HCM',
      sellerEmail: 'finance@khanhtam.vn',
    };

    const sampleBuyer = {
      buyerName: 'Công ty Cổ phần Beta',
      buyerLegalName: 'BETA CORPORATION',
      buyerTaxCode: '0398765432',
      buyerAddress: '456 Lê Duẩn, Quận 1, TP. HCM',
      buyerEmail: 'accounting@beta.com',
    };

    it('13. MockAdapter: should issue invoice with auto-generated sequential number, CQT code, and signed XML', async () => {
      const issueInput: IssueInvoiceInput = {
        invoiceType: 1,
        invoiceSeries: 'C26TKT',
        seller: sampleSeller,
        buyer: sampleBuyer,
        items: [
          {
            itemName: 'Bản quyền Phần mềm Micro-SaaS',
            unit: 'Năm',
            quantity: 1,
            unitPrice: 10000000,
            vatRate: '10%',
          },
        ],
      };

      const result = await mockAdapter.issueInvoice(issueInput);

      expect(result.success).toBe(true);
      expect(result.invoiceSeries).toBe('C26TKT');
      expect(result.invoiceNumber).toBe('00000001'); // First auto sequential number
      expect(result.status).toBe('TAX_APPROVED');
      expect(result.taxAuthorityCode?.startsWith('0026')).toBeTruthy();
      expect(result.lookupCode.startsWith('TRACUU')).toBeTruthy();
      expect(result.lookupUrl.includes('test-einvoice.khanhtam.vn/tra-cuu')).toBeTruthy();
      expect(result.signedXml?.includes('<ds:Signature')).toBeTruthy();

      // Verify the signed XML inside the issued invoice
      const verify = verifyInvoiceXmlSignature(result.signedXml!);
      expect(verify.valid).toBe(true);

      // Issue second invoice to verify auto-increment
      const result2 = await mockAdapter.issueInvoice(issueInput);
      expect(result2.invoiceNumber).toBe('00000002');
    });

    it('14. MockAdapter: should lookup issued invoice by series/number or lookupCode', async () => {
      // Lookup by series and number
      const lookup1 = await mockAdapter.lookupInvoice({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: 'C26TKT',
        invoiceNumber: '00000001',
      });

      expect(lookup1.found).toBe(true);
      expect(lookup1.invoice).toBeTruthy();
      if (!lookup1.invoice) throw new Error('Expected lookup1.invoice');
      expect(lookup1.invoice.taxSummary.totalAmount).toBe(11000000);

      // Lookup by lookupCode
      const lookupCode = lookup1.invoice.taxAuthority?.lookupCode;
      expect(lookupCode).toBeTruthy();

      const lookup2 = await mockAdapter.lookupInvoice({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        lookupCode,
      });

      expect(lookup2.found).toBe(true);
      expect(lookup2.invoice?.invoiceNumber).toBe('00000001');

      // Download XML & PDF
      const xml = await mockAdapter.downloadInvoiceXml({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: 'C26TKT',
        invoiceNumber: '00000001',
        format: 'XML',
      });
      expect(xml.includes('<HDon>')).toBeTruthy();

      const pdf = await mockAdapter.downloadInvoicePdf({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: 'C26TKT',
        invoiceNumber: '00000001',
        format: 'PDF',
      });
      expect(pdf.length > 0).toBeTruthy();
    });

    it('15. MockAdapter: should cancel invoice with notice 04/SS-HDDT', async () => {
      const cancelResult = await mockAdapter.cancelInvoice({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: 'C26TKT',
        invoiceNumber: '00000001',
        reason: 'Khách hàng hủy hợp đồng dịch vụ',
        noticeDocNumber: '04/TB-KT-2026',
        noticeDocDate: '2026-09-30',
      });

      expect(cancelResult.success).toBe(true);
      expect(cancelResult.status).toBe('CANCELLED');

      // Verify status updated in database
      const lookup = await mockAdapter.lookupInvoice({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: 'C26TKT',
        invoiceNumber: '00000001',
      });
      expect(lookup.invoice?.status).toBe('CANCELLED');

      // Cannot cancel again
      const doubleCancel = await mockAdapter.cancelInvoice({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: 'C26TKT',
        invoiceNumber: '00000001',
        reason: 'Hủy lại',
        noticeDocNumber: '04/TB-KT-2026',
        noticeDocDate: '2026-09-30',
      });
      expect(doubleCancel.success).toBe(false);
      expect(doubleCancel.errorMessage?.includes('đã được hủy')).toBeTruthy();
    });

    it('16. MockAdapter: should adjust and replace invoices with full audit metadata', async () => {
      // 1. Issue an invoice to be adjusted
      const originalResult = await mockAdapter.issueInvoice({
        invoiceSeries: 'C26TKT',
        seller: sampleSeller,
        buyer: sampleBuyer,
        items: [{ itemName: 'Dịch vụ tư vấn tháng 9', quantity: 1, unitPrice: 5000000, vatRate: '10%' }],
      });
      const originalNumber = originalResult.invoiceNumber;

      // 2. Adjust invoice (tăng tiền)
      const adjustResult = await mockAdapter.adjustInvoice({
        originalSeries: 'C26TKT',
        originalNumber,
        adjustmentType: 'INCREASE',
        reason: 'Điều chỉnh tăng thêm giờ tư vấn phát sinh',
        adjustmentInvoice: {
          invoiceSeries: 'C26TKT',
          seller: sampleSeller,
          buyer: sampleBuyer,
          items: [{ itemName: 'Giờ tư vấn bổ sung', quantity: 2, unitPrice: 1000000, vatRate: '10%' }],
        },
      });

      expect(adjustResult.success).toBe(true);
      expect(adjustResult.originalNumber).toBe(originalNumber);
      expect(adjustResult.adjustmentNumber).toBeTruthy();

      // Verify original status became ADJUSTED
      const originalLookup = await mockAdapter.lookupInvoice({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: 'C26TKT',
        invoiceNumber: originalNumber,
      });
      expect(originalLookup.invoice?.status).toBe('ADJUSTED');

      // Verify adjustment invoice links to original
      const adjLookup = await mockAdapter.lookupInvoice({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: adjustResult.adjustmentSeries,
        invoiceNumber: adjustResult.adjustmentNumber,
      });
      expect(adjLookup.invoice?.relatedInvoice?.relationType).toBe('ADJUSTMENT');
      expect(adjLookup.invoice?.relatedInvoice?.number).toBe(originalNumber);

      // 3. Replace invoice
      const replaceResult = await mockAdapter.replaceInvoice({
        originalSeries: 'C26TKT',
        originalNumber: adjustResult.adjustmentNumber,
        reason: 'Sai mã số thuế người mua',
        replacementInvoice: {
          invoiceSeries: 'C26TKT',
          seller: sampleSeller,
          buyer: { ...sampleBuyer, buyerTaxCode: '0399999999' },
          items: [{ itemName: 'Giờ tư vấn bổ sung', quantity: 2, unitPrice: 1000000, vatRate: '10%' }],
        },
      });

      expect(replaceResult.success).toBe(true);
      expect(replaceResult.replacementNumber).toBeTruthy();

      // Verify status became REPLACED
      const replacedLookup = await mockAdapter.lookupInvoice({
        sellerTaxCode: sampleSeller.sellerTaxCode,
        invoiceSeries: adjustResult.adjustmentSeries,
        invoiceNumber: adjustResult.adjustmentNumber,
      });
      expect(replacedLookup.invoice?.status).toBe('REPLACED');
    });

    it('17. VNPT, Viettel, and MISA adapters: format payloads and execute sandbox workflow', async () => {
      // VNPT Adapter
      const vnpt = new VNPTInvoiceAdapter({
        serviceUrl: 'https://demo-tt78.vnpt-invoice.com.vn',
        account: 'demo_user',
        accountPassword: 'demo_password',
        sellerTaxCode: '0109876543',
        isSandbox: true,
      });
      expect(vnpt.providerName).toBe('VNPT_INVOICE');
      const vnptPayload = vnpt.formatVnptInvoicePayload({
        invoiceSeries: 'C26TKT',
        seller: sampleSeller,
        buyer: sampleBuyer,
        items: [{ itemName: 'Dịch vụ mạng VNPT', quantity: 1, unitPrice: 500000, vatRate: '10%' }],
      });
      expect(vnptPayload.includes('<Invoices>')).toBeTruthy();
      expect(vnptPayload.includes('<CusTaxCode>0398765432</CusTaxCode>')).toBeTruthy();

      const vnptIssue = await vnpt.issueInvoice({
        invoiceSeries: 'C26TKT',
        seller: sampleSeller,
        buyer: sampleBuyer,
        items: [{ itemName: 'Dịch vụ mạng VNPT', quantity: 1, unitPrice: 500000, vatRate: '10%' }],
      });
      expect(vnptIssue.success).toBe(true);

      // Viettel S-Invoice Adapter
      const viettel = new ViettelSInvoiceAdapter({
        apiUrl: 'https://api-sinvoice-demo.viettel.vn',
        username: 'viettel_demo',
        password: 'password_demo',
        supplierTaxCode: '0109876543',
        isSandbox: true,
      });
      expect(viettel.providerName).toBe('VIETTEL_SINVOICE');
      const viettelPayload = viettel.formatViettelInvoicePayload({
        invoiceSeries: 'C26TKT',
        seller: sampleSeller,
        buyer: sampleBuyer,
        items: [{ itemName: 'Viettel Leased Line', quantity: 1, unitPrice: 2000000, vatRate: '10%' }],
      });
      expect((viettelPayload as any).generalInvoiceInfo).toBeTruthy();
      expect((viettelPayload as any).summarizeInfo).toBeTruthy();

      const viettelIssue = await viettel.issueInvoice({
        invoiceSeries: 'C26TKT',
        seller: sampleSeller,
        buyer: sampleBuyer,
        items: [{ itemName: 'Viettel Leased Line', quantity: 1, unitPrice: 2000000, vatRate: '10%' }],
      });
      expect(viettelIssue.success).toBe(true);

      // MISA meInvoice Adapter
      const misa = new MisaMeInvoiceAdapter({
        apiUrl: 'https://testapi.meinvoice.vn/api/v1',
        appId: 'MISA_TEST_APP_ID',
        taxCode: '0109876543',
        secretToken: 'TOKEN_123',
        isSandbox: true,
      });
      expect(misa.providerName).toBe('MISA_MEINVOICE');
      const misaPayload = misa.formatMisaInvoicePayload({
        invoiceSeries: 'C26TKT',
        seller: sampleSeller,
        buyer: sampleBuyer,
        items: [{ itemName: 'MISA AMIS Kế toán', quantity: 1, unitPrice: 4000000, vatRate: '10%' }],
      });
      expect((misaPayload as any).OriginalInvoiceDetail).toBeTruthy();
      expect((misaPayload as any).TotalAmountWithoutVAT).toBeTruthy();

      const misaIssue = await misa.issueInvoice({
        invoiceSeries: 'C26TKT',
        seller: sampleSeller,
        buyer: sampleBuyer,
        items: [{ itemName: 'MISA AMIS Kế toán', quantity: 1, unitPrice: 4000000, vatRate: '10%' }],
      });
      expect(misaIssue.success).toBe(true);
    });
  });
});
