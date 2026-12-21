/**
 * @kido/ai-stream - Level 15 Intelligent Model Routing & FrugalGPT Cascade Test Suite
 */
import { describe, it, expect } from 'bun:test';

import {
  PromptComplexityClassifier,
  DEFAULT_ROUTE_CENTROIDS,
  computeRouterTrigramVector,
  computeRouterCosineSimilarity,
  calibrateRouteThreshold,
  evaluateAnswerConfidence,
  IntelligentModelRouter,
  FrugalModelCascade,
  createIntelligentModelRouter,
  createFrugalModelCascade,
  simulateLevel15CheapModelFirst,
  type RouteUtteranceCentroid,
} from '../src/model-router/index.js';
import * as rootPackage from '../src/index.js';

describe('Level 15 Intelligent Model Routing & FrugalGPT Cascade Suite', () => {
  describe('1. Router-local Trigram Vector & Cosine Similarity', () => {
    it('computes L2-normalized vectors with high similarity for paraphrases and low for unrelated text', () => {
      const vEmpty = computeRouterTrigramVector('');
      expect(vEmpty.length).toBe(128);
      expect(computeRouterCosineSimilarity(vEmpty, vEmpty)).toBe(0);

      const v1 = computeRouterTrigramVector('quên mật khẩu thì làm sao');
      const v2 = computeRouterTrigramVector('quen mat khau lam sao de doi');
      const v3 = computeRouterTrigramVector('PostgreSQL pgvector HNSW deadlock explain analyze');

      const norm1 = Math.sqrt(v1.reduce((acc, x) => acc + x * x, 0));
      expect(Math.abs(norm1 - 1) < 1e-6).toBeTruthy();
      expect(computeRouterCosineSimilarity(v1, v2) > computeRouterCosineSimilarity(v1, v3)).toBeTruthy();
      expect(computeRouterCosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    });
  });

  describe('2. PromptComplexityClassifier (English + Vietnamese + Centroids)', () => {
    const classifier = new PromptComplexityClassifier();

    it('routes empty input, greetings, banter, thanks, and capability checks to zero_cost', () => {
      for (const prompt of ['', '   ', 'hi', 'xin chào shop', 'cảm ơn bạn nhiều nhé!', 'thanks!', '👍', 'what can you do?']) {
        const res = classifier.classify(prompt);
        expect(res.tier, `Expected zero_cost for "${prompt}", got ${res.tier}`).toBe('zero_cost');
        expect(res.routePort).toBe('easy');
        expect(res.score).toBe(0);
      }
    });

    it('routes simple EN/VI FAQs and single-item lookups to easy', () => {
      const easyPrompts = [
        'quên mật khẩu thì làm sao',
        'forgot my password, how do I reset it?',
        'lấy hóa đơn VAT ở đâu vậy?',
        'where can I download my monthly invoice?',
        'giấy vẽ màu nước Baohong 300gsm giá bao nhiêu?',
        'giờ mở cửa của ArtSupplyStore là mấy giờ?',
        'hi shop, shipping fee to Da Nang is how much?',
      ];
      for (const prompt of easyPrompts) {
        const res = classifier.classify(prompt);
        expect(res.routePort, `Expected easy routePort for "${prompt}", got ${res.routePort} (${res.score})`).toBe('easy');
        expect(res.tier, `Must not short-circuit real FAQ "${prompt}" to zero_cost`).not.toBe('zero_cost');
        expect(res.tier, `Must not over-classify FAQ "${prompt}" as hard`).not.toBe('hard');
      }
    });

    it('routes stack traces, code/JSON/webhook debug, and multi-constraint combos to hard', () => {
      const hardPrompts = [
        "TypeError: Cannot read properties of undefined (reading 'hmac')\n  at verifyWebhook (/app/src/webhooks.ts:42:18)",
        'Webhook signature verification returns 401 on payload {"event":"invoice.paid","amount":199000}. How do I debug the HMAC-SHA256 digest?',
        'Tại sao webhook bị lỗi chữ ký HMAC và timeout 502 khi stream SSE qua reverse proxy?',
        'Compare pgvector HNSW vs IVFFlat recall, memory usage, and write latency tradeoffs for a multi-tenant SaaSSupportBot.',
        'So sánh ưu nhược điểm và tư vấn combo màu nước giấy 300gsm dưới 500k cho người mới bắt đầu kèm cọ tỉa nét.',
        '```sql\nEXPLAIN ANALYZE SELECT * FROM orders WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 20;\n```\nWhy is this causing a deadlock under burst traffic?',
      ];
      for (const prompt of hardPrompts) {
        const res = classifier.classify(prompt);
        expect(res.tier, `Expected hard tier for "${prompt}", got ${res.tier} (${res.score})`).toBe('hard');
        expect(res.routePort).toBe('hard');
        expect(res.score >= classifier.getThreshold()).toBeTruthy();
      }
    });

    it('supports custom RouteUtteranceCentroid overrides and executes in < 1ms per classification', () => {
      const customCentroids: RouteUtteranceCentroid[] = [
        ...DEFAULT_ROUTE_CENTROIDS,
        {
          id: 'custom_enterprise_rfp',
          tier: 'hard',
          port: 'hard',
          utterances: ['multi region active active disaster recovery compliance audit schedule'],
          weight: 1.2,
        },
      ];
      const customClassifier = new PromptComplexityClassifier({ centroids: customCentroids });
      const customRes = customClassifier.classify('multi region active active disaster recovery compliance audit');
      expect(customRes.routePort).toBe('hard');
      expect(customRes.signals.matchedCentroidId).toBe('custom_enterprise_rfp');

      const start = performance.now();
      for (let i = 0; i < 500; i++) {
        customClassifier.classify(i % 5 === 0 ? 'Debug webhook HMAC signature JSON 502 error' : 'quên mật khẩu thì làm sao');
      }
      const elapsedPerCallMs = (performance.now() - start) / 500;
      expect(elapsedPerCallMs < 1.0, `Expected <1ms per classify(), got ${elapsedPerCallMs}ms`).toBeTruthy();
    });
  });

  describe('3. RouteLLM-Style Threshold Calibration (calibrateRouteThreshold)', () => {
    it('solves optimal tau for targetHardShare (20%) and budget cap (0.76c/task)', () => {
      const samples = [
        ...Array.from({ length: 8 }, (_, i) => ({
          prompt: i % 2 === 0 ? 'quên mật khẩu thì làm sao' : 'where can I download my invoice?',
          expectedPort: 'easy' as const,
        })),
        {
          prompt: 'TypeError: Cannot read properties of undefined at verifyWebhook (/app/webhook.ts:12:4)',
          expectedPort: 'hard' as const,
        },
        {
          prompt: 'So sánh chi tiết ưu nhược điểm và tư vấn combo họa cụ dưới 500k cho người mới bắt đầu',
          expectedPort: 'hard' as const,
        },
      ];

      const byShare = calibrateRouteThreshold(samples, 0.2);
      expect(byShare.sampleCount).toBe(10);
      expect(byShare.hardCount).toBe(2);
      expect(byShare.easyCount).toBe(8);
      expect(byShare.achievedHardShare).toBe(0.2);
      expect(byShare.optimalTau >= 0.15 && byShare.optimalTau <= 0.92).toBeTruthy();
      expect(byShare.estimatedCostPerTaskCents < 0.76).toBeTruthy();
      expect(byShare.estimatedAccuracyPct).toBe(100);

      const byBudget = calibrateRouteThreshold(samples, {
        maxCostPerTaskCents: 0.76,
        smallCostCents: 0.0273,
        largeCostCents: 3.19,
      });
      expect(byBudget.estimatedCostPerTaskCents <= 0.76).toBeTruthy();
      expect(byBudget.optimalTau > 0.2).toBeTruthy();
    });
  });

  describe('4. evaluateAnswerConfidence (FrugalGPT <1ms Scorer)', () => {
    it('rejects empty answers, EN/VI refusal hedging, unclosed fences, and missing entity/price/citation grounding', () => {
      expect(evaluateAnswerConfidence('test', '').score).toBe(0);
      expect(evaluateAnswerConfidence('test', '   ').passed).toBe(false);

      const enHedge = evaluateAnswerConfidence('Debug webhook', "I'm not sure how your HMAC signature works; please contact support for more.");
      expect(enHedge.checks.noRefusalOrHedging).toBe(false);
      expect(enHedge.passed).toBe(false);
      expect(enHedge.score < 0.6).toBeTruthy();

      const viHedge = evaluateAnswerConfidence('Kiểm tra tồn kho', 'Mình không chắc chắn thông tin này, chưa có thông tin chính xác ạ.');
      expect(viHedge.checks.noRefusalOrHedging).toBe(false);
      expect(viHedge.passed).toBe(false);

      const unclosed = evaluateAnswerConfidence('Write code', '```ts\nconst x = 1;');
      expect(unclosed.checks.structurallyComplete).toBe(false);
      expect(unclosed.passed).toBe(false);

      const badJson = evaluateAnswerConfidence('Return JSON', '{ "status": "ok"');
      expect(badJson.checks.structurallyComplete).toBe(false);

      const strictJson = evaluateAnswerConfidence('Return JSON', 'not json at all', { expectedFormat: 'json' });
      expect(strictJson.checks.structurallyComplete).toBe(false);
      expect(strictJson.passed).toBe(false);

      const missingEntityPriceCitation = evaluateAnswerConfidence('Baohong 300gsm giá bao nhiêu?', 'Sản phẩm đang có sẵn tại cửa hàng.', {
        requiredEntities: ['Baohong', '300gsm'],
        requirePriceGrounding: true,
        requireCitations: true,
      });
      expect(missingEntityPriceCitation.checks.entityGrounded).toBe(false);
      expect(missingEntityPriceCitation.checks.priceGrounded).toBe(false);
      expect(missingEntityPriceCitation.checks.citationGrounded).toBe(false);
      expect(missingEntityPriceCitation.passed).toBe(false);

      const grounded = evaluateAnswerConfidence(
        'Baohong 300gsm giá bao nhiêu?',
        'Giấy vẽ màu nước Baohong 300gsm có giá 145k/tệp theo bảng giá [Doc 1].',
        {
          requiredEntities: ['Baohong', '300gsm'],
          requirePriceGrounding: true,
          requireCitations: true,
        }
      );
      expect(grounded.score).toBe(1);
      expect(grounded.passed).toBe(true);
      expect(grounded.reasons).toEqual([]);
    });
  });

  describe('5. IntelligentModelRouter & FrugalModelCascade (Routing, Escalation & Large RPM Shield)', () => {
    it('routes zero_cost (0c), easy -> small, hard -> large, and tracks rolling savings', async () => {
      let smallCalls = 0;
      let largeCalls = 0;
      const router = createIntelligentModelRouter({
        handlers: {
          zeroCostHandler: () => 'Xin chào! Mình là CommerceCopilot.',
          smallModelHandler: () => {
            smallCalls++;
            return 'Bạn bấm vào Quên mật khẩu ở màn hình đăng nhập để nhận link đặt lại qua email.';
          },
          largeModelHandler: () => {
            largeCalls++;
            return 'Hãy verify HMAC-SHA256 trên raw request body Buffer trước khi JSON.parse để tránh mismatch chữ ký.';
          },
        },
      });

      const rZero = await router.route({ prompt: 'xin chào' });
      expect(rZero.selectedModelTier).toBe('zero_cost');
      expect(rZero.costCents).toBe(0);
      expect(rZero.headers['X-Model-Tier']).toBe('zero_cost');

      const rEasy = await router.route({ prompt: 'quên mật khẩu thì làm sao' });
      expect(rEasy.selectedModelTier).toBe('small');
      expect(rEasy.costCents).toBe(0.0273);
      expect(rEasy.escalated).toBe(false);
      expect(rEasy.headers['X-Route-Port']).toBe('easy');

      const rHard = await router.route({
        prompt: 'Debug webhook HMAC-SHA256 signature returning 401 on JSON payload {"event":"order.paid"}',
      });
      expect(rHard.selectedModelTier).toBe('large');
      expect(rHard.costCents).toBe(3.19);
      expect(rHard.headers['X-Route-Port']).toBe('hard');

      expect(smallCalls).toBe(1);
      expect(largeCalls).toBe(1);

      const stats = router.getStats();
      expect(stats.totalRequests).toBe(3);
      expect(stats.zeroCostCount).toBe(1);
      expect(stats.smallCount).toBe(1);
      expect(stats.largeCount).toBe(1);
      expect(stats.totalSavedCents > 6).toBeTruthy();
      expect(stats.savingsPct > 60).toBeTruthy();
    });

    it('escalates from small -> large in FrugalModelCascade when confidence < minConfidence', async () => {
      let smallCalls = 0;
      let largeCalls = 0;
      const cascade = createFrugalModelCascade({
        minConfidence: 0.72,
        handlers: {
          smallModelHandler: () => {
            smallCalls++;
            return 'Mình không chắc chắn thông tin tồn kho sản phẩm này, xin lỗi không thể xác nhận.';
          },
          largeModelHandler: () => {
            largeCalls++;
            return 'Sản phẩm giấy vẽ 300gsm hiện còn 32 tệp tại kho, giá 145k [Doc 1].';
          },
        },
      });

      const res = await cascade.cascade({ prompt: 'giấy vẽ 300gsm giá bao nhiêu?' });
      expect(smallCalls).toBe(1);
      expect(largeCalls).toBe(1);
      expect(res.selectedModelTier).toBe('large');
      expect(res.escalated).toBe(true);
      expect(res.headers['X-Frugal-Escalated']).toBe('1');
      expect(res.costCents).toBe(Number((0.0273 + 3.19).toFixed(6)));
      expect(cascade.getStats().escalatedCount).toBe(1);
    });

    it('keeps 80% easy traffic off large-tier RPM and gracefully degrades when large hits RPM ceiling or 429', async () => {
      let nowMs = 1_000_000;
      let largeCalls = 0;
      let smallCalls = 0;
      const router = new IntelligentModelRouter({
        largeTierMaxRpm: 2,
        largeCeilingFallbackMode: 'small_fallback',
        now: () => nowMs,
        handlers: {
          smallModelHandler: ({ isDegradedFallback }) => {
            smallCalls++;
            return isDegradedFallback
              ? 'Hệ thống đang phân luồng xử lý nhanh: kiểm tra raw body HMAC secret và thử lại.'
              : 'Vào Cài đặt -> Tài khoản -> Đặt lại mật khẩu để nhận mã xác nhận.';
          },
          largeModelHandler: () => {
            largeCalls++;
            return 'Phân tích stack trace chi tiết: kiểm tra middleware rawBody trước jsonParser.';
          },
        },
      });

      // 8 easy queries should NEVER consume large RPM quota
      for (let i = 0; i < 8; i++) {
        const res = await router.route({ prompt: 'quên mật khẩu thì làm sao' });
        expect(res.selectedModelTier).toBe('small');
      }
      expect(router.getStats().largeTierRemainingRpm).toBe(2);
      expect(largeCalls).toBe(0);

      // First 2 hard queries succeed on large
      const h1 = await router.route({ prompt: 'TypeError: Cannot read properties of undefined at handler (app.ts:10:2)' });
      const h2 = await router.route({ prompt: 'Debug webhook HMAC signature verification 401 JSON payload {"id":1}' });
      expect(h1.selectedModelTier).toBe('large');
      expect(h2.selectedModelTier).toBe('large');
      expect(h1.degradedFromLarge).toBe(false);

      // 3rd hard query within same 60s window hits large RPM ceiling -> degrades gracefully to small (no 429 throw!)
      const h3 = await router.route({ prompt: 'Compare PostgreSQL pgvector HNSW vs IVFFlat tradeoffs under burst traffic' });
      expect(h3.selectedModelTier).toBe('small');
      expect(h3.degradedFromLarge).toBe(true);
      expect(h3.degradationReason).toBe('large_rpm_ceiling');
      expect(h3.headers['X-Large-Degraded']).toBe('1');
      expect(largeCalls).toBe(2);
      expect(smallCalls).toBe(9);

      // Advancing clock past 60s window replenishes large RPM capacity
      nowMs += 61_000;
      const h4 = await router.route({ prompt: 'Debug webhook HMAC signature verification 401 JSON payload {"id":2}' });
      expect(h4.selectedModelTier).toBe('large');
      expect(h4.degradedFromLarge).toBe(false);

      // Upstream 429 from large provider also degrades gracefully
      const upstream429Cascade = new FrugalModelCascade({
        handlers: {
          smallModelHandler: () => 'Hướng dẫn nhanh: kiểm tra biến môi trường WEBHOOK_SECRET trên gateway.',
          largeModelHandler: () => {
            const err = new Error('HTTP 429 Too Many Requests') as Error & { status?: number };
            err.status = 429;
            throw err;
          },
        },
      });
      const degraded429 = await upstream429Cascade.route({
        prompt: 'Debug webhook HMAC signature verification 401 JSON payload {"id":3}',
      });
      expect(degraded429.selectedModelTier).toBe('small');
      expect(degraded429.degradedFromLarge).toBe(true);
      expect(degraded429.degradationReason).toBe('large_upstream_429');
    });

    it('supports classifyOnly, trySmallFirstOnHard, static_fallback, throw mode, setThreshold, and resetStats', async () => {
      let nowMs = 500_000;
      const router = createFrugalModelCascade({
        largeTierMaxRpm: 1,
        largeCeilingFallbackMode: 'static_fallback',
        staticFallbackAnswer: 'Capacity busy fallback.',
        trySmallFirstOnHard: true,
        now: () => nowMs,
        handlers: {
          smallModelHandler: ({ prompt }) => {
            if (prompt.includes('Uncertain')) return "I don't know, unable to verify.";
            return 'Valid JSON: {"ok":true}';
          },
          largeModelHandler: () => 'Detailed architectural root-cause fix for webhook HMAC verification.',
        },
      });

      const preview = router.classifyOnly('quên mật khẩu thì làm sao', { nowMs });
      expect(preview.targetModelTier).toBe('small');
      expect(preview.largeTierHasCapacity).toBe(true);

      // Default zeroCostHandler (EN & VI)
      const enZero = await router.route({ prompt: 'hello' });
      const viZero = await router.route({ prompt: 'xin chào' });
      expect(enZero.answer.includes('Hello')).toBeTruthy();
      expect(viZero.answer.includes('Xin chào')).toBeTruthy();

      // trySmallFirstOnHard passes when small returns confident answer
      const hardSolvedBySmall = await router.route({
        prompt: 'Compare HNSW vs IVFFlat tradeoffs',
        confidenceOptions: { expectedFormat: 'code' },
      });
      // small returned plain JSON text without code syntax -> escalated to large!
      expect(hardSolvedBySmall.selectedModelTier).toBe('large');
      expect(hardSolvedBySmall.escalated).toBe(true);

      // Next hard call exceeds largeTierMaxRpm=1 -> static_fallback
      const hardStaticFallback = await router.route({
        prompt: 'Uncertain debug webhook HMAC signature error 502',
      });
      expect(hardStaticFallback.degradedFromLarge).toBe(true);
      expect(hardStaticFallback.degradationReason).toBe('large_rpm_ceiling');
      expect(hardStaticFallback.answer).toBe('Capacity busy fallback.');

      // Strict throw mode
      const strictRouter = createIntelligentModelRouter({
        largeTierMaxRpm: 0,
        largeCeilingFallbackMode: 'throw',
        handlers: {
          smallModelHandler: () => 'small',
          largeModelHandler: () => 'large',
        },
      });
      await expect(async () => (() => strictRouter.route({ prompt: 'TypeError: undefined at app.ts:1:1' }))()).rejects.toThrow(/Large tier RPM ceiling exceeded/);

      // Threshold adjustment & resetStats
      router.getClassifier().setThreshold(0.3);
      expect(router.getClassifier().getThreshold()).toBe(0.3);
      router.resetStats();
      expect(router.getStats().totalRequests).toBe(0);
      expect(router.getStats().largeTierRemainingRpm).toBe(1);
    });
  });

  describe('6. simulateLevel15CheapModelFirst (GonnaCrash World 3 Level 15 3-Star Verifier)', () => {
    it('proves all_large fails 429/budget, all_small fails accuracy, and model_router achieves 0.6599c/task (659,856 UC)', () => {
      const sim = simulateLevel15CheapModelFirst();

      // Compare all_large: 20 req/s @ 3.19c/task -> hits 429 ceiling & > 0.76c/task budget
      const allLarge = sim.comparisons.all_large;
      expect(allLarge.rateLimited429Count > 0).toBeTruthy();
      expect(allLarge.passedAnsweredSla).toBe(false);
      expect(allLarge.costPerTaskCents > 0.76).toBeTruthy();
      expect(allLarge.passedCostSla).toBe(false);
      expect(allLarge.passedSla).toBe(false);

      // Compare all_small: 0.0273c/task -> fails >=93% hard & >=85% overall accuracy
      const allSmall = sim.comparisons.all_small;
      expect(allSmall.costPerTaskCents).toBe(0.0273);
      expect(allSmall.hardAccuracyPct < 93).toBeTruthy();
      expect(allSmall.overallAccuracyPct < 85).toBeTruthy();
      expect(allSmall.passedHardAccuracySla).toBe(false);
      expect(allSmall.passedOverallAccuracySla).toBe(false);
      expect(allSmall.passedSla).toBe(false);

      // Verify model_router 3-Star record (80% easy -> openai_small + 20% hard -> openai_large, stream: true)
      expect(sim.strategy).toBe('model_router');
      expect(sim.totalTasks).toBe(2400);
      expect(sim.easyTasks).toBe(1920);
      expect(sim.hardTasks).toBe(480);
      expect(sim.rateLimited429Count).toBe(0);
      expect(sim.answeredPct >= 99).toBeTruthy();
      expect(sim.ttftMs < 2000).toBeTruthy();
      expect(sim.hardAccuracyPct >= 93).toBeTruthy();
      expect(sim.overallAccuracyPct >= 85).toBeTruthy();
      expect(sim.costPerTaskUc).toBe(659_856);
      expect(sim.costPerTaskCents).toBe(0.6599);
      expect(sim.costPerTaskUc <= 760_000).toBeTruthy();
      expect(sim.passedSla).toBe(true);
      expect(sim.isThreeStarRecord).toBe(true);

      // Non-streaming fails < 2,000ms TTFT SLA
      const nonStreaming = simulateLevel15CheapModelFirst({ strategy: 'model_router', stream: false });
      expect(nonStreaming.ttftMs > 2000).toBeTruthy();
      expect(nonStreaming.passedTtftSla).toBe(false);
      expect(nonStreaming.passedSla).toBe(false);
    });

    it('re-exports model-router APIs cleanly from package root index.ts without collisions', () => {
      expect(typeof rootPackage.PromptComplexityClassifier).toBe('function');
      expect(typeof rootPackage.calibrateRouteThreshold).toBe('function');
      expect(typeof rootPackage.evaluateAnswerConfidence).toBe('function');
      expect(typeof rootPackage.IntelligentModelRouter).toBe('function');
      expect(typeof rootPackage.FrugalModelCascade).toBe('function');
      expect(typeof rootPackage.simulateLevel15CheapModelFirst).toBe('function');
    });
  });
});
