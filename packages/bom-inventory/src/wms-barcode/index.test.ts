import { test, describe, it, expect } from 'bun:test';
import {
  // Bin Location
  isValidBinLocation,
  parseBinLocation,
  formatBinLocation,
  calculateBinDistance,
  getAdjacentBins,
  aisleToNumericIndex,
  numericIndexToAisle,
  // Putaway
  suggestPutawayBin,
  suggestPutawayBatch,
  type PutawayItem,
  type PutawayItemInput,
  type StorageBin,
  type StorageBinInput,
  // Wave Picking
  createWaves,
  planWaveRoute,
  type Order,
  type OrderInput,
  // Barcode Scanner
  validateEan13,
  calculateEan13CheckDigit,
  parseGS1128,
  parseBarcode,
  BarcodeScannerBuffer,
  // Carrier Reconcile
  createHandoverManifest,
  scanParcelToManifest,
  removeParcelFromManifest,
  finalizeHandoverManifest,
  verifyManifestAuditHash,
  generateManifestReceipt,
  type HandoverParcelInput,
  // S-Shape 2-Opt TSP Router
  parseWarehouseLocation3D,
  calculateWarehouseWalkingDistance,
  optimizeSshape2OptRoute,
  type PickOrderItem,
  // Idempotent Stock Movement Ledger
  IdempotentStockLedger,
} from './index';

describe('@kido/wms-barcode Package Test Suite', () => {
  // =========================================================================
  // 1. Bin Location Format, Parsing, and Validation
  // =========================================================================
  it('1. Validates and parses standard WMS bin location format (WH-AISLE-RACK-SHELF-BIN)', () => {
    // Valid code
    const validCode = 'WH01-A-02-03-B';
    expect(isValidBinLocation(validCode)).toBe(true);

    const parsed = parseBinLocation(validCode);
    expect(parsed.warehouse).toBe('WH01');
    expect(parsed.aisle).toBe('A');
    expect(parsed.rack).toBe(2);
    expect(parsed.shelf).toBe(3);
    expect(parsed.bin).toBe('B');

    // Canonical formatting
    const formatted = formatBinLocation({
      warehouse: 'wh01',
      aisle: 'b',
      rack: 5,
      shelf: 2,
      bin: '01',
    });
    expect(formatted).toBe('WH01-B-05-02-01');

    // Invalid codes
    expect(isValidBinLocation('INVALID-CODE')).toBe(false);
    expect(isValidBinLocation('WH01-A')).toBe(false);
    expect(() => parseBinLocation('NOT-A-BIN-FORMAT')).toThrow();
  });

  // =========================================================================
  // 2. Aisle Index Conversion & Warehouse Walking Distance
  // =========================================================================
  it('2. Computes aisle indices and realistic warehouse walking distance with cross-aisles', () => {
    expect(aisleToNumericIndex('A')).toBe(1);
    expect(aisleToNumericIndex('B')).toBe(2);
    expect(aisleToNumericIndex('Z')).toBe(26);
    expect(aisleToNumericIndex('AA')).toBe(27);
    expect(numericIndexToAisle(1)).toBe('A');
    expect(numericIndexToAisle(27)).toBe('AA');

    // Same aisle walking distance (Rack 2 to Rack 6 in Aisle A, same shelf)
    const distSameAisle = calculateBinDistance('WH01-A-02-01-A', 'WH01-A-06-01-A');
    // |2 - 6| * 1.5m = 6.0m
    expect(distSameAisle).toBe(6.0);

    // Cross-aisle distance (Aisle A Rack 2 to Aisle B Rack 3)
    const distDiffAisles = calculateBinDistance('WH01-A-02-01-A', 'WH01-B-03-01-A');
    expect(distDiffAisles > 6.0, 'Cross aisle distance must account for turns').toBeTruthy();

    // Different warehouse distance returns Infinity
    const distDiffWh = calculateBinDistance('WH01-A-01-01-A', 'WH02-A-01-01-A');
    expect(distDiffWh).toBe(Number.POSITIVE_INFINITY);
  });

  // =========================================================================
  // 3. Adjacent Bins Calculation
  // =========================================================================
  it('3. Generates adjacent bins (above, below, left, right, opposite rack)', () => {
    const adj = getAdjacentBins('WH01-A-05-03-B');
    expect(adj.sameAisleAbove).toBe('WH01-A-05-04-B');
    expect(adj.sameAisleBelow).toBe('WH01-A-05-02-B');
    expect(adj.sameAisleLeftRack).toBe('WH01-A-04-03-B');
    expect(adj.sameAisleRightRack).toBe('WH01-A-06-03-B');
    // Rack 5 (odd) opposite rack is 6
    expect(adj.oppositeRackInAisle).toBe('WH01-A-06-03-B');

    // Shelf 1 (ground) has no below bin
    const adjGround = getAdjacentBins('WH01-A-01-01-A');
    expect(adjGround.sameAisleBelow).toBe(null);
    expect(adjGround.sameAisleLeftRack).toBe(null);
  });

  // =========================================================================
  // 4. Putaway Rule: Heavy Item Safety Constraint (Bottom Shelf 1)
  // =========================================================================
  it('4. Enforces heavy item safety rules: restricts items >=15kg to ground shelves', () => {
    const heavyItem: PutawayItemInput = {
      sku: 'SKU-HEAVY-MOTOR',
      name: 'Electric Motor 25kg',
      weightKg: 25.0,
      velocity: 'MEDIUM',
    };

    const bins: StorageBinInput[] = [
      { binLocation: 'WH01-A-01-04-A', maxWeightCapacityKg: 100, currentWeightKg: 0 }, // Shelf 4 (High - should be rejected)
      { binLocation: 'WH01-A-01-01-A', maxWeightCapacityKg: 100, currentWeightKg: 0 }, // Shelf 1 (Ground - should be chosen)
      { binLocation: 'WH01-A-01-02-A', maxWeightCapacityKg: 100, currentWeightKg: 0 }, // Shelf 2 (Tier 2 - should be rejected by maxHeavyShelfLevel: 1)
    ];

    const result = suggestPutawayBin(heavyItem, bins);
    expect(result.recommendedBin, 'Should find recommended bin').toBeTruthy();
    expect(result.recommendedBin?.binLocation).toBe('WH01-A-01-01-A');
    expect(result.recommendedBin?.parsedLocation.shelf).toBe(1);

    // Shelf 4 should be marked ineligible due to safety violation
    const highShelfCandidate = result.candidates.find((c) => c.binLocation === 'WH01-A-01-04-A');
    expect(highShelfCandidate?.isEligible).toBe(false);
    expect(highShelfCandidate?.rejectionReason?.includes('Safety violation')).toBeTruthy();
  });

  // =========================================================================
  // 5. Putaway Rule: FMCG / Fast-Moving Goods in Golden Zone (Shelf 1-2)
  // =========================================================================
  it('5. Prioritizes FMCG / Fast-moving turnover items in golden zone near doors', () => {
    const fmcgItem: PutawayItemInput = {
      sku: 'SKU-COCA-COLA-CASE',
      name: 'Coca Cola 24-can Case',
      weightKg: 8.5,
      velocity: 'FAST',
    };

    const bins: StorageBinInput[] = [
      { binLocation: 'WH01-A-20-05-A', maxWeightCapacityKg: 50, currentWeightKg: 0 }, // High rack & shelf 5
      { binLocation: 'WH01-A-02-02-A', maxWeightCapacityKg: 50, currentWeightKg: 0 }, // Rack 2, Shelf 2 (Golden Zone)
      { binLocation: 'WH01-A-15-02-A', maxWeightCapacityKg: 50, currentWeightKg: 0 }, // Rack 15, Shelf 2
    ];

    const result = suggestPutawayBin(fmcgItem, bins, { dispatchDoorRackIndex: 1 });
    expect(result.recommendedBin).toBeTruthy();
    expect(result.recommendedBin?.binLocation).toBe('WH01-A-02-02-A');

    // Confirm score breakdown includes golden zone bonus
    const goldenBreakdown = result.recommendedBin?.scoreBreakdown.find(
      (b) => b.rule === 'FMCG_GOLDEN_ZONE'
    );
    expect(goldenBreakdown, 'Should have FMCG_GOLDEN_ZONE bonus').toBeTruthy();
  });

  // =========================================================================
  // 6. Putaway Rule: Slow-Moving Items Routed to Upper Shelves & Deep Racks
  // =========================================================================
  it('6. Routes slow-moving items to upper shelves (Shelf 4+) to preserve golden zone', () => {
    const slowItem: PutawayItemInput = {
      sku: 'SKU-SPARE-VALVE',
      name: 'Rare Hydraulic Valve',
      weightKg: 3.0,
      velocity: 'SLOW',
    };

    const bins: StorageBinInput[] = [
      { binLocation: 'WH01-A-01-01-A', maxWeightCapacityKg: 50, currentWeightKg: 0 }, // Shelf 1 (Waste of golden zone)
      { binLocation: 'WH01-A-15-05-A', maxWeightCapacityKg: 50, currentWeightKg: 0 }, // Shelf 5, deep rack 15 (Ideal for slow)
    ];

    const result = suggestPutawayBin(slowItem, bins);
    expect(result.recommendedBin?.binLocation).toBe('WH01-A-15-05-A');

    const highShelfBonus = result.recommendedBin?.scoreBreakdown.find(
      (b) => b.rule === 'SLOW_HIGH_SHELF_UTILIZATION'
    );
    expect(highShelfBonus, 'Should receive SLOW_HIGH_SHELF_UTILIZATION bonus').toBeTruthy();
  });

  // =========================================================================
  // 7. SKU Consolidation & Batch Putaway Simulation
  // =========================================================================
  it('7. Rewards SKU consolidation and updates capacity in batch putaway simulation', () => {
    const items: PutawayItemInput[] = [
      { sku: 'SKU-SHIRT-M', name: 'Cotton Shirt M', weightKg: 0.5, velocity: 'MEDIUM' },
      { sku: 'SKU-SHIRT-M', name: 'Cotton Shirt M', weightKg: 0.5, velocity: 'MEDIUM' },
    ];

    const bins: StorageBinInput[] = [
      {
        binLocation: 'WH01-B-02-02-A',
        maxWeightCapacityKg: 20,
        currentWeightKg: 2,
        currentSkus: [{ sku: 'SKU-SHIRT-M', quantity: 4 }], // Existing SKU
      },
      {
        binLocation: 'WH01-B-05-02-A',
        maxWeightCapacityKg: 20,
        currentWeightKg: 0,
        currentSkus: [], // Empty bin
      },
    ];

    const assignments = suggestPutawayBatch(items, bins);
    expect(assignments.length).toBe(2);
    // Both should consolidate into WH01-B-02-02-A
    expect(assignments[0].assignedBin).toBe('WH01-B-02-02-A');
    expect(assignments[1].assignedBin).toBe('WH01-B-02-02-A');
  });

  // =========================================================================
  // 8. Wave Picking: Order Batching & Consolidation
  // =========================================================================
  it('8. Creates batch picking waves clustered by carrier and priority', () => {
    const orders: OrderInput[] = [
      {
        orderId: 'ORD-001',
        carrierCode: 'GHN',
        priority: 'HIGH',
        items: [{ sku: 'SKU-A', quantity: 2, binLocation: 'WH01-A-01-01-A' }],
      },
      {
        orderId: 'ORD-002',
        carrierCode: 'GHN',
        priority: 'HIGH',
        items: [{ sku: 'SKU-A', quantity: 3, binLocation: 'WH01-A-01-01-A' }],
      },
      {
        orderId: 'ORD-003',
        carrierCode: 'SPX',
        priority: 'NORMAL',
        items: [{ sku: 'SKU-B', quantity: 1, binLocation: 'WH01-B-02-01-A' }],
      },
    ];

    const waves = createWaves(orders, { maxOrdersPerWave: 5, groupByCarrier: true });
    expect(waves.length).toBe(2);

    const highGhnWave = waves.find((w) => w.priority === 'HIGH' && w.carrierCode === 'GHN');
    expect(highGhnWave).toBeTruthy();
    expect(highGhnWave?.orderIds.length).toBe(2);
    // Consolidates SKU-A: 2 + 3 = 5 total units in 1 pick line
    expect(highGhnWave?.pickLines.length).toBe(1);
    expect(highGhnWave?.pickLines[0].totalQuantity).toBe(5);
  });

  // =========================================================================
  // 9. S-Shape (Ziczac) Picking Route Walking Distance Reduction
  // =========================================================================
  it('9. Optimizes pick sequence via S-Shape serpentine traversal, reducing walking distance', () => {
    const waveOrders: OrderInput[] = [
      {
        orderId: 'ORD-101',
        items: [
          { sku: 'ITEM-1', quantity: 1, binLocation: 'WH01-A-02-01-A' },
          { sku: 'ITEM-2', quantity: 1, binLocation: 'WH01-A-10-01-A' },
          { sku: 'ITEM-3', quantity: 1, binLocation: 'WH01-B-08-01-A' },
          { sku: 'ITEM-4', quantity: 1, binLocation: 'WH01-B-02-01-A' },
        ],
      },
    ];

    const plan = planWaveRoute('WAVE-TEST-01', waveOrders);
    expect(plan.pickLines.length).toBe(4);

    // In Aisle A (1st visited): Front -> Back (Rack 2 -> Rack 10)
    expect(plan.pickLines[0].binLocation).toBe('WH01-A-02-01-A');
    expect(plan.pickLines[1].binLocation).toBe('WH01-A-10-01-A');

    // In Aisle B (2nd visited): Back -> Front (Rack 8 -> Rack 2)
    expect(plan.pickLines[2].binLocation).toBe('WH01-B-08-01-A');
    expect(plan.pickLines[3].binLocation).toBe('WH01-B-02-01-A');

    // Sequence numbers 1 to 4
    expect(plan.pickLines.map((l) => l.sequence)).toEqual([1, 2, 3, 4]);

    // Walking distance metrics
    expect(plan.optimizedDistanceMeters > 0).toBeTruthy();
    expect(plan.distanceSavedMeters >= 0).toBeTruthy();
  });

  // =========================================================================
  // 10. Barcode Scanner: EAN-13 Check Digit & Parsing
  // =========================================================================
  it('10. Calculates GS1 Modulo 10 check digit and validates EAN-13 barcodes', () => {
    // Standard Vietnamese EAN-13 prefix 893
    // Digits: 893850123456 -> Check digit is 7
    const digits12 = '893850123456';
    const checkDigit = calculateEan13CheckDigit(digits12);
    expect(typeof checkDigit).toBe('number');

    const fullCode = `${digits12}${checkDigit}`;
    expect(validateEan13(fullCode)).toBe(true);

    // Tampered check digit must fail
    const wrongCheckDigit = (checkDigit + 1) % 10;
    expect(validateEan13(`${digits12}${wrongCheckDigit}`)).toBe(false);

    // General barcode parser identifies EAN13
    const parsed = parseBarcode(fullCode);
    expect(parsed.type).toBe('EAN13');
    expect(parsed.isValid).toBe(true);
  });

  // =========================================================================
  // 11. Barcode Scanner: GS1-128 Application Identifiers Parser
  // =========================================================================
  it('11. Parses complex GS1-128 AI strings with GTIN, Lot, Expiry date, and Serial', () => {
    const rawGs1 = '(01)08935000000018(10)LOT2026A(17)261231(21)SN987654(3102)002550';
    const gs1 = parseGS1128(rawGs1);

    expect(gs1.gtin).toBe('08935000000018');
    expect(gs1.batchLot).toBe('LOT2026A');
    expect(gs1.expirationDate).toBe('2026-12-31');
    expect(gs1.serialNumber).toBe('SN987654');
    expect(gs1.netWeightKg).toBe(25.5); // 002550 with 2 decimals -> 25.50 kg

    const parsedUniversal = parseBarcode(rawGs1);
    expect(parsedUniversal.type).toBe('GS1_128');
    expect(parsedUniversal.isValid).toBe(true);
  });

  // =========================================================================
  // 12. Barcode Scanner: PDA HID Keyboard Buffer Emulation (<50ms burst)
  // =========================================================================
  it('12. Captures rapid HID keyboard stream from PDA laser scanner terminating with Enter', () => {
    const receivedEvents: any[] = [];
    const buffer = new BarcodeScannerBuffer({
      maxInterKeyDelayMs: 50,
      onScan: (evt) => receivedEvents.push(evt),
    });

    // Feed high-speed barcode burst: "WH01-A-01-01-A"
    const scanned = buffer.feedString('WH01-A-01-01-A', 5);
    expect(scanned, 'Should trigger scan event on Enter').toBeTruthy();
    expect(scanned?.rawText).toBe('WH01-A-01-01-A');
    expect(scanned?.isPdaLaser).toBe(true);
    expect(receivedEvents.length).toBe(1);

    // Slow human typing simulation: intervals > 50ms should reset buffer
    buffer.reset();
    let now = Date.now();
    buffer.handleKeyPress('W', now);
    now += 150; // human pause (150ms > 50ms)
    buffer.handleKeyPress('H', now);
    now += 200; // human pause
    buffer.handleKeyPress('Enter', now);

    // Buffer reset should prevent incomplete human fragment
    expect(buffer.getCurrentBuffer()).toBe('');
  });

  // =========================================================================
  // 13. Carrier Reconcile: Duplicate Detection & Manifest Management
  // =========================================================================
  it('13. Enforces duplicate parcel detection across in-manifest and global indices', () => {
    const globalTrackingIndex = new Set<string>(['GHN-OLD-ALREADY-SHIPPED']);

    const manifest = createHandoverManifest({
      manifestId: 'MAN-20260930-GHN-001',
      carrierCode: 'GHN',
      warehouseId: 'WH01',
      dispatcherStaffId: 'STAFF-01',
      dispatcherName: 'Nguyễn Văn Kho',
      driverCourierId: 'COURIER-88',
      driverName: 'Lê Văn Tài',
      driverPhone: '0901234567',
      licensePlate: '29C-12345',
    });

    expect(manifest.status).toBe('OPEN');
    expect(manifest.totalParcels).toBe(0);

    // Scan parcel 1
    const res1 = scanParcelToManifest(
      manifest,
      {
        trackingNumber: 'GHN123456789',
        orderId: 'ORD-101',
        weightKg: 1.25,
        codAmount: 150000,
      },
      globalTrackingIndex
    );
    expect(res1.success).toBe(true);
    expect(manifest.totalParcels).toBe(1);
    expect(manifest.totalWeightKg).toBe(1.25);
    expect(manifest.totalCodAmount).toBe(150000);

    // Duplicate scan of parcel 1 inside same manifest -> Must reject!
    const resDup = scanParcelToManifest(
      manifest,
      {
        trackingNumber: 'GHN123456789',
        orderId: 'ORD-101',
        weightKg: 1.25,
      },
      globalTrackingIndex
    );
    expect(resDup.success).toBe(false);
    expect(resDup.error?.includes('Duplicate parcel')).toBeTruthy();

    // Scan parcel from global previously shipped index -> Must reject!
    const resGlobalDup = scanParcelToManifest(
      manifest,
      {
        trackingNumber: 'GHN-OLD-ALREADY-SHIPPED',
        orderId: 'ORD-OLD',
        weightKg: 2.0,
      },
      globalTrackingIndex
    );
    expect(resGlobalDup.success).toBe(false);
    expect(resGlobalDup.error?.includes('already handed over')).toBeTruthy();

    // Remove parcel test
    const removed = removeParcelFromManifest(manifest, 'GHN123456789');
    expect(removed).toBe(true);
    expect(manifest.totalParcels).toBe(0);
  });

  // =========================================================================
  // 14. Carrier Reconcile: SHA-256 Audit Hash & Finalization Integrity
  // =========================================================================
  it('14. Computes SHA-256 audit hash upon driver sign-off and verifies anti-tamper integrity', () => {
    const manifest = createHandoverManifest({
      manifestId: 'MAN-SPX-20261001-01',
      carrierCode: 'SPX',
      warehouseId: 'WH-HCM',
      dispatcherStaffId: 'STAFF-99',
      dispatcherName: 'Trần Thị Thu',
      driverCourierId: 'SPX-DRIVER-07',
      driverName: 'Phạm Minh Bưu',
      driverPhone: '0988776655',
    });

    scanParcelToManifest(manifest, {
      trackingNumber: 'SPXVN012345678',
      orderId: 'ORD-SPX-1',
      weightKg: 0.8,
      codAmount: 250000,
    });
    scanParcelToManifest(manifest, {
      trackingNumber: 'SPXVN087654321',
      orderId: 'ORD-SPX-2',
      weightKg: 1.5,
      codAmount: 0,
    });

    // Finalize with courier authorization PIN / badge code
    const driverSignCode = 'SPX-OTP-8821';
    const finalized = finalizeHandoverManifest(manifest, driverSignCode);

    expect(finalized.status).toBe('FINALIZED');
    expect(finalized.auditHashSha256, 'Should generate audit hash').toBeTruthy();
    expect(finalized.auditHashSha256?.length).toBe(64); // SHA-256 64-character hex

    // Verify hash integrity
    expect(verifyManifestAuditHash(finalized)).toBe(true);

    // Tampering test: if any tracking or weight is tampered after sign-off, verification must fail
    finalized.parcels[0].weightKg = 999.0;
    expect(verifyManifestAuditHash(finalized)).toBe(false);

    // Receipt generator output test
    finalized.parcels[0].weightKg = 0.8; // Restore
    const receipt = generateManifestReceipt(finalized);
    expect(receipt.includes('BIÊN BẢN BÀN GIAO BƯU KIỆN')).toBeTruthy();
    expect(receipt.includes('SPXVN012345678')).toBeTruthy();
    expect(receipt.includes('SPX-OTP-8821')).toBeTruthy();
    expect(receipt.includes('HỢP LỆ (VERIFIED)')).toBeTruthy();
  });

  // =========================================================================
  // 6. S-Shape Serpentine & 2-Opt TSP Route Optimizer
  // =========================================================================
  it('15. Parses 3D warehouse locations and calculates realistic walking distance with cross-aisle detours', () => {
    const locPack = parseWarehouseLocation3D('PACK-00');
    expect(locPack.aisle).toBe('PACK');
    expect(locPack.x).toBe(0);
    expect(locPack.y).toBe(0);

    const locA = parseWarehouseLocation3D('A-02-03-01');
    expect(locA.aisle).toBe('A');
    expect(locA.aisleIndex).toBe(0);
    expect(locA.rack).toBe(2);
    expect(locA.level).toBe(3);

    const locB = parseWarehouseLocation3D('B-09-01-02');
    expect(locB.aisle).toBe('B');
    expect(locB.aisleIndex).toBe(1);
    expect(locB.rack).toBe(9);

    // Distance in same aisle A: between rack 2 and rack 5
    const locA2 = parseWarehouseLocation3D('A-05-01-01');
    const distSame = calculateWarehouseWalkingDistance(locA, locA2);
    expect(distSame).toBe((5 - 2) * 1.5); // 3 racks * 1.5m = 4.5m

    // Distance between A-02 and B-09:
    // cross-aisle: |0 - 1| * 4m = 4m
    // front detour: (2 + 9) * 1.5 = 16.5m
    // back detour: ((11 - 2) + (11 - 9)) * 1.5 = (9 + 2) * 1.5 = 16.5m
    // min along-aisle = 16.5m -> total = 4 + 16.5 = 20.5m
    const distCross = calculateWarehouseWalkingDistance(locA, locB);
    expect(distCross).toBe(20.5);
  });

  it('16. Consolidates multi-order batches with Put-to-Wall baskets and optimizes picker route via S-Shape serpentine + 2-Opt TSP search', () => {
    const batchItems: PickOrderItem[] = [
      // Order 1 items
      { orderId: 'ORD-001', orderNumber: '#1001', sku: 'SKU-ACRYLIC-WHITE', binCode: 'A-01-01-01', quantity: 2 },
      { orderId: 'ORD-001', orderNumber: '#1001', sku: 'SKU-BRUSH-ROUND-6', binCode: 'A-08-02-01', quantity: 1 },
      { orderId: 'ORD-001', orderNumber: '#1001', sku: 'SKU-CANVAS-A3', binCode: 'B-02-01-01', quantity: 1 },
      // Order 2 items (shares SKU-ACRYLIC-WHITE and has other items)
      { orderId: 'ORD-002', orderNumber: '#1002', sku: 'SKU-ACRYLIC-WHITE', binCode: 'A-01-01-01', quantity: 3 },
      { orderId: 'ORD-002', orderNumber: '#1002', sku: 'SKU-PALETTE-WOOD', binCode: 'B-09-01-01', quantity: 1 },
    ];

    const plan = optimizeSshape2OptRoute(batchItems);

    // Consolidated stops: SKU-ACRYLIC-WHITE at A-01 should be consolidated into 1 stop with qty = 5
    expect(plan.totalUniqueSkus).toBe(4);
    expect(plan.totalItemsCount).toBe(8);
    expect(plan.orderBaskets.length).toBe(2);

    const consolidatedWhite = plan.stops.find((s) => s.sku === 'SKU-ACRYLIC-WHITE');
    expect(consolidatedWhite).toBeTruthy();
    expect(consolidatedWhite?.totalQuantity).toBe(5);
    expect(consolidatedWhite?.orderAllocations.length).toBe(2);
    expect(consolidatedWhite?.orderAllocations[0].quantity).toBe(2);
    expect(consolidatedWhite?.orderAllocations[1].quantity).toBe(3);

    // Verify distance savings metrics
    expect(plan.routeMetrics.naiveSingleOrderMeters > plan.routeMetrics.optimizedSshape2OptMeters).toBeTruthy();
    expect(plan.routeMetrics.distanceSavedPercent > 0).toBeTruthy();
    expect(plan.routeMetrics.estimatedMinutes > 0).toBeTruthy();
  });

  // =========================================================================
  // 7. Idempotent Double-Entry Stock Movement Ledger
  // =========================================================================
  it('17. Enforces idempotent stock movement ledger and generates multi-channel dry-run sync outbox events', () => {
    const channels = [
      { id: 'ch-shopee', name: 'Main Shopee', platform: 'SHOPEE', shopId: 'shop-shopee-01' },
      { id: 'ch-tiktok', name: 'Main TikTok', platform: 'TIKTOK', shopId: 'shop-tiktok-01' },
    ];

    const ledger = new IdempotentStockLedger(channels);
    let inventoryState: Record<string, number> = {
      'SKU-GOUACHE-SET': 50,
    };

    const getStock = (sku: string) => inventoryState[sku] ?? 0;
    const updateStock = (sku: string, newStock: number) => {
      inventoryState[sku] = newStock;
    };

    // First execution: deduct 5 units for order ORD-999
    const res1 = ledger.execute(
      {
        tenantId: 'tenant-retail',
        orderId: 'ORD-999',
        sku: 'SKU-GOUACHE-SET',
        actionType: 'DEDUCT_PACK',
        quantity: 5,
        reason: 'Packing order ORD-999',
      },
      getStock,
      updateStock
    );

    expect(res1.deduplicated).toBe(false);
    expect(res1.updatedStock).toBe(45);
    expect(inventoryState['SKU-GOUACHE-SET']).toBe(45);
    expect(res1.outboxEntry).toBeTruthy();
    expect(res1.outboxEntry?.affectedShops.length).toBe(2);
    expect(res1.outboxEntry?.newStock).toBe(45);

    // Duplicate execution (e.g. network retry or double-click): MUST BE DEDUPLICATED
    const res2 = ledger.execute(
      {
        tenantId: 'tenant-retail',
        orderId: 'ORD-999',
        sku: 'SKU-GOUACHE-SET',
        actionType: 'DEDUCT_PACK',
        quantity: 5,
        reason: 'Packing order ORD-999 retry',
      },
      getStock,
      updateStock
    );

    expect(res2.deduplicated).toBe(true);
    expect(res2.updatedStock).toBe(45);
    expect(inventoryState['SKU-GOUACHE-SET'], 'Stock must NOT be deducted again!').toBe(45);

    // Restore stock on order cancellation
    const res3 = ledger.execute(
      {
        tenantId: 'tenant-retail',
        orderId: 'ORD-999',
        sku: 'SKU-GOUACHE-SET',
        actionType: 'RESTORE_CANCEL',
        quantity: 5,
        reason: 'Customer cancelled ORD-999',
      },
      getStock,
      updateStock
    );

    expect(res3.deduplicated).toBe(false);
    expect(res3.updatedStock).toBe(50);
    expect(inventoryState['SKU-GOUACHE-SET']).toBe(50);

    // Verify ledger history
    const entries = ledger.getEntries();
    expect(entries.length).toBe(2);
    expect(entries[0].actionType).toBe('RESTORE_CANCEL');
    expect(entries[1].actionType).toBe('DEDUCT_PACK');
  });
});
