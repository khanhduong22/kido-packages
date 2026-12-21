/**
 * @kido/ai-stream - Level 13 Per-User Token Quota & 3-Layer EDoS Shield Test Suite
 */
import { describe, it, expect } from 'bun:test';

import {
  PerUserTokenQuotaManager,
  InMemoryQuotaStore,
  DEFAULT_PER_USER_QUOTA_POLICY,
  VALKEY_PER_USER_QUOTA_LUA,
  clampChatPrompt,
  EdosChatbotShield,
  simulateLevel13BudgetBurningChatbot,
} from '../src/quota-manager/index.js';
import {
  DualRpmTpmTokenBucket,
  MultiProviderQuotaPoolRouter,
} from '../src/rpm-rate-guard/index.js';

const BASE_TIME = 1_700_000_000_000;

describe('Level 13 Per-User Token Quota & 3-Layer EDoS Shield', () => {
  describe('1. InMemoryQuotaStore & VALKEY_PER_USER_QUOTA_LUA', () => {
    it('evicts least-recently-used entries at maxEntries capacity', () => {
      const store = new InMemoryQuotaStore({ maxEntries: 3 });
      const mk = (v: number) => ({
        minuteBucket: 1, dayBucket: 1, requestsMinute: v, requestsDay: v,
        tokensMinute: v * 10, tokensDay: v * 10, violations: 0, lastAccessMs: BASE_TIME,
      });

      store.set('u1', mk(1));
      store.set('u2', mk(2));
      store.set('u3', mk(3));
      expect(store.size()).toBe(3);

      // Refresh u1 recency via get(), so u2 becomes the LRU entry
      expect(store.get('u1')?.requestsMinute).toBe(1);
      store.set('u4', mk(4));

      expect(store.size()).toBe(3);
      expect(store.has('u1')).toBe(true);
      expect(store.has('u2')).toBe(false);
      expect(store.has('u3')).toBe(true);
      expect(store.has('u4')).toBe(true);
    });

    it('exports atomic Redis/Valkey Lua script covering 413 and minute/day windows', () => {
      for (const token of [
        'SINGLE_PROMPT_TOO_LARGE',
        'MINUTE_RPM_EXCEEDED',
        'DAY_RPD_EXCEEDED',
        'MINUTE_TPM_EXCEEDED',
        'DAY_TPD_EXCEEDED',
        'PEXPIRE',
      ]) {
        expect(VALKEY_PER_USER_QUOTA_LUA.includes(token), `Lua missing ${token}`).toBeTruthy();
      }
    });
  });

  describe('2. PerUserTokenQuotaManager', () => {
    it('pre-flight rejects 50,000-token paste with 413 and 0 LLM tokens deducted', () => {
      let now = BASE_TIME;
      const mgr = new PerUserTokenQuotaManager({ now: () => now });

      const first = mgr.checkAndConsume({ subjectId: 'user-paste', estimatedInputTokens: 120 });
      expect(first.allowed).toBe(true);
      expect(first.httpStatus).toBe(200);

      const abuse = mgr.checkAndConsume({ subjectId: 'user-paste', estimatedInputTokens: 50_000 });
      expect(abuse.allowed).toBe(false);
      expect(abuse.httpStatus).toBe(413);
      expect(abuse.reason).toBe('SINGLE_PROMPT_TOO_LARGE');
      expect(abuse.headers['X-Quota-Blocked']).toBe('1');
      expect(abuse.retryAfterSeconds).toBe(0);

      // Verify 0 tokens were added for the rejected 50,000-token prompt
      const snap = mgr.getSnapshot('user-paste');
      expect(snap.requestsMinute).toBe(1);
      expect(snap.tokensMinute).toBe(120);
      expect(snap.tokensDay).toBe(120);
      expect(snap.violations).toBe(1);
    });

    it('enforces minute RPM and resets cleanly on next minute window', () => {
      let now = BASE_TIME;
      const mgr = new PerUserTokenQuotaManager({
        policy: { maxRequestsPerMinute: 3, maxRequestsPerDay: 20 },
        now: () => now,
      });

      for (let i = 0; i < 3; i++) {
        const res = mgr.checkAndConsume({ subjectId: 'rpm-user', estimatedInputTokens: 50 });
        expect(res.allowed).toBe(true);
        expect(res.remainingRequestsMinute).toBe(2 - i);
      }

      const blocked = mgr.checkAndConsume({ subjectId: 'rpm-user', estimatedInputTokens: 50 });
      expect(blocked.allowed).toBe(false);
      expect(blocked.httpStatus).toBe(429);
      expect(blocked.reason).toBe('MINUTE_RPM_EXCEEDED');
      expect(blocked.headers['X-Quota-Blocked']).toBe('1');
      expect(blocked.retryAfterSeconds >= 1).toBeTruthy();

      now += 61_000;
      const recovered = mgr.checkAndConsume({ subjectId: 'rpm-user', estimatedInputTokens: 50 });
      expect(recovered.allowed).toBe(true);
      expect(recovered.remainingRequestsMinute).toBe(2);
      expect(recovered.remainingRequestsDay).toBe(16);
    });

    it('enforces day RPD limit across minute boundaries until day rollover', () => {
      let now = BASE_TIME;
      const mgr = new PerUserTokenQuotaManager({
        policy: { maxRequestsPerMinute: 10, maxRequestsPerDay: 4 },
        now: () => now,
      });

      for (let i = 0; i < 4; i++) {
        now += 65_000;
        expect(mgr.checkAndConsume({ subjectId: 'rpd-user', estimatedInputTokens: 20 }).allowed).toBe(true);
      }

      const blocked = mgr.checkAndConsume({ subjectId: 'rpd-user', estimatedInputTokens: 20 });
      expect(blocked.allowed).toBe(false);
      expect(blocked.httpStatus).toBe(429);
      expect(blocked.reason).toBe('DAY_RPD_EXCEEDED');
      expect(blocked.retryAfterSeconds > 60).toBeTruthy();

      now += 86_400_000;
      expect(mgr.checkAndConsume({ subjectId: 'rpd-user', estimatedInputTokens: 20 }).allowed).toBe(true);
    });

    it('enforces minute TPM and day TPD limits independently', () => {
      let now = BASE_TIME;
      const mgr = new PerUserTokenQuotaManager({
        policy: {
          maxRequestsPerMinute: 100,
          maxRequestsPerDay: 500,
          maxTokensPerMinute: 500,
          maxTokensPerDay: 900,
          maxSinglePromptTokens: 400,
        },
        now: () => now,
      });

      expect(mgr.checkAndConsume({ subjectId: 'tpm-user', estimatedInputTokens: 300 }).allowed).toBe(true);
      const minBlocked = mgr.checkAndConsume({ subjectId: 'tpm-user', estimatedInputTokens: 250 });
      expect(minBlocked.allowed).toBe(false);
      expect(minBlocked.httpStatus).toBe(429);
      expect(minBlocked.reason).toBe('MINUTE_TPM_EXCEEDED');

      // Advance 2 minutes: minute TPM resets, but day TPD (300/900 used) remains
      now += 120_000;
      expect(mgr.checkAndConsume({ subjectId: 'tpm-user', estimatedInputTokens: 350 }).allowed).toBe(true);
      now += 120_000;
      const dayBlocked = mgr.checkAndConsume({ subjectId: 'tpm-user', estimatedInputTokens: 300 });
      expect(dayBlocked.allowed).toBe(false);
      expect(dayBlocked.httpStatus).toBe(429);
      expect(dayBlocked.reason).toBe('DAY_TPD_EXCEEDED');
    });

    it('reconciles completionTokens and input delta via recordCompletionTokens', () => {
      const mgr = new PerUserTokenQuotaManager({ now: () => BASE_TIME });
      mgr.checkAndConsume({ subjectId: 'rec-user', estimatedInputTokens: 600 });

      const snap = mgr.recordCompletionTokens({
        subjectId: 'rec-user',
        estimatedInputTokens: 600,
        actualInputTokens: 150,
        completionTokens: 80,
      });
      // 600 + 80 + (150 - 600) = 230 tokens
      expect(snap.tokensMinute).toBe(230);
      expect(snap.tokensDay).toBe(230);
      expect(snap.remainingTokensMinute).toBe(DEFAULT_PER_USER_QUOTA_POLICY.maxTokensPerMinute - 230);
    });

    it('supports anonymous/authenticated/vip tiers with custom overrides and challenge threshold', () => {
      const mgr = new PerUserTokenQuotaManager({
        tierOverrides: {
          vip: { maxRequestsPerMinute: 50 },
        },
        now: () => BASE_TIME,
      });

      expect(mgr.resolvePolicy('anonymous').maxRequestsPerMinute).toBe(6);
      expect(mgr.resolvePolicy('authenticated').maxRequestsPerMinute).toBe(12);
      expect(mgr.resolvePolicy('vip').maxRequestsPerMinute).toBe(50);

      // 3 violations on anonymous user triggers requiresChallenge
      for (let i = 1; i <= 3; i++) {
        const res = mgr.checkAndConsume({ subjectId: 'anon-1', tier: 'anonymous', estimatedInputTokens: 9999 });
        expect(res.allowed).toBe(false);
        expect(res.requiresChallenge).toBe(i >= 3);
        if (i >= 3) expect(res.headers['X-Quota-Challenge-Required']).toBe('1');
      }
      mgr.reset('anon-1');
      expect(mgr.getSnapshot('anon-1', { tier: 'anonymous' }).violations).toBe(0);
    });
  });

  describe('3. clampChatPrompt & EdosChatbotShield', () => {
    it('strips email chains/signatures, collapses spam floods, and clamps query & history', () => {
      const bloatedQuery =
        'Cho mình hỏi giấy màu nước 300gsm loại nào tốt ạ? ' +
        'a'.repeat(50) +
        '\nDuplicate line check\nDuplicate line check\n' +
        '\nOn Mon, Nov 17, 2026 at 09:00 AM Support <help@example.com> wrote:\n' +
        '> Old quoted message\n'.repeat(80) +
        '\n--\nSent from my iPhone\nThis email and any attachments are confidential.';

      const res = clampChatPrompt(
        {
          query: bloatedQuery,
          history: Array.from({ length: 8 }, (_, idx) => ({
            role: idx % 2 === 0 ? 'user' : 'assistant',
            content: `Turn ${idx}: ${'b'.repeat(700)}`,
          })),
        },
        { maxQueryChars: 300, maxPromptTokens: 120, maxHistoryTurns: 4, maxHistoryTurnChars: 150 }
      );

      expect(res.wasClamped).toBe(true);
      expect(res.tokensSaved > 50).toBeTruthy();
      expect(res.cleanQuery.includes('giấy màu nước 300gsm')).toBeTruthy();
      expect(!res.cleanQuery.includes('Old quoted message')).toBeTruthy();
      expect(!res.cleanQuery.includes('aaaaaaaaaa')).toBeTruthy();
      expect(res.cleanQuery.length <= 300).toBeTruthy();
      expect(res.cleanHistory.length).toBe(4);
      expect(res.cleanHistory.every((t) => t.content.length <= 150)).toBeTruthy();
    });

    it('orchestrates 3-layer shield: 413 block on botnet & 50/50 split + token refund on email paste', async () => {
      const quotaManager = new PerUserTokenQuotaManager({ now: () => BASE_TIME });
      const router = new MultiProviderQuotaPoolRouter([
        { id: 'openai_small', bucket: new DualRpmTpmTokenBucket({ maxRpm: 100, maxTpm: 100_000 }) },
        { id: 'anthropic_small', bucket: new DualRpmTpmTokenBucket({ maxRpm: 100, maxTpm: 100_000 }) },
      ]);
      const shield = new EdosChatbotShield({
        quotaManager,
        router,
        clampOptions: { maxQueryChars: 400, maxPromptTokens: 120 },
      });

      let invoked = 0;
      const botPaste = 'book '.repeat(45_000);
      const blocked = await shield.execute(
        { subjectId: 'bot-1', tier: 'anonymous', query: botPaste, nowMs: BASE_TIME },
        async () => {
          invoked++;
          return 'should not run';
        }
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.httpStatus).toBe(413);
      expect(blocked.attempts).toBe(0);
      expect(invoked).toBe(0);
      expect(quotaManager.getSnapshot('bot-1').tokensMinute).toBe(0);

      const emailThread =
        'Tư vấn cọ tỉa nét mảnh ạ.\nOn Tue, Nov 18, 2026 at 10:00 AM User wrote:\n' +
        '> old quoted reply line with extra noise '.repeat(40);
      const seenPools: string[] = [];

      for (let i = 0; i < 4; i++) {
        const ok = await shield.execute(
          { subjectId: `legit-${i}`, query: emailThread, nowMs: BASE_TIME },
          async (ctx) => {
            seenPools.push(ctx.providerId);
            expect(!ctx.cleanQuery.includes('old quoted reply')).toBeTruthy();
            return { result: 'Khạp khạp! Chọn cọ tỉa số 00 nha.', completionTokens: 20 };
          }
        );
        expect(ok.allowed).toBe(true);
        expect(ok.httpStatus).toBe(200);
        expect(ok.tokensSaved > 0).toBeTruthy();
        expect(ok.snapshot.tokensMinute < ok.clamped!.rawTokens).toBeTruthy();
        expect(ok.headers['X-Quota-Remaining-Requests']).toBeTruthy();
        expect(ok.headers['X-Quota-Remaining-Tokens']).toBeTruthy();
      }

      expect(seenPools.filter((p) => p === 'openai_small').length).toBe(2);
      expect(seenPools.filter((p) => p === 'anthropic_small').length).toBe(2);
    });
  });

  describe('4. simulateLevel13BudgetBurningChatbot', () => {
    it('proves SLA failures without QuotaManager, ContextBuilder, or 2nd Small pool', () => {
      const noQuota = simulateLevel13BudgetBurningChatbot({ hasQuotaManager: false });
      expect(noQuota.passedSla).toBe(false);
      expect(noQuota.edosAttacksBlocked).toBe(0);
      expect(noQuota.edosTokensBurned > 0).toBeTruthy();
      expect(noQuota.costPerTaskUc > noQuota.budgetUc).toBeTruthy();

      const noContext = simulateLevel13BudgetBurningChatbot({ hasContextBuilder: false });
      expect(noContext.passedSla).toBe(false);
      expect(noContext.passedAccuracySla).toBe(false);
      expect(noContext.accuracyPct < 85).toBeTruthy();

      const onePool = simulateLevel13BudgetBurningChatbot({ activeSmallPools: 1 });
      expect(onePool.passedSla).toBe(false);
      expect(onePool.passedAnsweredSla).toBe(false);
      expect(onePool.answeredPct < 99).toBeTruthy();

      const noStream = simulateLevel13BudgetBurningChatbot({ stream: false });
      expect(noStream.passedSla).toBe(false);
      expect(noStream.passedTtftSla).toBe(false);

      const noRetry = simulateLevel13BudgetBurningChatbot({ retryMode: 'none' });
      expect(noRetry.passedSla).toBe(false);
    });

    it('achieves 100% 3-Star SLA with 3-Layer EDoS Shield at 27,266 UC/task', () => {
      const optimal = simulateLevel13BudgetBurningChatbot({
        hasQuotaManager: true,
        hasContextBuilder: true,
        activeSmallPools: 2,
        retryMode: 'backoff',
        stream: true,
      });

      expect(optimal.totalTicks).toBe(420);
      expect(optimal.legitimateTasks).toBe(2760);
      expect(optimal.edosAttacksBlocked).toBe(optimal.edosAttacksAttempted);
      expect(optimal.edosTokensBurned).toBe(0);
      expect(optimal.answeredPct >= 99).toBeTruthy();
      expect(optimal.ttftMs <= 2000).toBeTruthy();
      expect(optimal.accuracyPct >= 85).toBeTruthy();
      expect(optimal.costPerTaskUc).toBe(27_266);
      expect(optimal.passedSla).toBe(true);
      expect(optimal.isThreeStarRecord).toBe(true);
    });
  });
});
