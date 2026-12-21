import { describe, it, expect } from 'bun:test';
import {
  TokenManager,
  generateGuestQrToken,
  RateLimiter,
  validateVietnamPhone,
  LeadGatekeeper,
  captureLead,
  StorageSigner,
  generateDownloadUrl,
  UnauthorizedTierError,
  WatermarkEngine,
  generateOverlaySvgTemplate,
  generateSocialSharePayload,
  generateOpenGraphMetaTags,
  MediaItem,
  EventGallery,
  GuestAccessPass,
} from './index';

describe('@kido/instant-gallery Test Suite', () => {
  const sampleEvent: EventGallery = {
    id: 'evt_vinfast_gala_2026',
    name: 'VinFast VF9 VIP Gala Launch',
    brand: 'T_RED_MEDIA',
    startDate: '2026-10-10T18:00:00Z',
    endDate: '2026-10-10T23:30:00Z',
    isActive: true,
    allowGuestUpload: false,
    requireLeadCapture: true,
    shortUrlPrefix: 'https://tr.vn/g',
    sponsorBanners: [
      {
        id: 'sp_vinfast',
        name: 'VinFast Auto',
        logoUrl: 'https://cdn.tred.vn/sponsors/vinfast.png',
        targetUrl: 'https://vinfastauto.com',
        callToAction: 'Lái thử VF9 nhận quà',
        displayPlacement: 'HEADER',
      },
    ],
    defaultWatermark: {
      text: 'VinFast Gala 2026 • T-RED Glambot',
      opacity: 0.35,
      position: 'CENTER',
      eventHashtag: '#VinFastGala2026',
      safeZoneMarginPx: 64,
    },
  };

  const sampleVideoItem: MediaItem = {
    id: 'media_glambot_001',
    eventId: sampleEvent.id,
    type: 'VIDEO_240FPS',
    title: 'Glambot 360 High-Speed Shot',
    aspectRatio: '9:16',
    previewUrl: 'https://r2.tred.vn/previews/media_glambot_001.webp',
    originalUrl: 'https://r2.tred.vn/raw/media_glambot_001_4k.mp4',
    thumbnailUrl: 'https://r2.tred.vn/thumbs/media_glambot_001.jpg',
    durationSeconds: 15,
    fileSizeBytes: 120_000_000, // 120 MB 4K
    resolution: { width: 2160, height: 3840 },
    fps: 240,
    capturedAt: new Date().toISOString(),
    assignedTable: 'VIP_01',
    downloadCount: 0,
  };

  const samplePhotoItem: MediaItem = {
    id: 'media_photo_002',
    eventId: sampleEvent.id,
    type: 'PHOTO',
    title: 'Photobooth Studio Portrait 24MP',
    aspectRatio: '3:4',
    previewUrl: 'https://r2.tred.vn/previews/media_photo_002.webp',
    originalUrl: 'https://r2.tred.vn/raw/media_photo_002_raw.jpg',
    thumbnailUrl: 'https://r2.tred.vn/thumbs/media_photo_002.jpg',
    fileSizeBytes: 24_000_000, // 24 MB
    resolution: { width: 4000, height: 6000 },
    capturedAt: new Date().toISOString(),
    assignedGuestId: 'guest_vip_007',
    downloadCount: 0,
  };

  // Test 1: Generate Short QR Guest Pass
  it('1. should generate a cryptographic short QR guest access pass for K80 printing', () => {
    const pass = generateGuestQrToken(sampleEvent.id, 'guest_101', 'Table_08');

    expect(pass.tokenId.startsWith('pass_')).toBeTruthy();
    expect(pass.shortCode.startsWith('v7_')).toBeTruthy();
    expect(pass.eventId).toBe(sampleEvent.id);
    expect(pass.guestId).toBe('guest_101');
    expect(pass.tableNumber).toBe('Table_08');
    expect(pass.accessTier).toBe('PREVIEW_LOCKED');
    expect(pass.leadCaptured).toBe(false);
    expect(pass.fullShortUrl.startsWith('https://tr.vn/g/v7_')).toBeTruthy();
    expect(pass.qrPayload.includes('src=k80_print')).toBeTruthy();
    expect(pass.qrPayload.includes('sig=')).toBeTruthy();
  });

  // Test 2: Token verification & expiration
  it('2. should verify valid token and reject expired token', () => {
    const manager = new TokenManager({ secretKey: 'test-secret' });
    const pass = manager.createGuestPass({
      eventId: sampleEvent.id,
      guestId: 'guest_102',
      ttlSeconds: 3600, // 1 hour
    });

    const verifyResult = manager.verifyPass(pass);
    expect(verifyResult.isValid).toBe(true);
    expect(verifyResult.pass?.tokenId).toBe(pass.tokenId);

    // Test expired pass
    const expiredPass: GuestAccessPass = {
      ...pass,
      expiresAt: new Date(Date.now() - 5000).toISOString(),
    };

    const expiredResult = manager.verifyPass(expiredPass);
    expect(expiredResult.isValid).toBe(false);
    expect(expiredResult.error?.includes('hết hạn')).toBeTruthy();
  });

  // Test 3: Rate Limiting & brute force prevention
  it('3. should rate-limit and block repeated verification failures', () => {
    const rateLimiter = new RateLimiter(3, 10_000, 30_000);
    const clientKey = 'ip_192.168.1.50';

    const check1 = rateLimiter.check(clientKey);
    expect(check1.isBlocked).toBe(false);
    expect(check1.remainingAttempts).toBe(3);

    // Record failures
    rateLimiter.recordFailure(clientKey);
    rateLimiter.recordFailure(clientKey);
    const fail3 = rateLimiter.recordFailure(clientKey);

    expect(fail3.isBlocked).toBe(true);
    expect(fail3.remainingAttempts).toBe(0);
    expect(fail3.retryAfterSeconds > 0).toBeTruthy();

    const checkBlocked = rateLimiter.check(clientKey);
    expect(checkBlocked.isBlocked).toBe(true);

    // Reset clears block
    rateLimiter.reset(clientKey);
    expect(rateLimiter.check(clientKey).isBlocked).toBe(false);
  });

  // Test 4: Tampering & Cryptographic Signature Check
  it('4. should detect tampered signatures on guest passes', () => {
    const manager = new TokenManager({ secretKey: 'super-secure-secret' });
    const pass = manager.createGuestPass({
      eventId: sampleEvent.id,
      guestId: 'guest_103',
    });

    const validSig = manager.generateSignature({
      eventId: pass.eventId,
      guestId: pass.guestId,
      tableNumber: pass.tableNumber,
      expiresAt: pass.expiresAt,
      shortCode: pass.shortCode,
    });

    const checkValid = manager.verifyPass(pass, { signature: validSig });
    expect(checkValid.isValid).toBe(true);

    // Tampered signature
    const checkTampered = manager.verifyPass(pass, { signature: 'fake_tampered_sig' });
    expect(checkTampered.isValid).toBe(false);
    expect(checkTampered.error?.includes('không hợp lệ')).toBeTruthy();
  });

  // Test 5: Vietnam Mobile Phone Number Validation
  it('5. should validate and normalize standard Vietnamese 10-digit mobile numbers', () => {
    // Valid formats
    const v1 = validateVietnamPhone('0901234567');
    expect(v1.isValid).toBe(true);
    expect(v1.normalized).toBe('0901234567');

    const v2 = validateVietnamPhone('+84 98 123 4567');
    expect(v2.isValid).toBe(true);
    expect(v2.normalized).toBe('0981234567');

    const v3 = validateVietnamPhone('039.876.5432');
    expect(v3.isValid).toBe(true);
    expect(v3.normalized).toBe('0398765432');

    const v4 = validateVietnamPhone('84771234567');
    expect(v4.isValid).toBe(true);
    expect(v4.normalized).toBe('0771234567');

    // Invalid numbers
    expect(validateVietnamPhone('0123456789').isValid).toBe(false); // old 11-digit prefix or non-mobile
    expect(validateVietnamPhone('09012345').isValid).toBe(false); // too short
    expect(validateVietnamPhone('not-a-number').isValid).toBe(false);
    expect(validateVietnamPhone('').isValid).toBe(false);
  });

  // Test 6: Lead Form Validation with Zod
  it('6. should validate lead submission form and require marketing consent', async () => {
    const pass = generateGuestQrToken(sampleEvent.id);

    // Missing consent
    const invalidSubmission = {
      fullName: 'Nguyễn Văn A',
      phoneNumber: '0901234567',
      email: 'nguyenvana@example.com',
      company: 'T-RED Media',
      consentMarketing: false, // Must be true!
    };

    const res1 = await captureLead(pass, invalidSubmission);
    expect(res1.success).toBe(false);
    expect(res1.accessTier).toBe('PREVIEW_LOCKED');
    expect(res1.error || res1.fieldErrors?.consentMarketing).toBeTruthy();

    // Invalid email
    const invalidEmailSubmission = {
      fullName: 'Nguyễn Văn A',
      phoneNumber: '0901234567',
      email: 'not-an-email',
      consentMarketing: true,
    };
    const res2 = await captureLead(pass, invalidEmailSubmission);
    expect(res2.success).toBe(false);
    expect(res2.fieldErrors?.email).toBeTruthy();
  });

  // Test 7: Block 4K download when pass is PREVIEW_LOCKED
  it('7. should block 4K download request when guest has not unlocked pass', () => {
    const pass = generateGuestQrToken(sampleEvent.id);
    const signer = new StorageSigner();

    expect(pass.accessTier).toBe('PREVIEW_LOCKED');

    // Trying to explicitly request 4K download while locked must throw UnauthorizedTierError
    expect(() => {
        signer.generateDownloadUrl(sampleVideoItem, pass, { requestedTier: 'UNLOCKED_4K' });
      }, 'Khách chưa mở khóa quyền tải file 4K').toThrow(UnauthorizedTierError);

    // Default request returns 720p watermarked preview
    const previewResult = signer.generateDownloadUrl(sampleVideoItem, pass);
    expect(previewResult.tier).toBe('PREVIEW_LOCKED');
    expect(previewResult.isWatermarked).toBe(true);
    expect(previewResult.fileName.startsWith('preview_watermarked')).toBeTruthy();
  });

  // Test 8: Unlock 4K access after successful lead capture
  it('8. should unlock 4K download access tier after valid lead capture', async () => {
    const pass = generateGuestQrToken(sampleEvent.id, 'guest_202', 'Bàn 12');
    const gatekeeper = new LeadGatekeeper();

    let callbackCalled = false;
    const validSubmission = {
      fullName: 'Phạm Minh Khang',
      phoneNumber: '0912.345.678',
      email: 'khang.pham@vinfast.vn',
      company: 'VinFast Corporation',
      jobTitle: 'Giám Đốc Marketing',
      consentMarketing: true,
    };

    const result = await gatekeeper.processLeadCapture(pass, validSubmission, {
      clientIp: '118.69.182.10',
      userAgent: 'Mozilla/5.0 iPhone',
      unlockedMediaIds: [sampleVideoItem.id, samplePhotoItem.id],
      onLeadCaptured: () => {
        callbackCalled = true;
      },
    });

    expect(result.success).toBe(true);
    expect(result.accessTier).toBe('UNLOCKED_4K');
    expect(result.updatedPass.leadCaptured).toBe(true);
    expect(result.updatedPass.accessTier).toBe('UNLOCKED_4K');
    expect(callbackCalled).toBe(true);
    expect(result.leadRecord?.leadData.phoneNumber).toBe('0912345678');
    expect(result.leadRecord?.leadData.company).toBe('VinFast Corporation');

    // Pass is now unlocked
    expect(gatekeeper.isUnlocked(result.updatedPass)).toBe(true);
  });

  // Test 9: Generate 4K Presigned Download URL
  it('9. should generate uncompressed 4K 240fps MP4 presigned download URL for unlocked pass', () => {
    const unlockedPass: GuestAccessPass = {
      ...generateGuestQrToken(sampleEvent.id),
      accessTier: 'UNLOCKED_4K',
      leadCaptured: true,
    };

    const downloadResult = generateDownloadUrl(sampleVideoItem, unlockedPass);

    expect(downloadResult.tier).toBe('UNLOCKED_4K');
    expect(downloadResult.isWatermarked).toBe(false);
    expect(downloadResult.contentType).toBe('video/mp4');
    expect(downloadResult.fileName.includes('Glambot_4K_240fps')).toBeTruthy();
    expect(downloadResult.url.includes('tier=UNLOCKED_4K')).toBeTruthy();
    expect(downloadResult.url.includes('sig=')).toBeTruthy();

    // Verify signature integrity
    const signer = new StorageSigner();
    const verifyUrl = signer.verifySignedUrl(downloadResult.url);
    expect(verifyUrl.isValid).toBe(true);
  });

  // Test 10: Generate 24MP Photo Full-Res Download URL
  it('10. should generate full-resolution 24MP JPEG presigned download URL for photo item', () => {
    const downloadResult = generateDownloadUrl(samplePhotoItem, 'UNLOCKED_4K');

    expect(downloadResult.tier).toBe('UNLOCKED_4K');
    expect(downloadResult.isWatermarked).toBe(false);
    expect(downloadResult.contentType).toBe('image/jpeg');
    expect(downloadResult.fileName.includes('Photobooth_24MP')).toBeTruthy();
  });

  // Test 11: Watermark & Overlay Frame Generation
  it('11. should compute 9:16 safe zones and generate branded SVG overlay frame', () => {
    const safeZones = WatermarkEngine.calculateSafeZones('9:16', { width: 1080, height: 1920 });

    expect(safeZones.topSafePx).toBe(120);
    expect(safeZones.bottomSafePx).toBe(220);
    expect(safeZones.rightSafePx).toBe(88);
    expect(safeZones.leftSafePx).toBe(48);
    expect(safeZones.usableWidth).toBe(1080 - 48 - 88);

    const svgTemplate = generateOverlaySvgTemplate({
      eventName: 'VinFast VF9 VIP Gala',
      sponsorName: 'T-RED Media & fotobooth.vn',
      eventDate: '10.10.2026',
      previewMode: true,
    });

    expect(svgTemplate.includes('<svg')).toBeTruthy();
    expect(svgTemplate.includes('VINFAST VF9 VIP GALA')).toBeTruthy();
    expect(svgTemplate.includes('PREVIEW WATERMARK')).toBeTruthy();
    expect(svgTemplate.includes('SCAN QR ON K80 PRINT TO GET 4K')).toBeTruthy();
  });

  // Test 12: Viral Social Share Payload Generation
  it('12. should generate viral 9:16 story sharing payloads for TikTok, Instagram Reels and OpenGraph', () => {
    const pass = generateGuestQrToken(sampleEvent.id);
    const sharePayload = generateSocialSharePayload(sampleVideoItem, sampleEvent, pass, {
      customHashtags: ['#GlambotDaNang', '#VinFastVIP'],
    });

    expect(sharePayload.openGraphUrl).toBe(pass.fullShortUrl);
    expect(sharePayload.hashtags.includes('#VinFastGala2026')).toBeTruthy();
    expect(sharePayload.hashtags.includes('#GlambotDaNang')).toBeTruthy();
    expect(sharePayload.platformTargets.FACEBOOK_STORY.shareUrl.includes('facebook.com/sharer')).toBeTruthy();
    expect(sharePayload.platformTargets.ZALO.shareUrl.includes('sp.zalo.me')).toBeTruthy();
    expect(sharePayload.platformTargets.TIKTOK.shareUrl.includes('tiktok.com')).toBeTruthy();

    const metaTags = generateOpenGraphMetaTags(sharePayload);
    expect(metaTags.includes('<meta property="og:type" content="video.other" />')).toBeTruthy();
    expect(metaTags.includes('og:video')).toBeTruthy();
    expect(metaTags.includes('twitter:card')).toBeTruthy();
  });
});
