import { test, expect } from 'bun:test';
import {
  cleanPhoneNumber,
  createGoogleSheetsWebhookRequest,
  DEFAULT_SHEET_HEADERS,
  distributeRoundRobin,
  formatGoogleSheetBatchPayload,
  formatGoogleSheetPayload,
  formatPhoneDisplay,
  formatPhoneE164,
  formatPhoneForGoogleSheets,
  formatVietnamDateTime,
  getVietnameseCarrier,
  GoogleSheetPayloadSchema,
  ingestLead,
  isValidVietnamesePhone,
  LeadInputSchema,
  LeadRecordSchema,
  normalizeUtm,
  RoundRobinDistributor,
  SalesAgent,
  SalesAgentSchema,
} from './index';

test('1. Vietnam Phone Cleaning, Validation, Carrier Detection & Formatting', () => {
  // Various input formats
  expect(cleanPhoneNumber('0987654321')).toBe('0987654321');
  expect(cleanPhoneNumber('+84 987 654 321')).toBe('0987654321');
  expect(cleanPhoneNumber('84987654321')).toBe('0987654321');
  expect(cleanPhoneNumber('+84987654321')).toBe('0987654321');
  expect(cleanPhoneNumber('098.765.4321')).toBe('0987654321');
  expect(cleanPhoneNumber('(098) 765-4321')).toBe('0987654321');
  expect(cleanPhoneNumber('0084987654321')).toBe('0987654321');

  // Valid prefixes (03, 05, 07, 08, 09)
  expect(isValidVietnamesePhone('0987654321')).toBe(true); // 098 Viettel
  expect(isValidVietnamesePhone('0901234567')).toBe(true); // 090 Mobifone
  expect(isValidVietnamesePhone('0912345678')).toBe(true); // 091 Vinaphone
  expect(isValidVietnamesePhone('0356789123')).toBe(true); // 035 Viettel
  expect(isValidVietnamesePhone('0771234567')).toBe(true); // 077 Mobifone
  expect(isValidVietnamesePhone('0831234567')).toBe(true); // 083 Vinaphone
  expect(isValidVietnamesePhone('0561234567')).toBe(true); // 056 Vietnamobile
  expect(isValidVietnamesePhone('0871234567')).toBe(true); // 087 Wintel

  // Invalid phone numbers
  expect(isValidVietnamesePhone('0243825000')).toBe(false); // Hanoi landline (024)
  expect(isValidVietnamesePhone('0123456789')).toBe(false); // Invalid prefix 01
  expect(isValidVietnamesePhone('098765432')).toBe(false); // 9 digits (too short)
  expect(isValidVietnamesePhone('09876543210')).toBe(false); // 11 digits (too long)
  expect(isValidVietnamesePhone('abc0987654')).toBe(false);

  // Carrier identification
  expect(getVietnameseCarrier('0987654321')).toBe('Viettel');
  expect(getVietnameseCarrier('0908123456')).toBe('Mobifone');
  expect(getVietnameseCarrier('0918123456')).toBe('Vinaphone');
  expect(getVietnameseCarrier('0568123456')).toBe('Vietnamobile');
  expect(getVietnameseCarrier('0878123456')).toBe('Wintel/Itelecom');

  // Phone formatting
  expect(formatPhoneE164('0987654321')).toBe('+84987654321');
  expect(formatPhoneDisplay('0987654321')).toBe('0987 654 321');
  expect(formatPhoneForGoogleSheets('0987654321')).toBe("'0987654321");
});

test('2. UTM Normalization & FB/TikTok Ad Detection', () => {
  // Query string normalization
  const utm1 = normalizeUtm(
    '?utm_source=Facebook&utm_medium=PAID_SOCIAL&utm_campaign=TET_SALE_2026'
  );
  expect(utm1.utm_source).toBe('facebook');
  expect(utm1.utm_medium).toBe('paid_social');
  expect(utm1.utm_campaign).toBe('TET_SALE_2026');

  // Full URL with FBCLID
  const utmFb = normalizeUtm(
    'https://shopkt.vn/landing-combo?fbclid=IwAR2V8bXy_123456&utm_campaign=flash_deal'
  );
  expect(utmFb.utm_source).toBe('facebook');
  expect(utmFb.utm_medium).toBe('cpc');
  expect(utmFb.utm_campaign).toBe('flash_deal');
  expect(utmFb.fbclid).toBe('IwAR2V8bXy_123456');

  // TikTok Ad with TTCLID
  const utmTt = normalizeUtm({
    ttclid: 'tt_click_id_999888',
    utm_campaign: 'tiktok_live_stream',
  });
  expect(utmTt.utm_source).toBe('tiktok');
  expect(utmTt.utm_medium).toBe('cpc');
  expect(utmTt.utm_campaign).toBe('tiktok_live_stream');
  expect(utmTt.ttclid).toBe('tt_click_id_999888');

  // Object with camelCase properties
  const utmCamel = normalizeUtm({
    utmSource: 'google',
    utmMedium: 'cpc',
    utmCampaign: 'brand_search',
  });
  expect(utmCamel.utm_source).toBe('google');
  expect(utmCamel.utm_medium).toBe('cpc');
  expect(utmCamel.utm_campaign).toBe('brand_search');
});

test('3. Lead Ingestion & Zod Schemas Validation', () => {
  // Valid lead ingestion
  const validResult = ingestLead({
    fullName: 'Nguyễn Văn An',
    phone: '+84 987 654 321',
    email: 'vanan@gmail.com',
    productInterest: 'Bộ dưỡng da phục hồi',
    note: 'Tư vấn ngoài giờ hành chính',
    utm: {
      utm_source: 'facebook',
      utm_medium: 'cpc',
      utm_campaign: 'retargeting_v2',
      fbclid: 'fb_clk_123',
    },
  });

  expect(validResult.success).toBe(true);
  if (validResult.success) {
    const lead = validResult.data;
    expect(lead.fullName).toBe('Nguyễn Văn An');
    expect(lead.phone).toBe('0987654321');
    expect(lead.phoneE164).toBe('+84987654321');
    expect(lead.carrier).toBe('Viettel');
    expect(lead.status).toBe('NEW');
    expect(lead.source).toBe('facebook');
    expect(lead.utm.utm_campaign).toBe('retargeting_v2');

    // Validate against LeadRecordSchema
    const parseRecord = LeadRecordSchema.safeParse(lead);
    expect(parseRecord.success).toBe(true);
  }

  // Invalid lead (missing phone and invalid name)
  const invalidResult = ingestLead({
    fullName: '',
    phone: '0123456789', // Invalid VN mobile prefix
  });
  expect(invalidResult.success).toBe(false);
  if (!invalidResult.success) {
    expect(invalidResult.errors.length >= 2).toBeTruthy();
  }

  // Validate LeadInputSchema
  const validParsedInput = LeadInputSchema.safeParse({
    fullName: 'Trần Thị Bích',
    phone: '0912345678',
    email: 'bich@example.com',
  });
  expect(validParsedInput.success).toBe(true);

  // Validate SalesAgentSchema
  const validAgent = SalesAgentSchema.safeParse({
    id: 'agent-01',
    name: 'Phạm Thị Thảo (Telesale)',
    email: 'thao.pt@company.vn',
    isActive: true,
    weight: 2,
  });
  expect(validAgent.success).toBe(true);
});

test('4. Round-Robin Lead Distribution Algorithm', () => {
  const agents: SalesAgent[] = [
    { id: 'agent-1', name: 'Sale 1', isActive: true, weight: 1 },
    { id: 'agent-2', name: 'Sale 2', isActive: true, weight: 1 },
    { id: 'agent-3', name: 'Sale 3 (Nghỉ phép)', isActive: false, weight: 1 },
  ];

  const distributor = new RoundRobinDistributor(agents);

  // Active agents should only be agent-1 and agent-2
  const active = distributor.getActiveAgents();
  expect(active.length).toBe(2);
  expect(active.map((a) => a.id).includes('agent-3')).toBe(false);

  // Test sequential allocation (agent-1 -> agent-2 -> agent-1 -> agent-2)
  const a1 = distributor.nextAgent();
  const a2 = distributor.nextAgent();
  const a3 = distributor.nextAgent();
  const a4 = distributor.nextAgent();

  expect(a1?.id).toBe('agent-1');
  expect(a2?.id).toBe('agent-2');
  expect(a3?.id).toBe('agent-1');
  expect(a4?.id).toBe('agent-2');

  const stats = distributor.getStats();
  expect(stats['agent-1']).toBe(2);
  expect(stats['agent-2']).toBe(2);

  // State persistence (export & load)
  const savedState = distributor.exportState();
  const newDistributor = new RoundRobinDistributor(agents);
  newDistributor.loadState(savedState);

  const nextAfterRestore = newDistributor.nextAgent();
  expect(nextAfterRestore?.id).toBe('agent-1');

  // Weighted Round Robin
  const weightedAgents: SalesAgent[] = [
    { id: 'senior-1', name: 'Senior Sale', isActive: true, weight: 2 },
    { id: 'junior-1', name: 'Junior Sale', isActive: true, weight: 1 },
  ];
  const weightedDistributor = new RoundRobinDistributor(weightedAgents);
  const w1 = weightedDistributor.nextAgent();
  const w2 = weightedDistributor.nextAgent();
  const w3 = weightedDistributor.nextAgent();

  // Out of 3 picks, senior gets 2, junior gets 1
  expect(w1?.id).toBe('senior-1');
  expect(w2?.id).toBe('senior-1');
  expect(w3?.id).toBe('junior-1');

  // Functional helper distributeRoundRobin
  const leadSample = ingestLead({
    fullName: 'Lê Hoàng',
    phone: '0933111222',
  });
  expect(leadSample.success).toBe(true);
  if (leadSample.success) {
    const distributed = distributeRoundRobin([leadSample.data], agents);
    expect(distributed[0].status).toBe('ASSIGNED');
    expect(distributed[0].assignedTo).toBe('agent-1');
    expect(distributed[0].assignedAgentName).toBe('Sale 1');
  }
});

test('5. Google Sheets Realtime Sync Payload Formatter', () => {
  const leadResult = ingestLead({
    fullName: 'Võ Minh Trí',
    phone: '0978123456',
    email: 'tri.vo@gmail.com',
    productInterest: 'Serum Vitamin C',
    note: 'Giao hàng giờ hành chính',
    utm: {
      utm_source: 'tiktok',
      utm_medium: 'paid_social',
      utm_campaign: 'mega_sale_11',
    },
  });

  expect(leadResult.success).toBe(true);
  if (!leadResult.success) return;

  const lead = leadResult.data;
  lead.assignedTo = 'agent-02';
  lead.assignedAgentName = 'Phạm Minh Tuấn';
  lead.status = 'ASSIGNED';

  // Format single row payload
  const payload = formatGoogleSheetPayload(lead, {
    sheetName: 'Data Leads Tháng 10',
    preservePhoneLeadingZero: true,
  });

  // Verify against Zod Schema
  const parseResult = GoogleSheetPayloadSchema.safeParse(payload);
  expect(parseResult.success).toBe(true);

  expect(payload.action).toBe('APPEND_ROW');
  expect(payload.sheetName).toBe('Data Leads Tháng 10');
  expect(payload.headers).toStrictEqual(DEFAULT_SHEET_HEADERS);

  // Verify row values
  const row = payload.row;
  expect(row[1]).toBe(lead.id);
  expect(row[2]).toBe('Võ Minh Trí');
  // CRUCIAL: Must preserve leading zero with single quote
  expect(row[3]).toBe("'0978123456");
  expect(row[4]).toBe('Viettel');
  expect(row[5]).toBe('tri.vo@gmail.com');
  expect(row[6]).toBe('Serum Vitamin C');
  expect(row[7]).toBe('tiktok');
  expect(row[10]).toBe('Phạm Minh Tuấn');
  expect(row[11]).toBe('ASSIGNED');

  // Verify Batch Payload
  const batchPayload = formatGoogleSheetBatchPayload([lead, lead], {
    sheetName: 'Leads Backup',
  });
  expect(batchPayload.action).toBe('APPEND_ROWS');
  expect(batchPayload.rows.length).toBe(2);
  expect(batchPayload.count).toBe(2);

  // Verify Webhook Request Builder
  const req = createGoogleSheetsWebhookRequest({
    webhookUrl: 'https://script.google.com/macros/s/AKfycbx.../exec',
    payload,
    secretToken: 'secret_app_key_123',
  });

  expect(req.method).toBe('POST');
  expect(req.headers['Content-Type']).toBe('application/json');
  expect(req.url.includes('token=secret_app_key_123')).toBeTruthy();
  expect(req.body.includes("'0978123456")).toBeTruthy();
});

test('6. Vietnamese DateTime Formatter', () => {
  const iso = '2026-09-30T05:00:00.000Z'; // 12:00:00 VN time (UTC+7)
  const formatted = formatVietnamDateTime(iso);
  expect(formatted.includes('30/09/2026') || formatted.includes('2026')).toBeTruthy();
  expect(formatted.includes('12:00:00')).toBeTruthy();
});
