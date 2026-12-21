/**
 * @kido/ai-stream - Level 26 Conversation Memory Compression Test Suite
 */
import { describe, it, expect } from 'bun:test';

import {
  estimateMemoryTextTokens,
  estimateTurnTokens,
  estimateConversationTokens,
  computeMemoryTokenBudget,
  truncateTextToTokenBudget,
  extractConversationFacts,
  mergeMemoryFacts,
  formatPinnedFactsBlock,
  hasBackReference,
  buildExtractiveRollingSummary,
  buildLastTurnOnlyPrompt,
  RollingSummaryMemory,
  createRollingSummaryMemory,
  simulateLevel26LongConversationMemory,
  LEVEL26_COST_COMPONENTS_UC,
  LEVEL26_SLA_TARGETS,
  type ConversationTurn,
} from '../src/conversation-memory/index.js';
import * as rootPackage from '../src/index.js';

function makeLongCommerceHistory(): ConversationTurn[] {
  const turns: ConversationTurn[] = [
    {
      role: 'user',
      content:
        'Hi CommerceCopilot, I placed Order #ORD-4821 for a cobalt blue ceramic mug under a budget of $120 with standard shipping.',
    },
    {
      role: 'assistant',
      content:
        'Confirmed Order #ORD-4821 for the cobalt blue ceramic mug within your $120 budget using standard shipping.',
    },
    {
      role: 'user',
      content:
        'Please update my budget to $150, switch color to emerald green, and upgrade to express shipping on ticket #TKT-901.',
    },
    {
      role: 'assistant',
      content:
        'Logged ticket #TKT-901 with updated budget $150, emerald green color preference, and express shipping.',
    },
  ];
  for (let i = 1; i <= 9; i++) {
    turns.push(
      { role: 'user', content: `Follow-up policy question #${i}: how do warranty claims work for SKU-204 accessories?` },
      { role: 'assistant', content: `Answer #${i}: SKU-204 accessories carry a 24-month replacement warranty via SaaSSupportBot.` }
    );
  }
  return turns;
}

describe('Level 26 Conversation Memory Compression (`conversation-memory`)', () => {
  describe('1. UTF-8 / CJK / Vietnamese Token Budget Estimator', () => {
    it('estimates English, Vietnamese, CJK, and emoji text deterministically with denser weighting', () => {
      expect(estimateMemoryTextTokens('')).toBe(0);
      expect(estimateMemoryTextTokens('   ')).toBe(0);

      const enTokens = estimateMemoryTextTokens('hello world order check');
      const viTokens = estimateMemoryTextTokens('kiểm tra đơn hàng mẫu màu nước');
      const cjkTokens = estimateMemoryTextTokens('注文番号確認お願いします');
      const emojiTokens = estimateMemoryTextTokens('🚀🎉📦');

      expect(enTokens >= 5 && enTokens <= 10).toBeTruthy();
      expect(viTokens > enTokens, 'Vietnamese diacritics should estimate denser than ASCII').toBeTruthy();
      expect(cjkTokens >= 15, 'CJK ideographs should estimate >= 1.5 tokens/char').toBeTruthy();
      expect(emojiTokens >= 6, 'Astral-plane emojis should estimate ~2 tokens each').toBeTruthy();

      const turnTokens = estimateTurnTokens({ role: 'user', content: 'Order #ORD-4821 status?' });
      expect(turnTokens > estimateMemoryTextTokens('Order #ORD-4821 status?')).toBeTruthy();

      const convTokens = estimateConversationTokens([
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello there!' },
      ]);
      expect(convTokens > 10).toBeTruthy();
      expect(estimateConversationTokens([])).toBe(0);
    });

    it('truncates UTF-8/emoji strings safely without surrogate splitting and computes budget snapshots', () => {
      const text = 'CommerceCopilot 🚀 tracking Order #ORD-4821 với ngân sách 150.000đ cho khách hàng thân thiết';
      const truncated = truncateTextToTokenBudget(text, 10);
      expect(truncated.length > 0 && truncated.length < text.length).toBeTruthy();
      expect(!truncated.includes('\uFFFD'), 'Must never emit broken UTF-16 surrogate chars').toBeTruthy();
      expect(estimateMemoryTextTokens(truncated) <= 12).toBeTruthy();

      const budget = computeMemoryTokenBudget({
        systemPrompt: 'You are CommerceCopilot.',
        rollingSummary: '[CONVERSATION_SUMMARY]\nUser ordered ORD-4821.',
        pinnedFactsBlock: '[PINNED_FACTS] order_id=ORD-4821 | budget=$150',
        recentTurns: [{ role: 'user', content: 'Check ETA' }],
        currentTurn: 'Can we expedite that order?',
        maxTotalTokens: 300,
      });
      expect(budget.withinBudget).toBe(true);
      expect(budget.totalPromptTokens < 300).toBeTruthy();
      expect(budget.remainingBudgetTokens).toBe(300 - budget.totalPromptTokens);
    });
  });

  describe('2. Mem0/Zep Fact Extraction, Temporal Superseding & Back-Reference Detection', () => {
    it('extracts EN/VI entities and applies latest-wins temporal superseding with audit history', () => {
      const turns: ConversationTurn[] = [
        {
          role: 'user',
          content:
            'Checking Order #ORD-4821 for 2 sets of ceramic mug in cobalt blue, budget $120, Starter plan, standard shipping.',
        },
        {
          role: 'user',
          content:
            'Actually update budget to $150, change color to emerald green, Pro plan, and express shipping for SKU-204.',
        },
      ];

      const extracted = extractConversationFacts(turns, 1);
      const merged = mergeMemoryFacts([], extracted);

      const byKey = new Map(merged.activeFacts.map((f) => [f.key, f]));
      expect(byKey.get('order_id:ORD-4821')?.value).toBe('ORD-4821');
      expect(byKey.get('sku:SKU-204')?.value).toBe('SKU-204');
      expect(byKey.get('budget')?.value).toBe('$150');
      expect(byKey.get('color')?.value).toBe('emerald green');
      expect(byKey.get('plan')?.value).toBe('pro plan');
      expect(byKey.get('shipping')?.value).toBe('express shipping');
      expect(byKey.get('quantity')?.value).toBe('2 sets');

      // Verify old values were temporally superseded at turn 2
      const supersededBudget = merged.supersededFacts.find((f) => f.key === 'budget');
      const supersededColor = merged.supersededFacts.find((f) => f.key === 'color');
      expect(supersededBudget?.value).toBe('$120');
      expect(supersededBudget?.supersededAtTurn).toBe(2);
      expect(supersededColor?.value).toBe('cobalt blue');
      expect(supersededColor?.supersededAtTurn).toBe(2);

      const pinned = formatPinnedFactsBlock(merged.allFacts, 120);
      expect(pinned.startsWith('[PINNED_FACTS] ')).toBeTruthy();
      expect(pinned.includes('order_id=ORD-4821')).toBeTruthy();
      expect(pinned.includes('budget=$150')).toBeTruthy();
      expect(!pinned.includes('budget=$120'), 'Superseded values must not pollute pinned facts').toBeTruthy();
    });

    it('detects English and Vietnamese back-references accurately', () => {
      const en = hasBackReference('Can you expedite that order from earlier within my updated budget?');
      expect(en.detected).toBe(true);
      expect(en.matchedPhrases.length >= 2).toBeTruthy();
      expect(en.referencedCategories.includes('order_id')).toBeTruthy();
      expect(en.referencedCategories.includes('budget')).toBeTruthy();

      const vi = hasBackReference('Đơn hàng đó lúc nãy có đổi sang màu đó được không?');
      expect(vi.detected).toBe(true);
      expect(vi.referencedCategories.includes('order_id')).toBeTruthy();
      expect(vi.referencedCategories.includes('color')).toBeTruthy();

      const standalone = hasBackReference('What are your standard return policy hours?');
      expect(standalone.detected).toBe(false);
      expect(standalone.matchedPhrases.length).toBe(0);
    });
  });

  describe('3. RollingSummaryMemory Hybrid Window, Fallbacks, Scoping, LRU & TTL', () => {
    it('stays in passthrough mode for short chats and compresses long 22-turn chats cleanly', async () => {
      const memory = createRollingSummaryMemory({
        recentWindowTurns: 2,
        maxTotalTokens: 800,
        maxSummaryTokens: 200,
        maxFactsTokens: 120,
      });

      const shortRes = await memory.buildPrompt({
        sessionId: 'short-chat',
        systemPrompt: 'You are CommerceCopilot.',
        turns: [
          { role: 'user', content: 'Hi, checking Order #ORD-1001.' },
          { role: 'assistant', content: 'Order #ORD-1001 is packed and ready.' },
        ],
        currentTurn: 'Thanks!',
      });
      expect(shortRes.metrics.mode).toBe('passthrough');
      expect(shortRes.metrics.summarizedTurnsCount).toBe(0);
      expect(shortRes.rollingSummary).toBe('');

      const history = makeLongCommerceHistory();
      const longRes = await memory.buildPrompt({
        sessionId: 'long-chat',
        systemPrompt: 'You are CommerceCopilot.',
        turns: history,
        currentTurn: 'Can we still ship that order from earlier under my updated budget?',
      });

      expect(longRes.metrics.mode).toBe('rolling_summary');
      expect(longRes.metrics.summarizedTurnsCount).toBe(history.length - 4);
      expect(longRes.recentWindow.length).toBe(4);
      expect(longRes.metrics.backReferenceDetected).toBe(true);
      expect(longRes.metrics.tokenBudget.withinBudget).toBe(true);
      expect(longRes.metrics.tokensSaved > 150, `Expected substantial token savings, got ${longRes.metrics.tokensSaved}`).toBeTruthy();
      expect(longRes.metrics.compressionRatio < 0.7).toBeTruthy();
      expect(longRes.pinnedFactsBlock.includes('ORD-4821')).toBeTruthy();
      expect(longRes.pinnedFactsBlock.includes('$150')).toBeTruthy();
      expect(longRes.messages.some((m) => m.content.startsWith('[CONVERSATION_SUMMARY]'))).toBeTruthy();
      expect(longRes.messages.some((m) => m.content.startsWith('[PINNED_FACTS]'))).toBeTruthy();
    });

    it('supports custom async summarizer and recovers safely to extractive fallback on failure', async () => {
      const customMemory = createRollingSummaryMemory({
        recentWindowTurns: 1,
        summarizer: async (input) =>
          `Custom summary (${input.turnsToSummarize.length} turns): ORD-4821 budget $150.`,
      });
      const okRes = await customMemory.buildPrompt({
        sessionId: 'custom-ok',
        turns: makeLongCommerceHistory().slice(0, 6),
        currentTurn: 'Status of that order?',
      });
      expect(okRes.metrics.summarizerUsed).toBe('custom');
      expect(okRes.metrics.summarizerErrorRecovered).toBe(false);
      expect(okRes.rollingSummary.includes('Custom summary')).toBeTruthy();

      const capturedErrors: string[] = [];
      const failingMemory = createRollingSummaryMemory({
        recentWindowTurns: 1,
        summarizer: async () => {
          throw new Error('upstream_summarizer_503');
        },
        onSummarizerError: (err, ctx) => {
          capturedErrors.push(`${ctx.sessionId}:${err instanceof Error ? err.message : String(err)}`);
        },
      });
      const fallbackRes = await failingMemory.buildPrompt({
        sessionId: 'custom-fail',
        turns: makeLongCommerceHistory().slice(0, 6),
        currentTurn: 'Status of that order?',
      });
      expect(fallbackRes.metrics.summarizerUsed).toBe('extractive_fallback');
      expect(fallbackRes.metrics.summarizerErrorRecovered).toBe(true);
      expect(fallbackRes.rollingSummary.length > 0, 'Must preserve extractive summary on failure').toBeTruthy();
      expect(capturedErrors.length).toBe(1);
      expect(capturedErrors[0]!.includes('upstream_summarizer_503')).toBeTruthy();
      expect(failingMemory.getStats().totalSummarizerFallbacks).toBe(1);

      const standaloneExtractive = buildExtractiveRollingSummary({
        sessionId: 'direct',
        previousSummary: '',
        turnsToSummarize: makeLongCommerceHistory().slice(0, 4),
        activeFacts: [],
        maxSummaryTokens: 80,
      });
      expect(standaloneExtractive.includes('ORD-4821')).toBeTruthy();
    });

    it('enforces per_chat vs global scope, one_bot vs all_bots sharing, LRU eviction, and TTL expiry', async () => {
      let clockMs = 10_000;
      const isolated = createRollingSummaryMemory({
        recentWindowTurns: 1,
        scope: 'per_chat',
        sharedWith: 'one_bot',
        maxSessions: 2,
        ttlMs: 5_000,
        nowFn: () => clockMs,
      });

      await isolated.addTurns('user-A', makeLongCommerceHistory().slice(0, 4), 'CommerceCopilot');
      await isolated.addTurns('user-B', [{ role: 'user', content: 'Hello from user B' }], 'CommerceCopilot');

      // Touch user-A so user-B becomes LRU victim
      expect(isolated.getSession('user-A', 'CommerceCopilot') !== undefined).toBeTruthy();
      const otherBot = isolated.getSession('user-A', 'BillingBot');
      expect(otherBot, 'one_bot must isolate CommerceCopilot from BillingBot').toBe(undefined);

      // Adding user-C evicts user-B (LRU)
      await isolated.addTurns('user-C', [{ role: 'user', content: 'Hello from user C' }], 'CommerceCopilot');
      expect(isolated.getSession('user-B', 'CommerceCopilot')).toBe(undefined);
      expect(isolated.getStats().evictedLruSessions).toBe(1);

      // Advance clock past TTL -> remaining sessions expire
      clockMs += 10_000;
      expect(isolated.getSession('user-A', 'CommerceCopilot')).toBe(undefined);
      expect(isolated.getStats().expiredTtlSessions >= 2).toBeTruthy();

      // Shared across bots for same chat session
      const sharedBots = createRollingSummaryMemory({ scope: 'per_chat', sharedWith: 'all_bots' });
      await sharedBots.addTurns('user-A', makeLongCommerceHistory().slice(0, 4), 'CommerceCopilot');
      const billingView = await sharedBots.buildPrompt({
        sessionId: 'user-A',
        botId: 'BillingBot',
        currentTurn: 'Verify that order from earlier.',
      });
      expect(billingView.pinnedFactsBlock.includes('ORD-4821')).toBeTruthy();

      // Global scope shares memory across session IDs when explicitly enabled
      const globalMem = createRollingSummaryMemory({ scope: 'global', sharedWith: 'all_bots' });
      await globalMem.addTurns('session-1', [{ role: 'user', content: 'Tracking Order #ORD-9999' }]);
      const fromSession2 = await globalMem.buildPrompt({
        sessionId: 'session-2',
        currentTurn: 'Check that order.',
      });
      expect(fromSession2.pinnedFactsBlock.includes('ORD-9999')).toBeTruthy();
    });

    it('flags buildLastTurnOnlyPrompt as the memory_dropped anti-pattern dropping earlier facts', () => {
      const history = makeLongCommerceHistory();
      const trapped = buildLastTurnOnlyPrompt({
        systemPrompt: 'You are CommerceCopilot.',
        history,
        currentTurn: 'Expedite that order from earlier under my updated budget.',
      });

      expect(trapped.antiPattern).toBe('last_turn_only_memory_dropped');
      expect(trapped.metrics.mode).toBe('last_turn_only_antipattern');
      expect(trapped.droppedTurnsCount).toBe(history.length - 1);
      expect(trapped.droppedFactsCount >= 4).toBeTruthy();
      expect(trapped.backReferenceDetected).toBe(true);
      expect(!trapped.messages.map((m) => m.content).join('\n').includes('ORD-4821')).toBeTruthy();
    });
  });

  describe('4. GonnaCrash World 3 Level 26 Simulator & Root Export Verification', () => {
    it('proves all 5 Level 26 strategies and exact 40,289 UC 3-Star Record', () => {
      const sim = simulateLevel26LongConversationMemory();

      expect(sim.levelKey).toBe('long_conversation_memory');
      expect(sim.strategy).toBe('rolling_summary_three_star');
      expect(sim.passedSla).toBe(true);
      expect(sim.isThreeStarRecord).toBe(true);
      expect(sim.costPerTaskUc).toBe(40_289);
      expect(sim.costPerTaskCents).toBe(0.0403);
      expect(sim.costBreakdownUc.appServerUc + sim.costBreakdownUc.memoryUc + sim.costBreakdownUc.llmUc).toBe(LEVEL26_SLA_TARGETS.threeStarBestCostUc);
      expect(LEVEL26_COST_COMPONENTS_UC.appServerSmallUc).toBe(289);
      expect(LEVEL26_COST_COMPONENTS_UC.conversationMemoryRollingUc).toBe(0);
      expect(LEVEL26_COST_COMPONENTS_UC.openaiSmallRollingUc).toBe(40_000);
      expect(sim.answeredPct >= LEVEL26_SLA_TARGETS.minAnsweredPct).toBeTruthy();
      expect(sim.accuracyPct >= LEVEL26_SLA_TARGETS.minAccuracyPct).toBeTruthy();
      expect(sim.costPerTaskUc <= LEVEL26_SLA_TARGETS.maxCostPerTaskUc).toBeTruthy();

      // Verify all 4 failing topologies fail for their exact GonnaCrash reasons
      const fullHist = sim.comparisons.full_history_naive;
      expect(fullHist.passedSla).toBe(false);
      expect(fullHist.passedCostSla).toBe(false);
      expect(fullHist.reasonCodes.includes('history_resent')).toBeTruthy();
      expect(fullHist.costPerTaskUc > LEVEL26_SLA_TARGETS.maxCostPerTaskUc).toBeTruthy();

      const lastTurnTrap = sim.comparisons.last_turn_only_trap;
      expect(lastTurnTrap.passedSla).toBe(false);
      expect(lastTurnTrap.passedAccuracySla).toBe(false);
      expect(lastTurnTrap.reasonCodes.includes('memory_dropped')).toBeTruthy();
      expect(lastTurnTrap.accuracyPct < LEVEL26_SLA_TARGETS.minAccuracyPct).toBeTruthy();

      const chainedTrap = sim.comparisons.context_builder_before_memory_trap;
      expect(chainedTrap.passedSla).toBe(false);
      expect(chainedTrap.passedAccuracySla).toBe(false);
      expect(chainedTrap.reasonCodes.includes('memory_dropped')).toBeTruthy();
      expect(chainedTrap.reasonCodes.includes('upstream_context_truncated')).toBeTruthy();

      const midModel = sim.comparisons.rolling_summary_mid_model;
      expect(midModel.passedSla).toBe(false);
      expect(midModel.passedCostSla).toBe(false);
      expect(midModel.reasonCodes.includes('budget_exceeded')).toBeTruthy();
      expect(midModel.costPerTaskUc > LEVEL26_SLA_TARGETS.maxCostPerTaskUc).toBeTruthy();

      // Live probes validate real engine behavior
      expect(sim.probes.backReferenceDetected).toBe(true);
      expect(sim.probes.orderAnchorRetainedInRollingSummary).toBe(true);
      expect(sim.probes.budgetSupersededCorrectly).toBe(true);
      expect(sim.probes.lastTurnOnlyDroppedAnchor).toBe(true);
      expect(sim.probes.contextBuilderBeforeMemoryDroppedAnchor).toBe(true);
      expect(sim.probes.perChatIsolationPreserved).toBe(true);
      expect(sim.probes.tokenSavingsPct > 35).toBeTruthy();
    });

    it('re-exports Level 26 symbols cleanly from @kido/ai-stream root without collisions', () => {
      expect(typeof rootPackage.RollingSummaryMemory).toBe('function');
      expect(typeof rootPackage.createRollingSummaryMemory).toBe('function');
      expect(typeof rootPackage.extractConversationFacts).toBe('function');
      expect(typeof rootPackage.mergeMemoryFacts).toBe('function');
      expect(typeof rootPackage.formatPinnedFactsBlock).toBe('function');
      expect(typeof rootPackage.hasBackReference).toBe('function');
      expect(typeof rootPackage.buildLastTurnOnlyPrompt).toBe('function');
      expect(typeof rootPackage.simulateLevel26LongConversationMemory).toBe('function');
      // Verify Level 25 voice-pipeline exports remain intact alongside Level 26
      expect(typeof rootPackage.simulateLevel25VoiceAssistantLatency).toBe('function');
    });
  });
});
