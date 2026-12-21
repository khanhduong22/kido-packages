import { describe, it, expect } from 'bun:test';
import {
  DEMO_VIETNAMESE_NAMES,
  PART_TIME_RATES,
  FULL_TIME_SALARIES,
  buildCorporateAvatarSvg,
  sanitizeStaffProfile,
  recomputePayslipJson,
  sanitizePayslipRecord,
  sanitizeIpAddress,
  sanitizeEvidenceLinks,
  replaceBrandTerms,
  sanitizeText,
  ModuleStudioManager,
  MODULE_PRESETS,
  resolveDemoPersona,
  isBlockedInDemoSandbox,
  evaluateDemoEndpointGuard,
  ZeroLoginPersonaGuard,
  assertSafeDemoDatabaseUrl,
} from '../index';

describe('@kido/demo-sandbox — Deep PII & Financial JSONB Sanitizer', () => {
  it('sanitizes staff profiles with realistic Vietnamese names, safe emails, SVG avatars, and demo salary bands', () => {
    const nameMap = new Map<string, string>();
    const rawUser = {
      id: 'usr-prod-99',
      name: 'Phúc Khánh',
      email: 'phuckhanh.real@gmail.com',
      image: 'https://lh3.googleusercontent.com/a/real-google-avatar',
      role: 'USER',
      employmentType: 'PART_TIME' as const,
      hourlyRate: 47500, // Real private rate
      monthlySalary: 0,
    };

    const sanitized = sanitizeStaffProfile(rawUser, 0, { nameMap });

    expect(sanitized.name).toBe(DEMO_VIETNAMESE_NAMES[0]);
    expect(sanitized.name).not.toBe('Phúc Khánh');
    expect(sanitized.email).toBe('staff01@demomart.vn');
    expect(sanitized.image.startsWith('data:image/svg+xml;utf8,')).toBe(true);
    expect(PART_TIME_RATES.includes(sanitized.hourlyRate)).toBe(true);
    expect(sanitized.hourlyRate).not.toBe(47500);
    expect(nameMap.get('Phúc Khánh')).toBe(DEMO_VIETNAMESE_NAMES[0]);
  });

  it('recomputes historical JSONB payslip blobs so zero real salary or real PII remains', () => {
    const rawPayslipJson = {
      userId: 'real-user-01',
      staffName: 'Mai Thị Na',
      name: 'Mai Thị Na',
      userName: 'Mai Thị Na',
      email: 'maithina4040@gmail.com',
      userEmail: 'maithina4040@gmail.com',
      employmentType: 'PART_TIME',
      hourlyRate: 62500, // Real confidential hourly rate
      monthlySalary: 0,
      baseSalary: 625000,
      totalSalary: 775000,
      totalPay: 775000,
      netSalary: 775000,
      finalNet: 775000,
      lateCount: 1,
      latePenaltyHours: 0.5,
      bonusPercent: 10,
      dailyDetails: [
        {
          date: '2026-10-01',
          checkIn: '08:00',
          checkOut: '12:00',
          hours: 4,
          salary: 250000, // 4 * 62500
          multiplier: 1,
          shift: 'Ca Sáng AcmeCorp — Mai Thị Na',
          isSenior: false,
        },
        {
          date: '2026-10-02',
          checkIn: '13:00',
          checkOut: '19:00',
          hours: 6,
          salary: 375000, // 6 * 62500
          multiplier: 1,
          shift: 'Ca Chiều Acme Corp',
          isSenior: true,
        },
      ],
      adjustments: [
        {
          id: 'adj-real-1',
          userId: 'real-user-01',
          amount: 185000, // Real custom bonus
          reason: 'Thưởng riêng cho Mai Thị Na tại AcmeCorp',
        },
      ],
    };

    const recomputed = recomputePayslipJson(rawPayslipJson, 25000, 0, {
      userId: 'demo-staff-01',
      staffName: 'Lê Hoàng Nam',
      email: 'staff01@demomart.vn',
      employmentType: 'PART_TIME',
    });

    const serialized = JSON.stringify(recomputed);

    // Verify ZERO real PII or real salary figures survive anywhere in the JSONB payload
    expect(!serialized.includes('Mai Thị Na')).toBe(true);
    expect(!serialized.includes('maithina4040')).toBe(true);
    expect(!serialized.includes('AcmeCorp')).toBe(true);
    expect(!serialized.includes('Acme Corp')).toBe(true);
    expect(!serialized.includes('62500')).toBe(true);
    expect(!serialized.includes('250000')).toBe(true);
    expect(!serialized.includes('375000')).toBe(true);
    expect(!serialized.includes('185000')).toBe(true);

    // Verify mathematical recomputation accuracy:
    // Day 1: 4h * 25,000 = 100,000
    // Day 2: 6h * 25,000 + (6 * 2,000 senior bonus) = 162,000
    // Base salary = 262,000
    expect(recomputed.hourlyRate).toBe(25000);
    expect(recomputed.dailyDetails[0].salary).toBe(100000);
    expect(recomputed.dailyDetails[1].salary).toBe(162000);
    expect(recomputed.baseSalary).toBe(262000);
    expect(recomputed.staffName).toBe('Lê Hoàng Nam');
    expect(recomputed.email).toBe('staff01@demomart.vn');
    expect(recomputed.totalPay).toBe(recomputed.netSalary);
    expect(recomputed.finalNet).toBe(recomputed.netSalary);
    expect(recomputed.dailyDetails[0].shift?.includes('DemoMart')).toBe(true);
    expect(recomputed.dailyDetails[0].shift?.includes('Lê Hoàng Nam')).toBe(true);
  });

  it('recomputes FULL_TIME payslip JSONB records accurately via sanitizePayslipRecord', () => {
    const rawRecord = {
      userId: 'u-ft-1',
      month: 10,
      year: 2026,
      netSalary: 22500000,
      content: JSON.stringify({
        staffName: 'Nguyễn Văn Thật',
        email: 'that.nguyen@company.vn',
        employmentType: 'FULL_TIME',
        monthlySalary: 22500000,
        standardDays: 26,
        leaveCount: 2,
      }),
    };

    const result = sanitizePayslipRecord(rawRecord, {
      id: 'demo-ft-01',
      name: 'Phạm Thảo Vy',
      email: 'staff02@demomart.vn',
      employmentType: 'FULL_TIME',
      hourlyRate: 0,
      monthlySalary: FULL_TIME_SALARIES[2], // 8,000,000
    });

    expect(result.content.monthlySalary).toBe(8000000);
    expect(result.content.staffName).toBe('Phạm Thảo Vy');
    expect(result.netSalary).toBe(result.content.netSalary);
    expect(!JSON.stringify(result).includes('22500000')).toBe(true);
    expect(!JSON.stringify(result).includes('Nguyễn Văn Thật')).toBe(true);
  });

  it('masks real office/home IPs, internal evidence links, and brand names', () => {
    const maskedIp1 = sanitizeIpAddress('118.69.72.14', 0);
    const maskedIp2 = sanitizeIpAddress('14.161.22.105');

    expect(maskedIp1).toBe('103.199.42.10');
    expect(maskedIp2).toMatch(/^103\.199\.42\.\d+$/);
    expect(sanitizeIpAddress('0.0.0.0/0')).toBe('0.0.0.0/0');

    const rawEvidence =
      'Ảnh chụp đơn hàng tại https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing và https://s3.ap-southeast-1.amazonaws.com/acme-private/proof.png';
    const cleanEvidence = sanitizeEvidenceLinks(rawEvidence, 'https://demo.demomart.vn/proof.jpg');
    expect(!cleanEvidence.includes('drive.google.com')).toBe(true);
    expect(!cleanEvidence.includes('amazonaws.com')).toBe(true);
    expect(cleanEvidence.includes('https://demo.demomart.vn/proof.jpg')).toBe(true);

    const brandText = replaceBrandTerms('Kho vận AcmeCorp & Cửa hàng Acme Corp Quận 1');
    expect(brandText).toBe('Kho vận DemoMart & Cửa hàng DemoMart Quận 1');

    const nameMap = new Map([['Trần Văn An', 'Đặng Quốc Bảo']]);
    const freeText = sanitizeText(
      'Nhân viên Trần Văn An (0987654321, an.tran@acme.vn) check-in tại AcmeCorp IP 192.168.1.50 kèm ảnh https://drive.google.com/abc',
      nameMap
    );
    expect(!freeText.includes('Trần Văn An')).toBe(true);
    expect(!freeText.includes('0987654321')).toBe(true);
    expect(!freeText.includes('an.tran@acme.vn')).toBe(true);
    expect(!freeText.includes('192.168.1.50')).toBe(true);
    expect(!freeText.includes('drive.google.com')).toBe(true);
    expect(freeText.includes('Đặng Quốc Bảo')).toBe(true);
    expect(freeText.includes('DemoMart')).toBe(true);
  });
});

describe('@kido/demo-sandbox — Super App Module Studio Manager', () => {
  it('manages module toggles, presets, and core module enforcement with Redis + memory fallback', async () => {
    const backingMap = new Map<string, string>();
    let shouldFailRedis = false;

    const mockRedisAdapter = {
      async get(key: string) {
        if (shouldFailRedis) throw new Error('Redis connection lost');
        return backingMap.get(key) ?? null;
      },
      async set(key: string, value: string) {
        if (shouldFailRedis) throw new Error('Redis write timeout');
        backingMap.set(key, value);
      },
      async del(key: string) {
        backingMap.delete(key);
      },
    };

    const studio = new ModuleStudioManager({
      store: mockRedisAdapter,
      enforceCoreModules: true,
    });

    expect(studio.getCatalog().length).toBe(6);

    // Initial config has all modules enabled
    const initial = await studio.getConfig();
    expect(initial.attendance).toBe(true);
    expect(initial.gamification).toBe(true);

    // Apply RETAIL_CORE preset
    const retail = await studio.applyPreset('RETAIL_CORE');
    expect(retail).toEqual(MODULE_PRESETS.RETAIL_CORE);
    expect(await studio.isModuleEnabled('gamification')).toBe(false);
    expect(await studio.isModuleEnabled('payroll')).toBe(true);

    // Core module 'attendance' cannot be disabled when enforceCoreModules is true
    const afterAttemptDisableCore = await studio.updateConfig({ attendance: false });
    expect(afterAttemptDisableCore.attendance).toBe(true);

    // Toggle 'gamification' back on
    const toggled = await studio.toggleModule('gamification');
    expect(toggled.gamification).toBe(true);

    // Simulate Redis outage and verify resilient in-memory fallback
    shouldFailRedis = true;
    const fallbackUpdate = await studio.updateConfig({ piecework: false });
    expect(fallbackUpdate.piecework).toBe(false);
    const fallbackRead = await studio.getConfig();
    expect(fallbackRead.piecework).toBe(false);

    // Recover Redis and reset
    shouldFailRedis = false;
    const resetState = await studio.reset();
    expect(resetState).toEqual(MODULE_PRESETS.FULL_SUITE);
  });
});

describe('@kido/demo-sandbox — Zero-Login Persona Guard & Destructive Route Blocker', () => {
  it('resolves zero-login demo personas from headers, query params, and cookies', () => {
    expect(resolveDemoPersona({ 'x-demo-persona': 'staff' })).toBe('STAFF');
    expect(resolveDemoPersona({ 'x-demo-role': 'PARTNER' })).toBe('ADMIN');
    expect(resolveDemoPersona(null, '?persona=guest')).toBe('GUEST');
    expect(resolveDemoPersona(null, null, 'theme=dark; demo_role=USER')).toBe('STAFF');
    expect(resolveDemoPersona(null, null, null, 'ADMIN')).toBe('ADMIN');

    const guard = new ZeroLoginPersonaGuard({ defaultPersona: 'ADMIN' });
    const staffProfile = guard.resolvePersona({
      headers: { 'x-demo-persona': 'STAFF' },
    });
    expect(staffProfile.persona).toBe('STAFF');
    expect(staffProfile.email).toBe('staff01@demomart.vn');
    expect(staffProfile.image.startsWith('data:image/svg+xml;utf8,')).toBe(true);
  });

  it('blocks destructive and sensitive endpoints in public demo mode while allowing interactive sandbox routes', () => {
    // Blocked destructive / sensitive endpoints
    expect(isBlockedInDemoSandbox('POST', '/api/tenants/backup')).toBe(true);
    expect(isBlockedInDemoSandbox('POST', '/api/system/wipe')).toBe(true);
    expect(isBlockedInDemoSandbox('POST', '/api/auth/change-password')).toBe(true);
    expect(isBlockedInDemoSandbox('DELETE', '/api/users/oauth-tokens')).toBe(true);
    expect(isBlockedInDemoSandbox('DELETE', '/api/tenants/org-123')).toBe(true);

    const detail = evaluateDemoEndpointGuard('POST', '/api/tenants/backup');
    expect(detail.blocked).toBe(true);
    expect(detail.status).toBe(403);
    expect(detail.code).toBe('DEMO_SANDBOX_RESTRICTED');

    // Allowed interactive sandbox endpoints
    expect(isBlockedInDemoSandbox('POST', '/api/demo/reset')).toBe(false);
    expect(isBlockedInDemoSandbox('POST', '/api/demo/switch-role')).toBe(false);
    expect(isBlockedInDemoSandbox('POST', '/api/demo/modules')).toBe(false);
    expect(isBlockedInDemoSandbox('POST', '/api/checkins')).toBe(false);
    expect(isBlockedInDemoSandbox('GET', '/api/payslips')).toBe(false);

    // Custom block rules
    const customRules = [
      {
        method: 'DELETE',
        pattern: '/api/payroll/periods',
        reason: 'Payroll period deletion is locked in demo.',
      },
    ];
    expect(isBlockedInDemoSandbox('DELETE', '/api/payroll/periods/2026-10', customRules)).toBe(true);
    expect(isBlockedInDemoSandbox('GET', '/api/payroll/periods/2026-10', customRules)).toBe(false);
  });

  it('enforces database safety lock to prevent running demo sanitizer against production DB', () => {
    expect(() =>
      assertSafeDemoDatabaseUrl('postgresql://prod_user:secret@aws-rds.prod.internal:5432/acme_prod', 'production')
    ).toThrow(/SAFETY LOCK/);

    expect(() =>
      assertSafeDemoDatabaseUrl('postgresql://postgres:postgres@localhost:5432/checkin_demo_db', 'production')
    ).not.toThrow();
  });
});
