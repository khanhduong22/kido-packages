/**
 * @kido/ai-stream - Level 14 Entity-Aware Strict Semantic Cache Test Suite
 */
import { describe, it, expect } from 'bun:test';

import {
  SIMILARITY_PRESETS,
  EntityAwareSemanticCache,
  extractCommerceEntities,
  computeEntityFingerprint,
  computeSemanticTrigramVector,
  buildPromptCacheMessages,
  simulateLevel14SameQuestionNewWords,
} from '../src/semantic-cache/index.js';
import { cosineSimilarity } from '../src/rag-pipeline/index.js';

describe('Level 14 Entity-Aware Strict Semantic Cache Suite', () => {
  describe('1. extractCommerceEntities & computeEntityFingerprint', () => {
    it('differentiates apparel sizes (M vs L) and paper sizes (A4 vs A5)', () => {
      const mEnt = extractCommerceEntities('Áo hoodie form rộng size M còn không shop');
      const lEnt = extractCommerceEntities('Áo hoodie form rộng size L còn không shop');
      expect(mEnt.sizes).toEqual(['m']);
      expect(lEnt.sizes).toEqual(['l']);
      expect(computeEntityFingerprint(mEnt)).not.toBe(computeEntityFingerprint(lEnt));

      const a4 = extractCommerceEntities('Giấy vẽ màu nước khổ A4 300gsm');
      const a5 = extractCommerceEntities('Giấy vẽ màu nước khổ A5 300gsm');
      expect(a4.sizes).toEqual(['a4']);
      expect(a5.sizes).toEqual(['a5']);
      expect(computeEntityFingerprint(a4)).not.toBe(computeEntityFingerprint(a5));
    });

    it('differentiates paper gsm (300gsm vs 200gsm) and set counts (24 màu vs 36 màu)', () => {
      const g300 = extractCommerceEntities('Giấy Baohong 300gsm cold press');
      const g200 = extractCommerceEntities('Giấy Baohong 200gsm cold press');
      expect(g300.weightsOrVolumes).toEqual(['300gsm']);
      expect(g200.weightsOrVolumes).toEqual(['200gsm']);
      expect(computeEntityFingerprint(g300)).not.toBe(computeEntityFingerprint(g200));

      const s24 = extractCommerceEntities('Set màu nước Holbein 24 màu');
      const s24Tubes = extractCommerceEntities('Set màu nước Holbein 24 tuýp');
      const s36 = extractCommerceEntities('Set màu nước Holbein 36 màu');
      expect(s24.quantitiesOrSets).toEqual(['24_colors']);
      expect(s24Tubes.quantitiesOrSets).toEqual(['24_colors']);
      expect(s36.quantitiesOrSets).toEqual(['36_colors']);
      expect(computeEntityFingerprint(s24)).toBe(computeEntityFingerprint(s24Tubes));
      expect(computeEntityFingerprint(s24)).not.toBe(computeEntityFingerprint(s36));
    });

    it('differentiates colors (đen vs trắng), avoids "hông" filler false positives, and normalizes prices', () => {
      const black = extractCommerceEntities('Bút đi nét màu đen');
      const white = extractCommerceEntities('Bút đi nét màu trắng');
      expect(black.colorsOrFinishes).toEqual(['black']);
      expect(white.colorsOrFinishes).toEqual(['white']);
      expect(computeEntityFingerprint(black)).not.toBe(computeEntityFingerprint(white));

      const fillerHong = extractCommerceEntities('giấy baohong 300gsm còn hàng hông shop');
      expect(fillerHong.colorsOrFinishes.includes('pink')).toBe(false);
      expect(fillerHong.brandsOrSkus).toEqual(['baohong']);

      const p200 = extractCommerceEntities('Combo họa cụ dưới 200k cho người mới');
      const p500 = extractCommerceEntities('Combo họa cụ dưới 500k cho người mới');
      expect(p200.priceBounds).toEqual(['max:200000']);
      expect(p500.priceBounds).toEqual(['max:500000']);
      expect(computeEntityFingerprint(p200)).not.toBe(computeEntityFingerprint(p500));

      expect(computeEntityFingerprint(extractCommerceEntities('cho mình hỏi chung chút'))).toBe('__general__');
    });
  });

  describe('2. EntityAwareSemanticCache Strict Paraphrase Hit vs 1-Word Entity Mismatch', () => {
    it('hits strict paraphrase (>= 0.95) while blocking 1-word entity mismatch', async () => {
      const cache = new EntityAwareSemanticCache<string>({ similarity: 'strict' });
      expect(SIMILARITY_PRESETS.strict).toBe(0.95);

      const qSeed = 'áo này còn size M không';
      const qPara = 'size M áo này còn hàng hông shop';
      const qMismatch = 'áo này còn size L không';

      const simPara = cosineSimilarity(
        computeSemanticTrigramVector(qSeed),
        computeSemanticTrigramVector(qPara)
      );
      expect(simPara >= 0.95, `Expected paraphrase cosine >= 0.95, got ${simPara}`).toBeTruthy();

      await cache.store({
        query: qSeed,
        response: 'Còn đủ size M ạ!',
        skus: ['TEE-M'],
        stockSignature: 'TEE-M:12',
      });

      const exact = await cache.lookup(qSeed);
      expect(exact.hit).toBe(true);
      expect(exact.status).toBe('HIT_EXACT');
      expect(exact.similarity).toBe(1.0);

      const hit = await cache.lookup(qPara);
      expect(hit.hit).toBe(true);
      expect(hit.status).toBe('HIT_SEMANTIC');
      expect(hit.similarity >= 0.95).toBeTruthy();
      expect(hit.response).toBe('Còn đủ size M ạ!');
      expect(hit.entityMismatchBlocked).toBe(false);

      const miss = await cache.lookup(qMismatch);
      expect(miss.hit).toBe(false);
      expect(miss.status).toBe('MISS');

      // Real long commerce query + dense embedder confirming entityMismatchBlocked === true when sim >= 0.95
      const longM = 'áo khoác gió chống nước hai lớp màu đen form rộng unisex mặc đi phượt size M còn không shop';
      const longL = 'áo khoác gió chống nước hai lớp màu đen form rộng unisex mặc đi phượt size L còn không shop';
      await cache.store({ query: longM, response: 'Áo khoác gió đen size M còn 8 chiếc ạ!', skus: ['JKT-BLK-M'] });
      const longMiss = await cache.lookup(longL);
      expect(longMiss.hit).toBe(false);
      expect(longMiss.status).toBe('MISS');
      expect(longMiss.entityMismatchBlocked).toBe(true);

      const denseCache = new EntityAwareSemanticCache<string>({
        similarity: 'strict',
        embedder: (txt) => (txt.includes('size M') ? [1, 0, 0] : txt.includes('size L') ? [0.985, 0.172, 0] : [0, 1, 0]),
      });
      await denseCache.store({ query: qSeed, response: 'Còn size M!', skus: ['TEE-M'] });
      const denseBlocked = await denseCache.lookup(qMismatch);
      expect(denseBlocked.hit).toBe(false);
      expect(denseBlocked.entityMismatchBlocked).toBe(true);
      expect(denseCache.getStats().entityMismatchBlockedCount).toBe(1);
    });

    it('hits Vietnamese art-supply paraphrase >= 0.95 and misses on 200gsm change', async () => {
      const cache = new EntityAwareSemanticCache<string>({ similarity: 'strict' });
      await cache.store({
        query: 'giấy vẽ màu nước baohong 300gsm còn không shop?',
        response: 'Giấy Baohong 300gsm còn 45 tệp ạ!',
        skus: ['BH-A4-300'],
      });

      const para = await cache.lookup('shop ơi tệp giấy baohong 300gsm vẽ màu nước còn hàng hông?');
      expect(para.hit).toBe(true);
      expect(para.status).toBe('HIT_SEMANTIC');
      expect(para.similarity >= 0.95).toBeTruthy();

      const diffGsm = await cache.lookup('giấy vẽ baohong 200gsm còn không?');
      expect(diffGsm.hit).toBe(false);
      expect(diffGsm.status).toBe('MISS');
    });
  });

  describe('3. invalidateBySku & stockSignatureValidator', () => {
    it('immediately evicts entries on invalidateBySku and stale stockSignatureValidator', async () => {
      const stockMap: Record<string, string> = { 'BH-300': 'BH-300:45', 'MM-CLAY': 'MM-CLAY:30' };
      const cache = new EntityAwareSemanticCache<string>({
        similarity: 'strict',
        stockSignatureValidator: (skus, cachedSig) => {
          const current = skus.map((s) => stockMap[s] ?? `${s}:0`).join('|');
          return current === cachedSig;
        },
      });

      await cache.store({
        query: 'giấy vẽ baohong 300gsm còn không shop?',
        response: 'Còn 45 tệp Baohong 300gsm',
        skus: ['BH-300'],
        stockSignature: 'BH-300:45',
      });
      await cache.store({
        query: 'đất sét tự khô mont marte 500g còn không shop?',
        response: 'Còn 30 gói đất sét Mont Marte 500g',
        skus: ['MM-CLAY'],
        stockSignature: 'MM-CLAY:30',
      });

      // Selective O(k) SKU eviction keeps unrelated SKU entry alive
      const evicted = cache.invalidateBySku('BH-300');
      expect(evicted).toBe(1);
      expect((await cache.lookup('giấy vẽ baohong 300gsm còn không shop?')).hit).toBe(false);
      expect((await cache.lookup('đất sét tự khô mont marte 500g còn không shop?')).hit).toBe(true);

      // Re-store BH-300 and mutate underlying stock without explicit invalidation -> stockSignatureValidator evicts
      await cache.store({
        query: 'giấy vẽ baohong 300gsm còn không shop?',
        response: 'Còn 45 tệp Baohong 300gsm',
        skus: ['BH-300'],
        stockSignature: 'BH-300:45',
      });
      stockMap['BH-300'] = 'BH-300:0';
      const stale = await cache.lookup('shop ơi tệp giấy vẽ baohong 300gsm còn hàng hông?');
      expect(stale.hit).toBe(false);
      expect(stale.status).toBe('MISS');
      expect(cache.getStats().staleStockEvictions).toBe(1);
      expect((await cache.lookup('đất sét tự khô mont marte 500g còn không shop?')).hit).toBe(true);
    });
  });

  describe('4. buildPromptCacheMessages Static Prefix Ordering', () => {
    it('places static system/catalog blocks with ephemeral cache_control before dynamic turns', () => {
      const built = buildPromptCacheMessages({
        staticSystemPrompt: 'You are Aria Product Advisor for Acme Store. Never hallucinate inventory.',
        staticCatalogContext: 'Catalog rules & shipping policy v4. ' + 'SKU policy details. '.repeat(20),
        dynamicHistory: [
          { role: 'user', content: 'Mình mới tập vẽ màu nước' },
          { role: 'assistant', content: 'Bạn nên chọn giấy 300gsm 100% cotton nhé!' },
        ],
        dynamicQuery: 'Giấy Baohong 300gsm A4 còn hàng không?',
      });

      expect(built.messages[0].role).toBe('system');
      expect(Array.isArray(built.messages[0].content)).toBeTruthy();
      expect(built.messages[0].content.length).toBe(2);
      expect(built.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
      expect(built.messages[0].content[1].cache_control).toEqual({ type: 'ephemeral' });
      expect(built.messages[1].role).toBe('user');
      expect(built.messages[2].role).toBe('assistant');
      expect(built.messages[3].role).toBe('user');
      expect(built.messages[3].content).toBe('Giấy Baohong 300gsm A4 còn hàng không?');
      expect(built.staticPrefixTokens > built.dynamicTokens).toBeTruthy();
      expect(built.cacheableRatioPct > 50).toBeTruthy();
    });
  });

  describe('5. simulateLevel14SameQuestionNewWords (3-Star SLA Proof)', () => {
    it('proves loose/balanced fail accuracy (<93%), promptCache=false fails budget, and strict+openai_mid+promptCache+stream hits 355,889 UC', () => {
      const loose = simulateLevel14SameQuestionNewWords({ similarity: 'loose' });
      expect(loose.accuracyPct < 93).toBeTruthy();
      expect(loose.passedAccuracySla).toBe(false);
      expect(loose.passedSla).toBe(false);

      const balanced = simulateLevel14SameQuestionNewWords({ similarity: 'balanced' });
      expect(balanced.accuracyPct < 93).toBeTruthy();
      expect(balanced.passedAccuracySla).toBe(false);
      expect(balanced.passedSla).toBe(false);

      const noPromptCache = simulateLevel14SameQuestionNewWords({
        similarity: 'strict',
        modelFlavor: 'openai_mid',
        promptCache: false,
        stream: true,
      });
      expect(noPromptCache.costPerTaskUc > 410_000).toBeTruthy();
      expect(noPromptCache.passedCostSla).toBe(false);
      expect(noPromptCache.passedSla).toBe(false);

      const noSemCache = simulateLevel14SameQuestionNewWords({ hasSemanticCache: false });
      expect(noSemCache.costPerTaskUc > 410_000).toBeTruthy();
      expect(noSemCache.passedSla).toBe(false);

      const optimal = simulateLevel14SameQuestionNewWords({
        similarity: 'strict',
        modelFlavor: 'openai_mid',
        promptCache: true,
        stream: true,
        hasSemanticCache: true,
      });
      expect(optimal.answeredPct).toBe(100);
      expect(optimal.ttftMs).toBe(210);
      expect(optimal.accuracyPct).toBe(96.25);
      expect(optimal.costPerTaskUc).toBe(355_889);
      expect(optimal.costPerTaskCents).toBe(0.3559);
      expect(optimal.passedSla).toBe(true);
      expect(optimal.isThreeStarRecord).toBe(true);
    });
  });
});
