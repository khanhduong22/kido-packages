/**
 * @kido/ai-stream - Level 19 Full-Stack AI Production Delivery Test Suite
 */
import { describe, it, expect } from 'bun:test';

import {
  parsePartialJson,
  StreamingProductCardExtractor,
  createStreamingProductCardExtractor,
  validateStrictJsonPayload,
  ValidatedSemanticCacheGate,
  createValidatedSemanticCacheGate,
  formatSseWaitingFrame,
  parseSseWaitingFrame,
  streamWithWaitingFeedback,
  createRateGuardWaitingBridge,
  simulateLevel19AiFeatureLaunch,
  type StrictJsonSchemaSpec,
} from '../src/structured-launch/index.js';
import { executeWithAiRateGuard } from '../src/rpm-rate-guard/index.js';
import * as rootPackage from '../src/index.js';

interface ProductCard {
  sku: string;
  name: string;
  size: string;
  priceVnd: number;
  inStock: boolean;
  meta?: { finish: string };
}

interface ProductCardEnvelope {
  reply: string;
  cards: ProductCard[];
}

const PRODUCT_CARD_SCHEMA: StrictJsonSchemaSpec<ProductCardEnvelope> = {
  name: 'ProductCardEnvelope',
  allowAdditionalProperties: false,
  fields: {
    reply: { type: 'string', nonEmpty: true },
    cards: {
      type: 'array',
      minItems: 1,
      itemSchema: {
        allowAdditionalProperties: false,
        fields: {
          sku: { type: 'string', nonEmpty: true },
          name: { type: 'string', nonEmpty: true },
          size: { type: 'string', nonEmpty: true },
          priceVnd: { type: 'number', min: 1 },
          inStock: { type: 'boolean' },
          meta: {
            type: 'object',
            required: false,
            nestedSchema: { fields: { finish: { type: 'string', nonEmpty: true } } },
          },
        },
      },
    },
  },
};

describe('Level 19 Full-Stack AI Production Delivery (`structured-launch`)', () => {
  describe('1. Partial JSON Lexer & Progressive StreamingProductCardExtractor', () => {
    it('strips ```json fences, preserves Vietnamese & escaped quotes, drops incomplete tails, and closes LIFO', () => {
      const midStream =
        '```json\n{"reply":"Gợi ý \\"Kido\\" 🎨","cards":[{"sku":"ART-M","name":"Áo thun họa sĩ \\"Sáng Tạo\\"';
      const r1 = parsePartialJson<ProductCardEnvelope>(midStream);
      expect(r1.ok).toBe(true);
      expect(r1.isComplete).toBe(false);
      expect(r1.strippedMarkdownFence).toBe(true);
      expect(r1.value?.reply).toBe('Gợi ý "Kido" 🎨');
      expect(r1.value?.cards[0]?.name).toBe('Áo thun họa sĩ "Sáng Tạo"');
      expect(r1.autoClosedCount >= 3).toBeTruthy();

      // Incomplete trailing key, colon, comma, partial number, partial literal, and partial \u00 escape
      const trailingKey = parsePartialJson<{ a: number; b?: string }>('{"a": 1, "na');
      expect(trailingKey.ok).toBe(true);
      expect(trailingKey.value).toEqual({ a: 1 });
      expect(trailingKey.droppedIncompleteTail).toBe(true);

      const trailingColon = parsePartialJson<{ a: number }>('{"a": 1, "name": ');
      expect(trailingColon.ok).toBe(true);
      expect(trailingColon.value).toEqual({ a: 1 });

      const partialNum = parsePartialJson<{ price: number }>('{"price": 145.');
      expect(partialNum.ok).toBe(true);
      expect(partialNum.value).toEqual({ price: 145 });

      const partialBool = parsePartialJson<{ ok: boolean; draft?: boolean }>('{"ok": true, "draft": tr');
      expect(partialBool.ok).toBe(true);
      expect(partialBool.value).toEqual({ ok: true });

      const partialEscape = parsePartialJson<{ title: string }>('{"title": "Màu nước \\u00e');
      expect(partialEscape.ok).toBe(true);
      expect(partialEscape.value).toEqual({ title: 'Màu nước ' });

      const completeFence = parsePartialJson<{ ok: boolean }>('```json\n{"ok":true}\n```');
      expect(completeFence.ok).toBe(true);
      expect(completeFence.isComplete).toBe(true);
      expect(completeFence.strippedMarkdownFence).toBe(true);

      expect(parsePartialJson('```json').ok).toBe(false);
      expect(parsePartialJson('   ').ok).toBe(false);
    });

    it('emits completed cards progressively as each {...} closes while ignoring braces inside strings', () => {
      const seenCallbacks: number[] = [];
      const extractor = createStreamingProductCardExtractor<ProductCard>({
        arrayKeys: ['cards'],
        onCard: (_card, idx) => seenCallbacks.push(idx),
      });

      expect(extractor.pushChunk('```json\n{"warnings":["none"],"reply":"Top picks","cards":[')).toEqual([]);
      expect(extractor.pushChunk('{"sku":"BH-300","name":"Giấy Baohong {300gsm}","size":"A4","priceVnd":145000')).toEqual([]);

      // Card 1 closes, Card 2 opens mid-chunk
      const batch1 = extractor.pushChunk(',"inStock":true,"meta":{"finish":"cold_press"}},{"sku":"ART-M","name":"Áo ');
      expect(batch1.length).toBe(1);
      expect(batch1[0].sku).toBe('BH-300');
      expect(batch1[0].meta?.finish).toBe('cold_press');
      expect(extractor.getPartialSnapshot<ProductCardEnvelope>().value?.cards.length).toBe(2);

      // Card 2 closes + trailing footer object after cards array must be ignored
      const batch2 = extractor.pushChunk('size M","size":"M","priceVnd":245000,"inStock":true}],"footer":{"note":"ok"}}\n```');
      expect(batch2.length).toBe(1);
      expect(batch2[0].sku).toBe('ART-M');
      expect(extractor.getCards().length).toBe(2);
      expect(seenCallbacks).toEqual([0, 1]);

      extractor.reset();
      expect(extractor.getCards().length).toBe(0);
      expect(new StreamingProductCardExtractor().pushChunk('[{"sku":"X1"}]').length === 1).toBeTruthy();
    });
  });

  describe('2. Strict Schema-Validated Semantic Cache Gate (`size M` vs `size L` & anti-poisoning)', () => {
    it('blocks malformed/NaN/schema-violating JSON on write and evicts corrupt cached entries on read', async () => {
      const gate = createValidatedSemanticCacheGate<ProductCardEnvelope>({
        schema: PRODUCT_CARD_SCHEMA,
        similarityThreshold: 0.95,
        requireEntityMatch: true,
      });

      const malformed = await gate.store({
        query: 'Áo thun họa sĩ size M còn hàng không shop?',
        payload: '{"reply":"ok","cards":[{"sku":' as unknown as ProductCardEnvelope,
      });
      expect(malformed.stored).toBe(false);
      expect(malformed.errors[0].includes('invalid_json')).toBeTruthy();

      const badNumber = await gate.store({
        query: 'Áo thun họa sĩ size M còn hàng không shop?',
        payload: {
          reply: 'Có hàng',
          cards: [{ sku: 'ART-M', name: 'Áo thun', size: 'M', priceVnd: Number.NaN, inStock: true }],
        },
      });
      expect(badNumber.stored).toBe(false);
      expect(badNumber.errors.some((e) => e.includes('finite number'))).toBeTruthy();

      const emptyCards = await gate.store({
        query: 'Áo thun họa sĩ size M còn hàng không shop?',
        payload: { reply: 'Empty', cards: [] },
      });
      expect(emptyCards.stored).toBe(false);
      expect(gate.getStats().writeBlockedInvalidJson).toBe(3);
      expect(gate.getStats().size).toBe(0);

      // Simulate legacy corrupt L2 payload hydrated prior to write-gate rollout
      await gate.importUnvalidatedEntry({
        query: 'Giấy vẽ Baohong 300gsm còn hàng không?',
        rawPayload: '{"reply":"broken","cards":[]}',
      });
      expect(gate.getStats().size).toBe(1);

      const evictedLookup = await gate.lookup('Giấy vẽ Baohong 300gsm còn hàng không?');
      expect(evictedLookup.hit).toBe(false);
      expect(evictedLookup.readEvictedInvalidJson).toBe(true);
      expect(gate.getStats().readEvictedInvalidJson).toBe(1);
      expect(gate.getStats().size).toBe(0);

      expect(validateStrictJsonPayload({ reply: '', cards: [] }, PRODUCT_CARD_SCHEMA).valid).toBe(false);
    });

    it('hits Vietnamese paraphrases for size M while strictly blocking size M -> size L collisions', async () => {
      const gate = new ValidatedSemanticCacheGate<ProductCardEnvelope>({
        schema: PRODUCT_CARD_SCHEMA,
        similarityThreshold: 0.95,
        requireEntityMatch: true,
      });

      const sizeMPayload: ProductCardEnvelope = {
        reply: 'Áo thun họa sĩ size M hiện còn 14 chiếc ạ!',
        cards: [{ sku: 'ART-TEE-M', name: 'Áo thun họa sĩ size M', size: 'M', priceVnd: 245_000, inStock: true }],
      };
      const stored = await gate.store({
        query: 'Áo thun họa sĩ size M còn hàng không shop?',
        payload: JSON.stringify(sizeMPayload),
      });
      expect(stored.stored).toBe(true);
      expect(stored.entityFingerprint).toBe('sizes:m');

      const paraphraseHit = await gate.lookup('Shop ơi áo thun họa sĩ cỡ M còn không ạ?');
      expect(paraphraseHit.hit).toBe(true);
      expect(paraphraseHit.status).toBe('HIT_SEMANTIC');
      expect(paraphraseHit.similarity >= 0.95).toBeTruthy();
      expect(paraphraseHit.payload?.cards[0].size).toBe('M');

      const sizeLMiss = await gate.lookup('Áo thun họa sĩ size L còn hàng không shop?');
      expect(sizeLMiss.hit).toBe(false);
      expect(sizeLMiss.entityFingerprint).toBe('sizes:l');
      expect(sizeLMiss.entityMismatchBlocked).toBe(true);
      expect(gate.getStats().entityMismatchBlockedCount).toBe(1);
    });
  });

  describe('3. Backoff-to-Client SSE `event: waiting` Feedback Bridge', () => {
    it('formats/parses event: waiting frames and hooks executeWithAiRateGuard onRetry directly into SSE stream', async () => {
      const rawFrame = formatSseWaitingFrame({
        attempt: 2,
        delayMs: 340,
        reason: '429 rate limit\ninjected',
        id: 'w-2\n',
        timestampMs: 1_700_000_000_000,
      });
      expect(rawFrame.startsWith('event: waiting\nid: w-2\ndata: ')).toBeTruthy();
      const parsed = parseSseWaitingFrame(rawFrame);
      expect(parsed?.status).toBe('waiting');
      expect(parsed?.attempt).toBe(2);
      expect(parsed?.delayMs).toBe(340);
      expect(parsed?.reason).toBe('429 rate limit injected');
      expect(parsed?.id).toBe('w-2');
      expect(parseSseWaitingFrame('event: delta\ndata: {"ok":true}\n\n')).toBe(null);

      let upstreamCalls = 0;
      const stream = streamWithWaitingFeedback({
        execute: async ({ onRetry }) => {
          const tokens = await executeWithAiRateGuard(
            async () => {
              upstreamCalls++;
              if (upstreamCalls <= 2) {
                const err = new Error('429 upstream quota ceiling') as Error & { status?: number };
                err.status = 429;
                throw err;
              }
              return ['{"reply":"Ready","cards":', '[{"sku":"HWC-24"}]}'];
            },
            {
              maxRetries: 3,
              baseDelayMs: 5,
              maxDelayMs: 15,
              onRetry: createRateGuardWaitingBridge(onRetry),
            }
          );
          return tokens;
        },
      });

      const sseText = await new Response(stream).text();
      expect(sseText.startsWith(': stream-open\n\n')).toBeTruthy();
      expect(sseText.endsWith('data: [DONE]\n\n')).toBeTruthy();

      const waitingBlocks = sseText
        .split('\n\n')
        .map((blk) => parseSseWaitingFrame(blk))
        .filter((ev): ev is NonNullable<typeof ev> => ev !== null);
      expect(waitingBlocks.length).toBe(2);
      expect(waitingBlocks[0].attempt).toBe(0);
      expect(waitingBlocks[1].attempt).toBe(1);
      expect(sseText.includes('data: {"reply":"Ready","cards":')).toBeTruthy();
    });
  });

  describe('4. simulateLevel19AiFeatureLaunch (GonnaCrash World 3 Level 19 Boss Fight)', () => {
    it('proves all 5 failure modes fail SLAs while three_star_launch hits 355,785 UC 3-Star record', async () => {
      const sim = await simulateLevel19AiFeatureLaunch();

      expect(sim.comparisons.small_model.passedAccuracySla).toBe(false);
      expect(sim.comparisons.small_model.passedSla).toBe(false);

      expect(sim.comparisons.free_text_json.passedAnsweredSla).toBe(false);
      expect(sim.comparisons.free_text_json.brokenJsonDroppedCount > 0).toBeTruthy();
      expect(sim.comparisons.free_text_json.passedSla).toBe(false);

      expect(sim.comparisons.no_semantic_cache.passedCostSla).toBe(false);
      expect(sim.comparisons.no_semantic_cache.costPerTaskUc > 410_000).toBeTruthy();
      expect(sim.comparisons.no_semantic_cache.passedSla).toBe(false);

      expect(sim.comparisons.loose_semantic_cache.passedAccuracySla).toBe(false);
      expect(sim.comparisons.loose_semantic_cache.passedSla).toBe(false);

      expect(sim.comparisons.no_backoff_retry.passedAnsweredSla).toBe(false);
      expect(sim.comparisons.no_backoff_retry.rateLimited429Count > 0).toBeTruthy();
      expect(sim.comparisons.no_backoff_retry.passedSla).toBe(false);

      expect(sim.strategy).toBe('three_star_launch');
      expect(sim.totalTicks).toBe(180);
      expect(sim.totalTasks).toBe(960);
      expect(sim.answeredPct >= 99.9).toBeTruthy();
      expect(sim.ttftMs <= 2_000).toBeTruthy();
      expect(sim.accuracyPct >= 94).toBeTruthy();
      expect(sim.costPerTaskUc).toBe(355_785);
      expect(sim.costPerTaskCents).toBe(0.3558);
      expect(sim.budgetUc).toBe(410_000);
      expect(sim.passedSla).toBe(true);
      expect(sim.isThreeStarRecord).toBe(true);

      expect(sim.probes.partialStreamCardsExtracted).toBe(2);
      expect(sim.probes.writeBlockedInvalidJson).toBe(1);
      expect(sim.probes.sizeIsolationBlocked).toBe(true);
      expect(sim.probes.waitingFramesBridged).toBe(1);

      const noStream = await simulateLevel19AiFeatureLaunch({ stream: false });
      expect(noStream.passedTtftSla).toBe(false);
      expect(noStream.passedSla).toBe(false);
    });

    it('re-exports structured-launch APIs cleanly from package root index.ts without collisions', () => {
      expect(typeof rootPackage.parsePartialJson).toBe('function');
      expect(typeof rootPackage.StreamingProductCardExtractor).toBe('function');
      expect(typeof rootPackage.validateStrictJsonPayload).toBe('function');
      expect(typeof rootPackage.ValidatedSemanticCacheGate).toBe('function');
      expect(typeof rootPackage.formatSseWaitingFrame).toBe('function');
      expect(typeof rootPackage.parseSseWaitingFrame).toBe('function');
      expect(typeof rootPackage.streamWithWaitingFeedback).toBe('function');
      expect(typeof rootPackage.simulateLevel19AiFeatureLaunch).toBe('function');
    });
  });
});
