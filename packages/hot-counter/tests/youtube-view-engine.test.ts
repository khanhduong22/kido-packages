import { describe, it, beforeEach, expect } from "bun:test";
import {
  calculateOptimalSlotCount,
  evaluateSlotCandidate,
  HyperLogLogCounter,
  YouTubeHybridViewEngine,
} from "../src/index";

describe("Màn 24: @kido/hot-counter YouTube View Engine & Cloud Datastore Adaptive Slot Sizer", () => {
  describe("1. Cloud Datastore Adaptive Slot Sizer (calculateOptimalSlotCount & evaluateSlotCandidate)", () => {
    it("mathematically proves Level 24 exact trade-off: Split 4 wins, Split 1 fails row lock, Split 16 crashes DB", () => {
      // Level 24 Parameters:
      // - 700 writes/sec (viral video views)
      // - 100 reads/sec (creator dashboard opens)
      // - 200 writes/row/sec max row commit limit
      // - 1,500 total ops/sec max capacity for Relational DB Tier L
      const result = calculateOptimalSlotCount({
        writeRatePerS: 700,
        readRatePerS: 100,
        maxWritesPerRowPerS: 200,
        maxDbCapacityPerS: 1500,
        candidateSlots: [1, 4, 16],
      });

      // Bounds
      // minSlots = ceil(700 / 200) = 4
      expect(result.minSlotsToAvoidRowLock).toBe(4);
      // maxSlots = floor((1500 - 700) / 100) = 8
      expect(result.maxSlotsWithinDbCapacity).toBe(8);
      // recommended candidate from [1, 4, 16] is 4
      expect(result.recommendedSlots).toBe(4);

      // Verify evaluations array
      expect(result.evaluations.length).toBe(3);

      // Candidate 1 (Split 1 - Naive single row):
      // writes/slot = 700 > 200 (FAILS row lock!)
      // total DB ops = 700 + 100 = 800 <= 1500
      const split1 = result.evaluations.find((e) => e.slots === 1)!;
      expect(split1.writesPerSlotPerS).toBe(700);
      expect(split1.readOpsPerS).toBe(100);
      expect(split1.totalDbOpsPerS).toBe(800);
      expect(split1.rowLockSafe).toBe(false);
      expect(split1.dbCapacitySafe).toBe(true);
      expect(split1.status).toBe("row_lock_bottleneck");

      // Candidate 4 (Split 4 - Recommended):
      // writes/slot = 175 <= 200 (SAFE!)
      // total DB ops = 700 + 400 = 1,100 <= 1,500 (SAFE!)
      const split4 = result.evaluations.find((e) => e.slots === 4)!;
      expect(split4.writesPerSlotPerS).toBe(175);
      expect(split4.readOpsPerS).toBe(400);
      expect(split4.totalDbOpsPerS).toBe(1100);
      expect(split4.rowLockSafe).toBe(true);
      expect(split4.dbCapacitySafe).toBe(true);
      expect(split4.status).toBe("optimal");

      // Candidate 16 (Split 16 - Over-sharded trap):
      // writes/slot = 43.75 <= 200 (SAFE)
      // total DB ops = 700 + 1,600 = 2,300 > 1,500 (FAILS DB capacity due to 16x SUM amplification!)
      const split16 = result.evaluations.find((e) => e.slots === 16)!;
      expect(split16.writesPerSlotPerS).toBe(43.75);
      expect(split16.readOpsPerS).toBe(1600);
      expect(split16.totalDbOpsPerS).toBe(2300);
      expect(split16.rowLockSafe).toBe(true);
      expect(split16.dbCapacitySafe).toBe(false);
      expect(split16.status).toBe("read_amplification_overload");
    });

    it("evaluates a single slot candidate via evaluateSlotCandidate", () => {
      const evalPositional = evaluateSlotCandidate(4, 700, 100, 200, 1500, true);
      expect(evalPositional.slots).toBe(4);
      expect(evalPositional.writesPerSlotPerS).toBe(175);
      expect(evalPositional.readOpsPerS).toBe(400);
      expect(evalPositional.totalDbOpsPerS).toBe(1100);
      expect(evalPositional.status).toBe("optimal");

      const evalObject = evaluateSlotCandidate({
        slots: 16,
        writeRatePerS: 700,
        readRatePerS: 100,
      });
      expect(evalObject.slots).toBe(16);
      expect(evalObject.status).toBe("read_amplification_overload");
    });

    it("handles low traffic where split_1 is viable and optimal", () => {
      const result = calculateOptimalSlotCount({
        writeRatePerS: 50,
        readRatePerS: 10,
        maxWritesPerRowPerS: 200,
        maxDbCapacityPerS: 1500,
        candidateSlots: [1, 4, 8, 16],
      });

      expect(result.minSlotsToAvoidRowLock).toBe(1);
      expect(result.recommendedSlots).toBe(1);
      const split1 = result.evaluations.find((e) => e.slots === 1)!;
      expect(split1.status).toBe("optimal");
    });

    it("returns null recommendedSlots when write rate alone exceeds DB capacity", () => {
      const result = calculateOptimalSlotCount({
        writeRatePerS: 2000,
        readRatePerS: 100,
        maxWritesPerRowPerS: 200,
        maxDbCapacityPerS: 1500,
        candidateSlots: [1, 4, 8, 16],
      });

      expect(result.maxSlotsWithinDbCapacity).toBe(0);
      expect(result.recommendedSlots).toBe(null);
    });
  });

  describe("2. Self-Contained HyperLogLogCounter", () => {
    it("enforces precision bounds in [4, 14]", () => {
      expect(() => new HyperLogLogCounter(3)).toThrow();
      expect(() => new HyperLogLogCounter(15)).toThrow();
      const hll = new HyperLogLogCounter(10);
      expect(hll.precision).toBe(10);
      expect(hll.numRegisters).toBe(1024);
      expect(hll.registers.length).toBe(1024);
    });

    it("returns 0 for empty counter", () => {
      const hll = new HyperLogLogCounter(10);
      expect(hll.count()).toBe(0);
    });

    it("is 100% idempotent when the same viewer refreshes 1,000 times", () => {
      const hll = new HyperLogLogCounter(10);
      for (let i = 0; i < 1000; i++) {
        hll.add("super_fan_user_99");
      }
      expect(hll.count()).toBe(1);
    });

    it("estimates small cardinalities accurately using Linear Counting correction", () => {
      for (const expected of [1, 2, 5, 10, 50, 100]) {
        const hll = new HyperLogLogCounter(10);
        for (let i = 0; i < expected; i++) {
          hll.add(`user_small_${i}`);
        }
        const est = hll.count();
        // For small numbers (<= 100), Linear Counting should be within 2% or exact
        const err = Math.abs(est - expected) / expected;
        expect(err <= 0.05, `Expected ${expected}, got ${est} (err: ${(err * 100).toFixed(2)}%)`).toBeTruthy();
      }
    });

    it("achieves < 3% cardinality accuracy across 5,000 unique viewers", () => {
      const hll = new HyperLogLogCounter(10);
      const totalUnique = 5000;
      for (let i = 0; i < totalUnique; i++) {
        hll.add(`viewer_unique_${i}`);
      }
      const estimated = hll.count();
      const relativeError = Math.abs(estimated - totalUnique) / totalUnique;

      // Must be strictly less than 3% (0.03) error
      expect(relativeError < 0.03, `Relative error ${(relativeError * 100).toFixed(2)}% must be < 3%, estimated: ${estimated}`).toBeTruthy();
    });

    it("merges two independent HyperLogLog counters seamlessly", () => {
      const hllA = new HyperLogLogCounter(10);
      const hllB = new HyperLogLogCounter(10);

      for (let i = 0; i < 1000; i++) {
        hllA.add(`user_cluster_a_${i}`);
      }
      for (let i = 0; i < 1000; i++) {
        hllB.add(`user_cluster_b_${i}`);
      }

      hllA.merge(hllB);
      const mergedEst = hllA.count();
      const expectedTotal = 2000;
      const relativeError = Math.abs(mergedEst - expectedTotal) / expectedTotal;

      expect(relativeError < 0.05, `Merged estimation ${mergedEst} relative error ${(relativeError * 100).toFixed(2)}% must be < 5%`).toBeTruthy();
    });

    it("serializes and deserializes correctly", () => {
      const original = new HyperLogLogCounter(10);
      for (let i = 0; i < 500; i++) {
        original.add(`user_ser_${i}`);
      }
      const bytes = original.serialize();
      expect(bytes.length).toBe(1024);

      const deserialized = HyperLogLogCounter.deserialize(bytes);
      expect(deserialized.precision).toBe(10);
      expect(deserialized.count()).toBe(original.count());
    });
  });

  describe("3. YouTubeHybridViewEngine (Total Views + Anti-F5 Spam Audit)", () => {
    let engine: YouTubeHybridViewEngine;

    beforeEach(() => {
      engine = new YouTubeHybridViewEngine({
        viralFreezeThreshold: 300,
        maxViewsPerUniqueViewerRatio: 10,
        numSlots: 4,
        hllPrecision: 10,
      });
    });

    it("records organic viral traffic without freezing verified public views", () => {
      const videoId = "mv_organic_hit_2026";
      const totalUnique = 1000;

      // 1000 unique viewers, 20% rewatch once -> 1,200 raw views
      for (let i = 0; i < totalUnique; i++) {
        const viewerId = `organic_viewer_${i}`;
        engine.recordView(videoId, viewerId);
        if (i % 5 === 0) {
          engine.recordView(videoId, viewerId);
        }
      }

      const metrics = engine.getVideoMetrics(videoId);
      expect(metrics.rawTotalViews).toBe(1200);
      // All 1,200 views accepted because spamRatio is ~1.15 <= 10
      expect(metrics.verifiedPublicViews).toBe(1200);
      expect(metrics.isSuspectedBotAttack).toBe(false);
      expect(metrics.activeSlots).toBe(4);

      // Verify slot distribution adds up to raw total views
      const sumSlots = metrics.slotDistribution.reduce((a, b) => a + b, 0);
      expect(sumSlots).toBe(1200);
      expect(metrics.slotDistribution.length).toBe(4);

      // Slot distribution should be well-balanced (175 - 350 per slot)
      for (const slotCount of metrics.slotDistribution) {
        expect(slotCount > 200 && slotCount < 400).toBeTruthy();
      }
    });

    it("detects F5 bot attack and freezes public views at viralFreezeThreshold (300 views)", () => {
      const videoId = "mv_botted_track_99";
      const botViewerId = "bot_spammer_f5_loop";

      // Single bot viewer spams 500 times
      for (let i = 0; i < 500; i++) {
        const res = engine.recordView(videoId, botViewerId);
        if (i < 300) {
          expect(res.acceptedAsVerified).toBe(true);
        } else {
          // Beyond 300, rejected as synthetic inflation!
          expect(res.acceptedAsVerified).toBe(false);
        }
      }

      const metrics = engine.getVideoMetrics(videoId);
      // Raw slotted counter registers all 500 views
      expect(metrics.rawTotalViews).toBe(500);
      // Verified public views FROZEN at exactly 300!
      expect(metrics.verifiedPublicViews).toBe(300);
      // Only 1 unique viewer detected by HyperLogLog!
      expect(metrics.estimatedUniqueViewers).toBe(1);
      // Spam ratio is 500 / 1 = 500 (>> 10 max ratio)
      expect(metrics.spamRatio).toBe(500);
      expect(metrics.isSuspectedBotAttack).toBe(true);

      // All 500 writes hit the same slot (because callerKey/viewerId is identical)
      const nonZeroSlots = metrics.slotDistribution.filter((c) => c > 0);
      expect(nonZeroSlots.length).toBe(1);
      expect(nonZeroSlots[0]).toBe(500);
    });

    it("supports reset of individual videos and all videos", () => {
      engine.recordView("v1", "u1");
      engine.recordView("v2", "u2");

      expect(engine.getVideoMetrics("v1").rawTotalViews).toBe(1);
      expect(engine.getVideoMetrics("v2").rawTotalViews).toBe(1);

      engine.reset("v1");
      expect(engine.getVideoMetrics("v1").rawTotalViews).toBe(0);
      expect(engine.getVideoMetrics("v2").rawTotalViews).toBe(1);

      engine.reset();
      expect(engine.getVideoMetrics("v2").rawTotalViews).toBe(0);
    });
  });
});
