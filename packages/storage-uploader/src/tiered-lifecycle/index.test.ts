import { describe, test, expect } from 'bun:test';
import {
  DEFAULT_COLD_COMPRESSION_FORMAT,
  DEFAULT_COLD_QUALITY,
  DEFAULT_ESTIMATED_COMPRESSION_RATIO,
  DEFAULT_HOT_TO_WARM_DAYS,
  DEFAULT_R2_HARD_CAP_BYTES_LIFECYCLE,
  DEFAULT_TIERED_LIFECYCLE_POLICY,
  DEFAULT_WARM_TO_COLD_DAYS,
  buildImgproxyColdTranscodeUrl,
  planLifecycleTransitions,
  resolveUploadTargetTier,
  resolveWaterfallAssetUrls,
  type StorageObjectMeta,
} from './index';

describe('3-Tier Zero-Cost Storage Lifecycle & Cold AVIF Archiver', () => {
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const BASE_NOW = 1770000000000; // Deterministic test timestamp

  // ==========================================
  // Test 1: Defaults & Configuration
  // ==========================================
  test('DEFAULT_TIERED_LIFECYCLE_POLICY contains 8.5GiB R2 cap, 90d/365d windows, and minAccessCountToStayHot=1 (0 views to demote)', () => {
    expect(DEFAULT_TIERED_LIFECYCLE_POLICY.r2HardCapBytes).toBe(DEFAULT_R2_HARD_CAP_BYTES_LIFECYCLE);
    expect(DEFAULT_TIERED_LIFECYCLE_POLICY.r2HardCapBytes).toBe(Math.floor(8.5 * 1024 * 1024 * 1024));
    expect(DEFAULT_TIERED_LIFECYCLE_POLICY.hotToWarmDays).toBe(90);
    expect(DEFAULT_TIERED_LIFECYCLE_POLICY.warmToColdDays).toBe(365);
    expect(DEFAULT_TIERED_LIFECYCLE_POLICY.minAccessCountToStayHot).toBe(1);
    expect(DEFAULT_TIERED_LIFECYCLE_POLICY.coldCompressionFormat).toBe('avif');
    expect(DEFAULT_TIERED_LIFECYCLE_POLICY.coldQuality).toBe(72);
    expect(DEFAULT_TIERED_LIFECYCLE_POLICY.estimatedCompressionRatio).toBe(0.22);
  });

  // ==========================================
  // Test 2: Placement Router on Upload (resolveUploadTargetTier)
  // ==========================================
  test('resolveUploadTargetTier routes to r2_hot when within R2 free-tier budget', () => {
    const incomingBytes = 2 * 1024 * 1024; // 2 MiB file
    const currentR2Bytes = 4 * 1024 * 1024 * 1024; // 4 GiB used

    // Positional signature
    const result = resolveUploadTargetTier(incomingBytes, currentR2Bytes);
    expect(result.targetTier).toBe('r2_hot');
    expect(result.tier).toBe('r2_hot');
    expect(result.allowedInR2).toBe(true);
    expect(result.reason).toMatch(/routed to r2_hot/);

    // Options object signature
    const optionsResult = resolveUploadTargetTier({
      incomingFileBytes: incomingBytes,
      r2CurrentUsedBytes: currentR2Bytes,
    });
    expect(optionsResult.targetTier).toBe('r2_hot');
    expect(optionsResult.allowedInR2).toBe(true);
  });

  test('resolveUploadTargetTier trips circuit breaker and falls back to ssd_warm when > 8.5 GiB', () => {
    const incomingBytes = 100 * 1024 * 1024; // 100 MiB
    const currentR2Bytes = Math.floor(8.45 * 1024 * 1024 * 1024); // 8.45 GiB + 100MB > 8.5 GiB

    const result = resolveUploadTargetTier(incomingBytes, currentR2Bytes);
    expect(result.targetTier).toBe('ssd_warm');
    expect(result.allowedInR2).toBe(false);
    expect(result.reason).toMatch(/circuit breaker tripped/i);
    expect(result.reason).toMatch(/fallback to ssd_warm/i);
  });

  test('resolveUploadTargetTier respects custom policy r2HardCapBytes', () => {
    const customCap = 500 * 1024 * 1024; // 500 MiB cap
    const incomingBytes = 50 * 1024 * 1024;
    const currentR2Bytes = 480 * 1024 * 1024; // 480MB + 50MB = 530MB > 500MB

    const result = resolveUploadTargetTier(incomingBytes, currentR2Bytes, {
      r2HardCapBytes: customCap,
    });
    expect(result.targetTier).toBe('ssd_warm');
    expect(result.allowedInR2).toBe(false);
  });

  // ==========================================
  // Test 3: Lifecycle Transition Planner (planLifecycleTransitions)
  // ==========================================
  test('planLifecycleTransitions demotes r2_hot objects only when idle >= 90 days AND accessCount30d === 0', () => {
    const testObjects: StorageObjectMeta[] = [
      {
        key: 'avatars/recent-active.jpg',
        sizeBytes: 1 * 1024 * 1024,
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 10 * MS_PER_DAY, // 10 days old (hot)
        accessCount30d: 12,
        currentTier: 'r2_hot',
      },
      {
        key: 'blog/old-niche-product.jpg',
        sizeBytes: 2 * 1024 * 1024,
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 120 * MS_PER_DAY, // 120 days old, but had 1 view (>= 1 stays hot!)
        accessCount30d: 1,
        currentTier: 'r2_hot',
      },
      {
        key: 'invoices/old-inactive-receipt.png',
        sizeBytes: 4 * 1024 * 1024,
        mimeType: 'image/png',
        createdAtMs: BASE_NOW - 95 * MS_PER_DAY, // 95 days old (>= 90d), 0 views -> DEMOTE to ssd_warm
        accessCount30d: 0,
        currentTier: 'r2_hot',
      },
    ];

    const plan = planLifecycleTransitions(testObjects, { nowMs: BASE_NOW });

    expect(plan.demotionsToWarm.length).toBe(1);
    const demotion = plan.demotionsToWarm[0];
    expect(demotion.key).toBe('invoices/old-inactive-receipt.png');
    expect(demotion.fromTier).toBe('r2_hot');
    expect(demotion.toTier).toBe('ssd_warm');
    expect(demotion.reason).toBe('age_and_inactivity');
    expect(demotion.originalSizeBytes).toBe(4 * 1024 * 1024);
    expect(plan.bytesReclaimedFromR2).toBe(4 * 1024 * 1024);
  });

  test('planLifecycleTransitions evicts coldest objects when R2 watermark is breached', () => {
    const capBytes = 10 * 1024 * 1024; // 10 MiB cap
    const testObjects: StorageObjectMeta[] = [
      {
        key: 'assets/file-a.jpg',
        sizeBytes: 4 * 1024 * 1024,
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 5 * MS_PER_DAY,
        accessCount30d: 200, // Very hot
        currentTier: 'r2_hot',
      },
      {
        key: 'assets/file-b.jpg',
        sizeBytes: 4 * 1024 * 1024,
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 8 * MS_PER_DAY,
        accessCount30d: 60, // Active (> 50), but colder than A
        currentTier: 'r2_hot',
      },
      {
        key: 'assets/file-c.jpg',
        sizeBytes: 4 * 1024 * 1024,
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 6 * MS_PER_DAY,
        accessCount30d: 70, // Active (> 50)
        currentTier: 'r2_hot',
      },
    ];
    // Total hot bytes = 12 MiB > 10 MiB cap. File B is coldest (accessCount: 60), should be evicted!

    const plan = planLifecycleTransitions(testObjects, {
      nowMs: BASE_NOW,
      policy: { r2HardCapBytes: capBytes },
    });

    expect(plan.demotionsToWarm.length).toBe(1);
    expect(plan.demotionsToWarm[0].key).toBe('assets/file-b.jpg');
    expect(plan.demotionsToWarm[0].reason).toBe('r2_capacity_watermark_breach');
    expect(plan.bytesReclaimedFromR2).toBe(4 * 1024 * 1024);
    expect(plan.r2UsageAfterBytes).toBe(8 * 1024 * 1024); // 12MB - 4MB = 8MB <= 10MB
  });

  test('planLifecycleTransitions archives warm SSD objects idle >= 365 days to cold HDD with AVIF transcode', () => {
    const testObjects: StorageObjectMeta[] = [
      {
        key: 'vault/recent-warm.jpg',
        sizeBytes: 3 * 1024 * 1024,
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 180 * MS_PER_DAY, // 180 days old (< 365d, stays warm)
        currentTier: 'ssd_warm',
      },
      {
        key: 'archive/annual-report-scan.jpg',
        sizeBytes: 10 * 1024 * 1024, // 10 MiB original JPEG
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 400 * MS_PER_DAY, // 400 days old (>= 365d, 0 views, archives to cold)
        currentTier: 'ssd_warm',
      },
    ];

    const plan = planLifecycleTransitions(testObjects, {
      nowMs: BASE_NOW,
      imgproxyBaseUrl: 'https://imgproxy.internal',
    });

    expect(plan.archivesToCold.length).toBe(1);
    const archive = plan.archivesToCold[0];
    expect(archive.key).toBe('archive/annual-report-scan.jpg');
    expect(archive.fromTier).toBe('ssd_warm');
    expect(archive.toTier).toBe('hdd_cold');
    expect(archive.reason).toBe('warm_retention_expired');
    expect(archive.originalSizeBytes).toBe(10 * 1024 * 1024);

    // 0.22 compression ratio -> 2.2 MiB AVIF (~78% savings)
    const expectedCompressedBytes = Math.round(10 * 1024 * 1024 * 0.22);
    expect(archive.estimatedCompressedSizeBytes).toBe(expectedCompressedBytes);
    expect(plan.bytesReclaimedFromSsd).toBe(10 * 1024 * 1024);
    expect(plan.estimatedHddBytesAdded).toBe(expectedCompressedBytes);
    expect(plan.netStorageSavingsBytes).toBe(10 * 1024 * 1024 - expectedCompressedBytes);

    expect(archive.imgproxyTranscodeUrl).toBe(
      'https://imgproxy.internal/unsafe/rs:fit:1600:1600:0/q:72/plain/archive/annual-report-scan.jpg@avif'
    );
    expect(archive.sourcePath).toBe('/media/hot/archive/annual-report-scan.jpg');
    expect(archive.targetPath).toBe('/media/cold/archive/annual-report-scan.jpg');
  });

  test('planLifecycleTransitions uses LRU (lastAccessedAtMs) + LFU (accessCount30d === 0) to keep evergreen best-seller photos warm and supports webp cold compression', () => {
    const testObjects: StorageObjectMeta[] = [
      {
        key: 'catalog/evergreen-bestseller-brush.jpg',
        sizeBytes: 5 * 1024 * 1024,
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 500 * MS_PER_DAY, // Uploaded 500 days ago!
        lastAccessedAtMs: BASE_NOW - 2 * MS_PER_DAY, // Viewed 2 days ago (LRU idle = 2d < 365d)
        accessCount30d: 1,
        currentTier: 'ssd_warm',
      },
      {
        key: 'catalog/abandoned-2025-promo.jpg',
        sizeBytes: 5 * 1024 * 1024,
        mimeType: 'image/jpeg',
        createdAtMs: BASE_NOW - 500 * MS_PER_DAY, // Uploaded 500 days ago
        lastAccessedAtMs: BASE_NOW - 380 * MS_PER_DAY, // Last viewed 380 days ago (LRU idle = 380d >= 365d)
        accessCount30d: 0,
        currentTier: 'ssd_warm',
      },
    ];

    const plan = planLifecycleTransitions(testObjects, {
      nowMs: BASE_NOW,
      imgproxyBaseUrl: 'https://imgproxy.internal',
      policy: {
        coldCompressionFormat: 'webp',
        coldQuality: 78,
      },
    });

    // Evergreen best-seller must STAY in ssd_warm; only abandoned promo is archived to hdd_cold
    expect(plan.archivesToCold.length).toBe(1);
    expect(plan.archivesToCold[0].key).toBe('catalog/abandoned-2025-promo.jpg');
    expect(plan.archivesToCold[0].imgproxyTranscodeUrl).toBe(
      'https://imgproxy.internal/unsafe/rs:fit:1600:1600:0/q:78/plain/catalog/abandoned-2025-promo.jpg@webp'
    );
  });

  // ==========================================
  // Test 4: Imgproxy Cold Compression URL Builder
  // ==========================================
  test('buildImgproxyColdTranscodeUrl builds canonical unsafe transcode URL with defaults', () => {
    const url = buildImgproxyColdTranscodeUrl('media/products/shoes-01.jpg');
    expect(url).toBe('/unsafe/rs:fit:1600:1600:0/q:72/plain/media/products/shoes-01.jpg@avif');
  });

  test('buildImgproxyColdTranscodeUrl handles custom quality, format, dimensions, and baseUrl', () => {
    const url = buildImgproxyColdTranscodeUrl('/uploads/banners/hero.png', {
      format: 'webp',
      quality: 85,
      maxDimension: 2048,
      imgproxyBaseUrl: 'https://images.example.com/',
    });
    expect(url).toBe(
      'https://images.example.com/unsafe/rs:fit:2048:2048:0/q:85/plain/uploads/banners/hero.png@webp'
    );
  });

  // ==========================================
  // Test 5: Waterfall URL Builder (resolveWaterfallAssetUrls)
  // ==========================================
  test('resolveWaterfallAssetUrls generates deterministic 3-tier fallback chain', () => {
    const config = {
      r2PublicBaseUrl: 'https://r2.cdn.example.com/',
      ssdBaseUrl: 'https://garage.internal/media/',
      hddBaseUrl: 'https://cold.internal/archive/',
      cdnProxyBaseUrl: 'https://media.khanhdp.com',
    };

    const waterfall = resolveWaterfallAssetUrls('catalog/product-42.jpg', config);

    // Array destructuring
    const [r2, ssd, hdd] = waterfall;
    expect(r2).toBe('https://r2.cdn.example.com/catalog/product-42.jpg');
    expect(ssd).toBe('https://garage.internal/media/catalog/product-42.jpg');
    expect(hdd).toBe('https://cold.internal/archive/catalog/product-42.jpg');

    // Named property access
    expect(waterfall.r2Url).toBe('https://r2.cdn.example.com/catalog/product-42.jpg');
    expect(waterfall.ssdUrl).toBe('https://garage.internal/media/catalog/product-42.jpg');
    expect(waterfall.hddUrl).toBe('https://cold.internal/archive/catalog/product-42.jpg');
    expect(waterfall.primaryUrl).toBe('https://r2.cdn.example.com/catalog/product-42.jpg');
    expect(waterfall.cdnProxyUrl).toBe('https://media.khanhdp.com/catalog/product-42.jpg');
  });
});
