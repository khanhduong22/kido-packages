import { describe, it, expect } from 'bun:test';
import {
  buildSseResponseHeaders,
  CANONICAL_SSE_HEADERS,
  generateNginxSseLocationConfig,
  generateCaddySseProxyConfig,
} from './edge-flush-headers.js';
import {
  formatSseDataFrame,
  formatOpenAiDeltaFrame,
  formatSseEventFrame,
  formatSseDoneFrame,
  SseStreamParser,
  OpenAiDeltaChunk,
} from './sse-protocol.js';
import {
  tokenizeForSmoothStream,
  createSseTokenReadableStream,
  consumeSseReadableStream,
} from './readable-stream-engine.js';
import {
  Tier0CachedChunkStreamer,
  Tier1SingleNodeSseStreamer,
  Tier2DistributedPubSubSseStreamer,
  evaluateTtftSla,
} from './progressive-tier.js';
import {
  computeFullJitterBackoffMs,
  computeDecorrelatedJitterMs,
  parseDurationString,
  parseProviderRetryAfterMs,
  DualRpmTpmTokenBucket,
  MultiProviderQuotaPoolRouter,
  executeWithAiRateGuard,
  simulateLevel03RpmCeiling,
} from './rpm-rate-guard/index.js';
import {
  ProviderCircuitBreaker,
  DynamicHealthRouter,
  executeWithHedging,
  MultiProviderFallbackMesh,
  simulateLevel07PublicLaunch,
} from './provider-fallback/index.js';
import {
  chunkDocumentText,
  normalizeRagQuery,
  removeDiacritics,
  cosineSimilarity,
  cosineDistance,
  computeRrfScore,
  buildPgvectorSearchSql,
  buildPgvectorIndexSql,
  buildGroundedPrompt,
  extractSourceCitations,
  createRagCascadeOrchestrator,
  simulateLevel08InternalDocsQa,
  LocalCrossEncoderReranker,
  RemoteRerankApi,
  TwoStageRetrievalPipeline,
  createTwoStageRetrievalPipeline,
  simulateLevel09FindTheRightChunk,
  adaptDocumentChunkToCandidate,
  adaptCatalogProductToCandidate,
  RerankCandidate,
} from './rag-pipeline/index.js';



describe('@kido/ai-stream Test Suite', () => {
  // Test 1: Canonical SSE headers
  it('1. buildSseResponseHeaders returns canonical anti-buffering headers', () => {
    const headers = buildSseResponseHeaders();
    expect(headers['Content-Type']).toBe('text/event-stream; charset=utf-8');
    expect(headers['Cache-Control']).toBe('no-cache, no-transform');
    expect(headers['Connection']).toBe('keep-alive');
    expect(headers['X-Accel-Buffering']).toBe('no');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
  });

  // Test 2: Merges extra headers
  it('2. buildSseResponseHeaders merges custom extra headers', () => {
    const headers = buildSseResponseHeaders({
      'X-Custom-Trace': 'trace-123',
      'Access-Control-Allow-Origin': '*',
    });
    expect(headers['X-Custom-Trace']).toBe('trace-123');
    expect(headers['Access-Control-Allow-Origin']).toBe('*');
    expect(headers['X-Accel-Buffering']).toBe('no');
  });

  // Test 3: Nginx SSE snippet
  it('3. generateNginxSseLocationConfig generates unbuffered proxy directives', () => {
    const config = generateNginxSseLocationConfig('/v1/chat/completions');
    expect(config).toMatch(/location \/v1\/chat\/completions/);
    expect(config).toMatch(/proxy_buffering off;/);
    expect(config).toMatch(/proxy_cache off;/);
    expect(config).toMatch(/chunked_transfer_encoding on;/);
  });

  // Test 4: Caddy SSE snippet
  it('4. generateCaddySseProxyConfig generates flush_interval -1 directives', () => {
    const config = generateCaddySseProxyConfig('/api/stream/*');
    expect(config).toMatch(/@sse path \/api\/stream\/\*/);
    expect(config).toMatch(/flush_interval -1/);
  });

  // Test 5: formatSseDataFrame
  it('5. formatSseDataFrame formats both string and JSON payloads', () => {
    const strFrame = formatSseDataFrame('hello world');
    expect(strFrame).toBe('data: hello world\n\n');

    const jsonFrame = formatSseDataFrame({ score: 100 });
    expect(jsonFrame).toBe('data: {"score":100}\n\n');
  });

  // Test 6: formatOpenAiDeltaFrame
  it('6. formatOpenAiDeltaFrame creates compliant chat.completion.chunk', () => {
    const frame = formatOpenAiDeltaFrame('Xin chào!', {
      id: 'chat-99',
      model: 'openai_small',
    });
    expect(frame.startsWith('data: ')).toBeTruthy();
    expect(frame.endsWith('\n\n')).toBeTruthy();

    const json = JSON.parse(frame.slice(6, -2));
    expect(json.id).toBe('chat-99');
    expect(json.object).toBe('chat.completion.chunk');
    expect(json.model).toBe('openai_small');
    expect(json.choices[0].delta.content).toBe('Xin chào!');
    expect(json.choices[0].finish_reason).toBe(null);
  });

  // Test 7: formatSseEventFrame
  it('7. formatSseEventFrame formats named events with optional ID', () => {
    const frameWithoutId = formatSseEventFrame('meta', { query: 'test' });
    expect(frameWithoutId).toBe('event: meta\ndata: {"query":"test"}\n\n');

    const frameWithId = formatSseEventFrame('ping', 'pong', 'id-42');
    expect(frameWithId).toBe('event: ping\nid: id-42\ndata: pong\n\n');
  });

  // Test 8: formatSseDoneFrame
  it('8. formatSseDoneFrame formats standard terminal [DONE] frame', () => {
    expect(formatSseDoneFrame()).toBe('data: [DONE]\n\n');
  });

  // Test 9: SseStreamParser basic parsing
  it('9. SseStreamParser parses standard event blocks and custom events', () => {
    const parser = new SseStreamParser();
    const raw = 'event: greeting\ndata: {"msg":"Chào bạn"}\n\n';
    const events = parser.push(raw);

    expect(events.length).toBe(1);
    expect(events[0].event).toBe('greeting');
    expect(events[0].data).toBe('{"msg":"Chào bạn"}');
    expect(events[0].parsedJson).toEqual({ msg: 'Chào bạn' });
    expect(events[0].isDone).toBe(false);
  });

  // Test 10: SseStreamParser ignores comments
  it('10. SseStreamParser ignores keepalive comments starting with colon', () => {
    const parser = new SseStreamParser();
    const raw = ': stream-open\n: keepalive ping\ndata: actual-content\n\n';
    const events = parser.push(raw);

    expect(events.length).toBe(1);
    expect(events[0].data).toBe('actual-content');
  });

  // Test 11: SseStreamParser multi-line data
  it('11. SseStreamParser joins multiple data: lines with newlines per SSE standard', () => {
    const parser = new SseStreamParser();
    const raw = 'data: line 1\ndata: line 2\ndata: line 3\n\n';
    const events = parser.push(raw);

    expect(events.length).toBe(1);
    expect(events[0].data).toBe('line 1\nline 2\nline 3');
  });

  // Test 12: SseStreamParser isDone detection
  it('12. SseStreamParser detects [DONE] and done event names', () => {
    const parser = new SseStreamParser();
    const ev1 = parser.push('data: [DONE]\n\n');
    expect(ev1.length).toBe(1);
    expect(ev1[0].isDone).toBe(true);

    const ev2 = parser.push('event: done\ndata: {"finished":true}\n\n');
    expect(ev2.length).toBe(1);
    expect(ev2[0].isDone).toBe(true);
  });

  // Test 13: Multi-byte UTF-8 boundary splitting test (Crucial!)
  it('13. SseStreamParser handles multi-byte UTF-8 bytes split across TCP packets (1 byte at a time)', () => {
    const parser = new SseStreamParser();
    const originalText = 'Xin chào! Aria AI Assistant 🦫🎨 cọ vẽ tuyệt đỉnh!';
    const rawPayload = `data: ${JSON.stringify({ content: originalText })}\n\n`;
    const buffer = Buffer.from(rawPayload, 'utf-8');

    const receivedEvents: any[] = [];
    // Feed one single byte per push to simulate the most fragmented TCP packet stream possible
    for (let i = 0; i < buffer.length; i++) {
      const singleByteSlice = buffer.subarray(i, i + 1);
      const events = parser.push(singleByteSlice);
      if (events.length > 0) {
        receivedEvents.push(...events);
      }
    }
    const flushed = parser.flush();
    receivedEvents.push(...flushed);

    expect(receivedEvents.length).toBe(1);
    expect(receivedEvents[0].parsedJson.content).toBe(originalText);
    expect(!receivedEvents[0].parsedJson.content.includes('\uFFFD')).toBeTruthy();
  });

  // Test 14: tokenizeForSmoothStream join parity
  it('14. tokenizeForSmoothStream preserves exact string reconstruction (chunks.join("") === text)', () => {
    const text = 'Chào mừng bạn đến với Kido Packages! Cùng khám phá SSE streaming.';
    const chunks = tokenizeForSmoothStream(text, 2);
    expect(chunks.length > 1).toBeTruthy();
    expect(chunks.join('')).toBe(text);
  });

  // Test 15: tokenizeForSmoothStream preserves markdown, emojis, codeblocks
  it('15. tokenizeForSmoothStream preserves Markdown syntax and emoji clusters', () => {
    const text = '### 🎨 Aria Art Guide\n\n```typescript\nconst speed = 100;\n```\n- Bullet 🦫';
    const chunks = tokenizeForSmoothStream(text, 3);
    expect(chunks.join('')).toBe(text);
  });

  // Test 16: tokenizeForSmoothStream empty/edge inputs
  it('16. tokenizeForSmoothStream handles empty string and single token', () => {
    expect(tokenizeForSmoothStream('')).toEqual([]);
    expect(tokenizeForSmoothStream('hello', 5)).toEqual(['hello']);
  });

  // Test 17: createSseTokenReadableStream
  it('17. createSseTokenReadableStream flushes stream-open, meta, delta tokens and done', async () => {
    const stream = createSseTokenReadableStream({
      meta: { model: 'openai_small', session: 's-1' },
      tokenSource: ['Xin ', 'chào, ', 'Aria!'],
      chunkDelayMs: 2,
    });

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let accumulatedRaw = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) accumulatedRaw += decoder.decode(value);
    }

    expect(accumulatedRaw.includes(': stream-open\n\n')).toBeTruthy();
    expect(accumulatedRaw.includes('event: meta\ndata: {"model":"openai_small","session":"s-1"}\n\n')).toBeTruthy();
    expect(accumulatedRaw.includes('Xin ')).toBeTruthy();
    expect(accumulatedRaw.includes('Aria!')).toBeTruthy();
    expect(accumulatedRaw.includes('event: done\n')).toBeTruthy();
    expect(accumulatedRaw.includes('data: [DONE]\n\n')).toBeTruthy();
  });

  // Test 18: consumeSseReadableStream with text/event-stream
  it('18. consumeSseReadableStream consumes text/event-stream with TTFT metrics', async () => {
    const sseBody = [
      ': stream-open\n\n',
      'event: meta\ndata: {"recommendation":"watercolor"}\n\n',
      formatOpenAiDeltaFrame('Aria '),
      formatOpenAiDeltaFrame('Assistant!'),
      formatSseDoneFrame(),
    ].join('');

    const response = new Response(sseBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });

    const tokens: string[] = [];
    let receivedMeta: any = null;

    const result = await consumeSseReadableStream(response, {
      onMeta: (meta) => {
        receivedMeta = meta;
      },
      onToken: (tok) => {
        tokens.push(tok);
      },
    });

    expect(result.text).toBe('Aria Assistant!');
    expect(receivedMeta).toEqual({ recommendation: 'watercolor' });
    expect(tokens).toEqual(['Aria ', 'Assistant!']);
    expect(result.metrics.mode).toBe('sse');
    expect(result.metrics.chunkCount).toBe(2);
    expect(result.metrics.ttftMs >= 0).toBeTruthy();
  });

  // Test 19: consumeSseReadableStream with application/json fallback
  it('19. consumeSseReadableStream gracefully falls back on application/json', async () => {
    const jsonBody = JSON.stringify({
      advice: 'Sử dụng giấy vẽ màu nước 300gsm để đạt độ loang màu tối ưu.',
      meta: { source: 'cached-faq' },
    });

    const response = new Response(jsonBody, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

    let onDoneCalled = false;
    const result = await consumeSseReadableStream(response, {
      onDone: () => {
        onDoneCalled = true;
      },
    });

    expect(result.text).toBe('Sử dụng giấy vẽ màu nước 300gsm để đạt độ loang màu tối ưu.');
    expect(result.meta).toEqual({ source: 'cached-faq' });
    expect(result.metrics.mode).toBe('json-fallback');
    expect(result.metrics.chunkCount).toBe(1);
    expect(onDoneCalled).toBeTruthy();
  });

  // Test 20: Tier0CachedChunkStreamer
  it('20. Tier0CachedChunkStreamer synthesizes smooth stream from cached text with zero LLM cost', async () => {
    const tier0 = new Tier0CachedChunkStreamer();
    const stream = tier0.streamCachedResponse('Màu nước Daniel Smith', { sku: 'DS-01' }, 1);

    const response = new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    });

    const result = await consumeSseReadableStream(response);
    expect(result.text).toBe('Màu nước Daniel Smith');
    expect(result.meta.cacheHit).toBe(true);
    expect(result.meta.tier).toBe('tier0-cached');
  });

  // Test 21: Tier1SingleNodeSseStreamer
  it('21. Tier1SingleNodeSseStreamer creates Response with unbuffered edge headers', async () => {
    const tier1 = new Tier1SingleNodeSseStreamer();
    const response = tier1.createProxyResponse(['Token 1 ', 'Token 2'], {
      model: 'openai_small',
      extraHeaders: { 'X-Test': 'true' },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('X-Accel-Buffering')).toBe('no');
    expect(response.headers.get('X-Test')).toBe('true');

    const result = await consumeSseReadableStream(response);
    expect(result.text).toBe('Token 1 Token 2');
  });

  // Test 22: Tier2DistributedPubSubSseStreamer
  it('22. Tier2DistributedPubSubSseStreamer fans out tokens to distributed subscribers', async () => {
    const tier2 = new Tier2DistributedPubSubSseStreamer();
    const channelId = 'room-abc';
    const stream = tier2.subscribeChannelStream(channelId);

    const consumePromise = consumeSseReadableStream(
      new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    );

    // Give microtask tick to let subscription attach
    await new Promise((resolve) => setTimeout(resolve, 5));

    await tier2.publishToken(channelId, 'Xin ');
    await tier2.publishToken(channelId, 'Aria!');
    await tier2.publishDone(channelId, { totalTokens: 2 });

    const result = await consumePromise;
    expect(result.text).toBe('Xin Aria!');
  });

  // Test 23: evaluateTtftSla - World 3 Level 02 'faster_answers' Success
  it('23. evaluateTtftSla validates GonnaCrash Level 02 faster_answers (TTFT ~350ms <= 2,000ms SLA, 3-Star Best Cost: 0.0273¢)', () => {
    const report = evaluateTtftSla({
      ttftMs: 345,
      totalDurationMs: 1450,
      chunkCount: 38,
      totalChars: 180,
      mode: 'sse',
    }, 2000);

    expect(report.levelKey).toBe('faster_answers');
    expect(report.withinSla).toBe(true);
    expect(report.threeStarAwarded).toBe(true);
    expect(report.costPerTaskUsd).toBe(0.000273);
    expect(report.bestCostUsd).toBe(0.000273);
    expect(report.perceivedLatencyReductionPercent >= 90).toBeTruthy(); // ~91.8% reduction vs 4,200ms blocking HTTP
    expect(report.summary.includes('PASSED')).toBeTruthy();
  });

  // Test 24: evaluateTtftSla - SLA Breach case
  it('24. evaluateTtftSla detects breach when TTFT exceeds target threshold', () => {
    const report = evaluateTtftSla({
      ttftMs: 2500,
      totalDurationMs: 4500,
      chunkCount: 10,
      totalChars: 50,
      mode: 'sse',
    }, 2000);

    expect(report.withinSla).toBe(false);
    expect(report.threeStarAwarded).toBe(false);
    expect(report.summary.includes('BREACHED')).toBeTruthy();
  });

  // Test 25: computeFullJitterBackoffMs
  it('25. computeFullJitterBackoffMs bounds jitter and honors provider retryAfterMs', () => {
    const delay1 = computeFullJitterBackoffMs({
      attempt: 2,
      baseDelayMs: 100,
      maxDelayMs: 2000,
      rng: () => 0.5,
      mode: 'full',
    });
    // temp = min(2000, 100 * 2^2) = 400. 0.5 * 400 = 200
    expect(delay1).toBe(200);

    const delayEqual = computeFullJitterBackoffMs({
      attempt: 2,
      baseDelayMs: 100,
      maxDelayMs: 2000,
      rng: () => 0.5,
      mode: 'equal',
    });
    // temp = 400. 400/2 + 0.5*(400/2) = 200 + 100 = 300
    expect(delayEqual).toBe(300);

    // With provider retryAfterMs
    const delayWithRetryAfter = computeFullJitterBackoffMs({
      attempt: 1,
      baseDelayMs: 100,
      maxDelayMs: 2000,
      retryAfterMs: 800,
      rng: () => 0.1,
    });
    expect(delayWithRetryAfter).toBe(800);
  });

  // Test 26: computeDecorrelatedJitterMs
  it('26. computeDecorrelatedJitterMs decorrelates delay between base and 3x previous delay', () => {
    const delay = computeDecorrelatedJitterMs({
      previousDelayMs: 500,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      rng: () => 0.5,
    });
    // prev*3 - base = 1500 - 100 = 1400. 0.5 * 1400 + 100 = 800
    expect(delay).toBe(800);
  });

  // Test 27: parseDurationString
  it('27. parseDurationString parses ms, s, m, h and composite duration strings', () => {
    expect(parseDurationString('120ms')).toBe(120);
    expect(parseDurationString('1.5s')).toBe(1500);
    expect(parseDurationString('1m30s')).toBe(90000);
    expect(parseDurationString('6m0s')).toBe(360000);
    expect(parseDurationString('2h')).toBe(7200000);
    expect(parseDurationString('500')).toBe(500000); // pure seconds string
    expect(parseDurationString('invalid')).toBe(null);
  });

  // Test 28: parseProviderRetryAfterMs
  it('28. parseProviderRetryAfterMs extracts retry duration from diverse headers and error shapes', () => {
    // Direct ms header
    expect(parseProviderRetryAfterMs({ 'retry-after-ms': '350' })).toBe(350);

    // Standard retry-after seconds
    expect(parseProviderRetryAfterMs({ 'retry-after': '3' })).toBe(3000);

    // OpenAI reset string
    expect(parseProviderRetryAfterMs({ 'x-ratelimit-reset-requests': '2.5s' })).toBe(2500);

    // Gemini error message
    const geminiError = new Error('Resource exhausted. retryDelay: "1.8s"');
    expect(parseProviderRetryAfterMs(geminiError)).toBe(1800);

    // Fallback error message
    const msError = new Error('Please retry after 400ms');
    expect(parseProviderRetryAfterMs(msError)).toBe(400);
  });

  // Test 29: DualRpmTpmTokenBucket token estimation and acquisition
  it('29. DualRpmTpmTokenBucket estimates tokens and manages dual RPM/TPM capacity', () => {
    let mockTime = 1000;
    const bucket = new DualRpmTpmTokenBucket({
      maxRpm: 60, // 1 req/sec
      maxTpm: 6000, // 100 tokens/sec
      nowFn: () => mockTime,
    });

    expect(bucket.estimatePromptTokens('Hello world!')).toBe(4); // 12 chars / 3.5 ~ 4 tokens

    // Acquire valid capacity
    const acq1 = bucket.tryAcquire(500);
    expect(acq1.allowed).toBe(true);
    expect(acq1.remainingRpm).toBe(59);
    expect(acq1.remainingTpm).toBe(5500);

    // Attempt to exceed RPM by acquiring 60 more requests
    for (let i = 0; i < 59; i++) {
      bucket.tryAcquire(10);
    }
    const acqExceeded = bucket.tryAcquire(10);
    expect(acqExceeded.allowed).toBe(false);
    expect(acqExceeded.limitingFactor).toBe('rpm');
    expect(acqExceeded.waitMs > 0).toBeTruthy();

    // Advance time by 2000ms (2 seconds = +2 RPM refilled)
    mockTime += 2000;
    expect(bucket.canAcquire(10)).toBe(true);
  });

  // Test 30: DualRpmTpmTokenBucket syncFromProviderHeaders
  it('30. DualRpmTpmTokenBucket syncs state from provider rate limit headers', () => {
    const bucket = new DualRpmTpmTokenBucket({
      maxRpm: 100,
      maxTpm: 10000,
    });

    bucket.syncFromProviderHeaders({
      'x-ratelimit-remaining-requests': '15',
      'x-ratelimit-remaining-tokens': '2400',
    });

    const acq = bucket.tryAcquire(100);
    expect(acq.remainingRpm).toBe(14);
    expect(acq.remainingTpm).toBe(2300);
  });

  // Test 31: executeWithAiRateGuard retries on 429 and succeeds
  it('31. executeWithAiRateGuard retries on HTTP 429 and succeeds on subsequent try', async () => {
    let calls = 0;
    const retryHistory: any[] = [];

    const result = await executeWithAiRateGuard(
      async () => {
        calls++;
        if (calls === 1) {
          const err: any = new Error('Rate limit exceeded');
          err.status = 429;
          err.headers = { 'retry-after-ms': '10' };
          throw err;
        }
        return 'success-from-llm';
      },
      {
        baseDelayMs: 5,
        maxDelayMs: 50,
        onRetry: (info) => retryHistory.push(info),
      }
    );

    expect(result).toBe('success-from-llm');
    expect(calls).toBe(2);
    expect(retryHistory.length).toBe(1);
    expect(retryHistory[0].retryAfterMs).toBe(10);
  });

  // Test 32: executeWithAiRateGuard exhausts maxRetries on permanent failure
  it('32. executeWithAiRateGuard throws after exceeding maxRetries', async () => {
    let calls = 0;
    await expect(async () => (() =>
        executeWithAiRateGuard(
          async () => {
            calls++;
            const err: any = new Error('429 Too Many Requests');
            err.status = 429;
            throw err;
          },
          { maxRetries: 2, baseDelayMs: 2, maxDelayMs: 10 }
        ))()).rejects.toThrow(/429 Too Many Requests/);
    expect(calls).toBe(3); // initial + 2 retries
  });

  // Test 33: simulateLevel03RpmCeiling
  it('33. simulateLevel03RpmCeiling proves GonnaCrash Level 03 multi-pool + backoff 3-Star math', () => {
    const sim = simulateLevel03RpmCeiling();
    expect(sim.instantRetrySuccessRate).toBe(20); // 20% due to retry storm
    expect(sim.singleProviderBackoffSuccessRate).toBe(63.6); // 1x openai_mid crashes at 1:33!
    expect(sim.multiPoolBackoffSuccessRate).toBe(100); // 2x mid pools active-active 50/50
    expect(sim.backoffRetrySuccessRate).toBe(100); // 100% >= 99% SLA
    expect(sim.threeStarAwarded).toBe(true);
    expect(sim.qualityPercent).toBe(92);
    expect(sim.costPerTaskUsd).toBe(0.005403); // 0.5403¢/task (540,275 UC)
    expect(sim.ttftMs < 2000).toBeTruthy();
    expect(sim.verdict.includes('PASSED')).toBeTruthy();
  });

  // Test 34: MultiProviderQuotaPoolRouter active-active 50/50 quota sharding
  it('34. MultiProviderQuotaPoolRouter splits load 50/50 across independent vendor RPM/TPM pools', async () => {
    const poolOpenAi = new DualRpmTpmTokenBucket({ maxRpm: 2, maxTpm: 10000 });
    const poolAnthropic = new DualRpmTpmTokenBucket({ maxRpm: 2, maxTpm: 10000 });
    const router = new MultiProviderQuotaPoolRouter([
      { id: 'openai_mid', bucket: poolOpenAi },
      { id: 'anthropic_mid', bucket: poolAnthropic },
    ]);

    const servedBy: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await router.execute(async (providerId) => {
        servedBy.push(providerId);
        return `ok-${providerId}`;
      }, { estimatedTokens: 500 });
      expect(res.value.startsWith('ok-')).toBeTruthy();
    }

    // 4 burst requests succeed immediately across 2x 2-RPM pools (2 each) with 0 retries!
    expect(servedBy.filter((p) => p === 'openai_mid').length).toBe(2);
    expect(servedBy.filter((p) => p === 'anthropic_mid').length).toBe(2);
  });

  // Test 35: MultiProviderQuotaPoolRouter instant sibling failover on HTTP 429 (0ms wait)
  it('35. MultiProviderQuotaPoolRouter fails over immediately (0ms delay) to sibling pool on HTTP 429', async () => {
    const router = new MultiProviderQuotaPoolRouter([
      { id: 'openai_mid', bucket: new DualRpmTpmTokenBucket({ maxRpm: 60, maxTpm: 60000 }) },
      { id: 'anthropic_mid', bucket: new DualRpmTpmTokenBucket({ maxRpm: 60, maxTpm: 60000 }) },
    ]);

    const retryDelays: number[] = [];
    const res = await router.execute(
      async (providerId) => {
        if (providerId === 'openai_mid') {
          const err: any = new Error('429 rate limit exceeded');
          err.status = 429;
          throw err;
        }
        return 'answered-by-anthropic';
      },
      {
        estimatedTokens: 300,
        onRetry: ({ delayMs }) => retryDelays.push(delayMs),
      }
    );

    expect(res.providerId).toBe('anthropic_mid');
    expect(res.value).toBe('answered-by-anthropic');
    expect(retryDelays).toEqual([0]); // 0ms wait because sibling pool had immediate capacity!
  });

  // Test 36: ProviderCircuitBreaker lifecycle transitions (CLOSED -> OPEN -> HALF_OPEN -> CLOSED)
  it('36. ProviderCircuitBreaker transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED', () => {
    let mockTime = 1000;
    const cb = new ProviderCircuitBreaker({
      failureThreshold: 2,
      successThreshold: 2,
      resetTimeoutMs: 5000,
      now: () => mockTime,
    });

    expect(cb.getState()).toBe('CLOSED');
    expect(cb.canAttempt()).toBe(true);

    // 1st failure
    cb.recordFailure(new Error('500 Internal Server Error'));
    expect(cb.getState()).toBe('CLOSED');

    // 2nd failure trips breaker
    cb.recordFailure(new Error('503 Service Unavailable'));
    expect(cb.getState()).toBe('OPEN');
    expect(cb.canAttempt()).toBe(false);

    // Fast-forward time before cooldown
    mockTime += 2000;
    expect(cb.getState()).toBe('OPEN');
    expect(cb.canAttempt()).toBe(false);

    // Fast-forward time past 5000ms cooldown
    mockTime += 4000;
    expect(cb.getState()).toBe('HALF_OPEN');
    expect(cb.canAttempt()).toBe(true);

    // 1st probe success
    cb.recordSuccess();
    expect(cb.getState()).toBe('HALF_OPEN');

    // 2nd probe success closes breaker
    cb.recordSuccess();
    expect(cb.getState()).toBe('CLOSED');
    expect(cb.getStats().failureCount).toBe(0);
  });

  // Test 37: DynamicHealthRouter tracks EWMA latency and handles auto-quarantine
  it('37. DynamicHealthRouter tracks EWMA latency, error rate, and sorts candidates', () => {
    const router = new DynamicHealthRouter([
      { id: 'openai', model: 'openai_mid', priority: 0 },
      { id: 'anthropic', model: 'anthropic_mid', priority: 1 },
    ], { ewmaAlpha: 0.5 });

    // Initial candidates: openai is priority 0, anthropic is priority 1
    let cands = router.selectCandidates();
    expect(cands[0].endpoint.id).toBe('openai');
    expect(cands[1].endpoint.id).toBe('anthropic');

    // Record sample latencies
    router.recordSuccess('openai', 400);
    router.recordSuccess('openai', 300); // EWMA: 0.5 * 300 + 0.5 * 400 = 350
    expect(router.getProvider('openai')?.ewmaLatencyMs).toBe(350);

    // Trip OpenAI breaker
    router.recordFailure('openai', new Error('500 Outage'));
    router.recordFailure('openai', new Error('500 Outage'));
    router.recordFailure('openai', new Error('500 Outage'));

    // Candidates now immediately select Anthropic as #1
    cands = router.selectCandidates();
    expect(cands[0].endpoint.id).toBe('anthropic');
  });

  // Test 38: executeWithHedging resolves primary when fast without firing fallback
  it('38. executeWithHedging returns primary stream when primary responds before hedge delay', async () => {
    const encoder = new TextEncoder();
    let fallbackCalled = false;

    const res = await executeWithHedging(
      async () => {
        return new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: primary-chunk-1\n\n'));
            controller.close();
          },
        });
      },
      async () => {
        fallbackCalled = true;
        return new ReadableStream();
      },
      'primary',
      'fallback',
      { hedgeDelayMs: 200 }
    );

    expect(res.providerId).toBe('primary');
    expect(res.hedged).toBe(false);
    expect(fallbackCalled).toBe(false);

    const reader = res.stream.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value).includes('primary-chunk-1')).toBeTruthy();
  });

  // Test 39: executeWithHedging fires fallback on slow primary and aborts loser
  it('39. executeWithHedging launches fallback when primary lags and races first chunk', async () => {
    const encoder = new TextEncoder();
    let primaryAborted = false;

    const res = await executeWithHedging(
      async (signal) => {
        signal.addEventListener('abort', () => {
          primaryAborted = true;
        });
        // Slow primary that sleeps 500ms
        await new Promise((r) => setTimeout(r, 500));
        return new ReadableStream();
      },
      async () => {
        // Fast fallback that answers in 10ms
        await new Promise((r) => setTimeout(r, 10));
        return new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: fallback-chunk-1\n\n'));
            controller.close();
          },
        });
      },
      'openai',
      'anthropic',
      { hedgeDelayMs: 50 } // Low hedge delay to trigger race quickly
    );

    expect(res.providerId).toBe('anthropic');
    expect(res.hedged).toBe(true);
    expect(primaryAborted).toBe(true);

    const reader = res.stream.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value).includes('fallback-chunk-1')).toBeTruthy();
  });

  // Test 40: MultiProviderFallbackMesh instant failover from OpenAI to Anthropic
  it('40. MultiProviderFallbackMesh fails over immediately (0ms wait) from Primary to Fallback on 500', async () => {
    const encoder = new TextEncoder();
    const mesh = new MultiProviderFallbackMesh({
      providers: [
        { id: 'openai_mid', model: 'openai_mid', priority: 0 },
        { id: 'anthropic_mid', model: 'anthropic_mid', priority: 1 },
      ],
    });

    const servedProviders: string[] = [];

    const res = await mesh.executeStream(async (ep) => {
      servedProviders.push(ep.id);
      if (ep.id === 'openai_mid') {
        const err: any = new Error('500 Internal Server Error (OpenAI Degraded)');
        err.status = 500;
        throw err;
      }
      return new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: token-from-claude\n\n'));
          controller.close();
        },
      });
    });

    expect(res.providerId).toBe('anthropic_mid');
    expect(res.model).toBe('anthropic_mid');
    expect(res.attempts).toBe(2);
    expect(servedProviders).toEqual(['openai_mid', 'anthropic_mid']);
  });

  // Test 41: simulateLevel07PublicLaunch verifies GonnaCrash Level 07 3-Star metrics
  it('41. simulateLevel07PublicLaunch proves GonnaCrash Level 07 3-Star SLA & Best Cost', () => {
    // 1. Without fallback: Answered drops to ~65% (fails >= 99.5% SLA)
    const noFallback = simulateLevel07PublicLaunch({ hasFallback: false, hasRetryBackoff: false });
    expect(noFallback.passedAnsweredSla).toBe(false);
    expect(noFallback.isThreeStarRecord).toBe(false);

    // 2. With fallback but without retry backoff: Drops ~4% at edge transitions (fails >= 99.5% SLA)
    const fallbackNoRetry = simulateLevel07PublicLaunch({ hasFallback: true, hasRetryBackoff: false });
    expect(fallbackNoRetry.passedAnsweredSla).toBe(false);

    // 3. Complete Tier-1 Multi-Provider Fallback Mesh + Backoff: Hits 100% 3-Star SLA!
    const winning = simulateLevel07PublicLaunch({ hasFallback: true, hasRetryBackoff: true });
    expect(winning.passedAnsweredSla).toBe(true);
    expect(winning.answeredPpm >= 995_000).toBeTruthy(); // >= 99.5%
    expect(winning.passedTtftSla).toBe(true);
    expect(winning.averageTtftMs <= 1000).toBeTruthy(); // TTFT <= 1s
    expect(winning.passedCorrectSla).toBe(true);
    expect(winning.correctPpm >= 920_000).toBeTruthy(); // >= 92%
    expect(winning.passedCostSla).toBe(true);
    expect(winning.costPerTaskUc).toBe(356759); // 356,759 UC (0.3568¢/task)
    expect(winning.costPerTaskCents).toBe(0.3568);
    expect(winning.isThreeStarRecord).toBe(true);
    expect(winning.outageHandledGracefully).toBe(true);
  });

  // Test 42: chunkDocumentText chunking with token bounds & semantic overlap
  it('42. chunkDocumentText splits document into overlapping chunks with token estimation', () => {
    const text = `
Quy trình xin nghỉ phép tại Acme Store:
Nhân viên cần gửi đơn xin nghỉ phép trước tối thiểu 24 giờ trên ứng dụng di động.

Quy định chấm công và ân hạn:
Hệ thống cho phép ân hạn 1 phút so với giờ bắt đầu ca làm việc đã đăng ký.
Từ phút thứ 2 trở đi, lượt chấm công sẽ bị ghi nhận vào danh sách đi muộn.

Chính sách thưởng nóng 200.000 ₫:
Nhân viên đạt trên 130 giờ công trong tháng sẽ được thưởng nóng 200k cộng vào bảng lương.
    `.trim();

    const chunks = chunkDocumentText('doc_acme_sop', text, {
      maxTokens: 50,
      overlapTokens: 15,
    });

    expect(chunks.length >= 2).toBeTruthy();
    expect(chunks[0].documentId).toBe('doc_acme_sop');
    expect(chunks[0].chunkIndex).toBe(0);
    expect(chunks[0].content.includes('nghỉ phép')).toBeTruthy();
    expect(chunks[0].tokenCount > 0).toBeTruthy();

    // Empty text returns empty array
    expect(chunkDocumentText('doc_empty', '')).toEqual([]);
  });

  // Test 43: Pure vector math & RRF calculation
  it('43. Vector math calculates cosine similarity/distance and RRF fusion score', () => {
    const vecA = [1, 0, 0];
    const vecB = [1, 0, 0];
    const vecC = [0, 1, 0];
    const vecNear = [0.99, 0.05, 0];

    // Identical vectors
    expect(Number(cosineSimilarity(vecA, vecB).toFixed(4))).toBe(1);
    expect(Number(cosineDistance(vecA, vecB).toFixed(4))).toBe(0);

    // Orthogonal vectors
    expect(Number(cosineSimilarity(vecA, vecC).toFixed(4))).toBe(0);
    expect(Number(cosineDistance(vecA, vecC).toFixed(4))).toBe(1);

    // Near-identical vectors
    expect(cosineDistance(vecA, vecNear) < 0.05).toBeTruthy();

    // Reciprocal Rank Fusion: RRF(1, 1, 60) = 1/61 + 1/61 = 2/61 ≈ 0.032787
    const rrfBoth = computeRrfScore(1, 1, 60);
    expect(rrfBoth).toBe(0.032787);

    // Vector rank 1 only: 1/61 ≈ 0.016393
    const rrfVectorOnly = computeRrfScore(1, null, 60);
    expect(rrfVectorOnly).toBe(0.016393);
  });

  // Test 44: buildPgvectorSearchSql generates parameterized SQL for vector & halfvec
  it('44. buildPgvectorSearchSql and buildPgvectorIndexSql generate valid pgvector queries', () => {
    const search = buildPgvectorSearchSql({
      tableName: 'DocumentChunk',
      queryVector: [0.1, 0.2, 0.3],
      topK: 5,
      tenantId: 'acme',
      useHalfvec: true,
    });

    expect(search.sql.includes('DocumentChunk')).toBeTruthy();
    expect(search.sql.includes('halfvec <=>')).toBeTruthy();
    expect(search.sql.includes('LIMIT 5')).toBeTruthy();
    expect(search.sql.includes('"tenantId" = \'acme\'')).toBeTruthy();
    expect(search.vectorLiteral).toBe('[0.1,0.2,0.3]');

    const indexSql = buildPgvectorIndexSql({
      tableName: 'DocumentChunk',
      dimensions: 1536,
      useHalfvec: true,
    });
    expect(indexSql.includes('CREATE INDEX IF NOT EXISTS')).toBeTruthy();
    expect(indexSql.includes('USING hnsw (embedding halfvec_cosine_ops)')).toBeTruthy();
  });

  // Test 45: buildGroundedPrompt & extractSourceCitations
  it('45. buildGroundedPrompt creates anti-hallucination prompt and extracts citations', () => {
    const chunks = [
      { id: 'c1', title: 'Quy chế nghỉ phép', path: 'sop/leave.md', content: 'Nghỉ phép báo trước 24h.' },
      { id: 'c2', title: 'Chính sách thưởng nóng', path: 'sop/bonus.md', content: 'Thưởng 200k khi đạt 130 giờ công.' },
    ];

    const result = buildGroundedPrompt('Nghỉ phép cần báo trước bao lâu?', chunks, {
      companyName: 'ACME CORP',
    });

    expect(result.prompt.includes('ACME CORP')).toBeTruthy();
    expect(result.prompt.includes('Do NOT guess, speculate, or hallucinate')).toBeTruthy();
    expect(result.prompt.includes('[Doc 1] Quy chế nghỉ phép')).toBeTruthy();
    expect(result.prompt.includes('[Doc 2] Chính sách thưởng nóng')).toBeTruthy();
    expect(result.sources.length).toBe(2);

    // Citations extractor
    const citations = extractSourceCitations('Theo quy chế [Doc 1], bạn cần báo trước 24h, kèm thưởng [Doc 2].');
    expect(citations).toEqual([1, 2]);
  });

  // Test 46: RagCascadeOrchestrator 3-tier cascade short-circuits
  it('46. RagCascadeOrchestrator cascades Tier 1 -> Tier 2 -> Tier 3 with cache write-back', async () => {
    let embedCalls = 0;
    let vectorCalls = 0;
    let llmCalls = 0;

    const orchestrator = createRagCascadeOrchestrator({
      canonicalFaqs: [
        {
          intent: 'late_penalty',
          keywords: ['di tre phat sao', 'di muon phat sao'],
          reply: 'Ân hạn 1 phút, sau đó trừ chuyên cần.',
          sources: ['canonical:sop:late_penalty'],
        },
      ],
      semanticCacheThreshold: 0.12,
      embedQuery: async () => {
        embedCalls++;
        return [0.9, 0.1, 0.05];
      },
      searchVectorDb: async () => {
        vectorCalls++;
        return [
          { id: 'c1', title: 'Quy trình hoàn tiền', path: 'sop/refund.md', content: 'Hoàn tiền 100% nếu hàng vỡ nát.' },
        ];
      },
      callLlm: async () => {
        llmCalls++;
        return 'Dạ quy trình hoàn tiền 100% nếu hàng vỡ [Doc 1].';
      },
    });

    // 1. Tier 1: Canonical SOP Grep Match (0 embed, 0 vector, 0 LLM calls)
    const t1Res = await orchestrator.answerQuestion('Đi trễ phạt sao ạ?');
    expect(t1Res.tier).toBe('TIER_1_EXACT_OR_GREP');
    expect(t1Res.cached).toBe(true);
    expect(t1Res.answer.includes('Ân hạn 1 phút')).toBeTruthy();
    expect(embedCalls).toBe(0);
    expect(llmCalls).toBe(0);

    // 2. Tier 3: Uncached query -> RAG vector retrieval + LLM generation
    const t3Res = await orchestrator.answerQuestion('Khách làm vỡ hàng thì xử lý hoàn tiền thế nào?');
    expect(t3Res.tier).toBe('TIER_3_RAG_LLM');
    expect(t3Res.cached).toBe(false);
    expect(t3Res.answer.includes('hoàn tiền 100%')).toBeTruthy();
    expect(embedCalls).toBe(1);
    expect(vectorCalls).toBe(1);
    expect(llmCalls).toBe(1);

    // 3. Tier 1 Exact Cache Hit on subsequent identical query (0 embed, 0 vector, 0 LLM)
    const t1CacheRes = await orchestrator.answerQuestion('Khách làm vỡ hàng thì xử lý hoàn tiền thế nào?');
    expect(t1CacheRes.tier).toBe('TIER_1_EXACT_OR_GREP');
    expect(t1CacheRes.cached).toBe(true);
    expect(embedCalls).toBe(1); // Not called again!
    expect(llmCalls).toBe(1);   // Not called again!

    // 4. Invalidation purges caches
    orchestrator.invalidate();
    expect(orchestrator.getExactCacheSize()).toBe(0);
    expect(orchestrator.getSemanticCacheSize()).toBe(0);
  });

  // Test 47: simulateLevel08InternalDocsQa verifies GonnaCrash Level 08 3-Star metrics
  it('47. simulateLevel08InternalDocsQa proves GonnaCrash Level 08 3-Star SLA & Best Cost', () => {
    // 1. Without RAG: Model hallucinates, correctness ~28% < 72% SLA -> Fails!
    const noRag = simulateLevel08InternalDocsQa({ hasRagRetrieval: false, hasStreaming: true });
    expect(noRag.passedCorrectSla).toBe(false);
    expect(noRag.hallucinationPrevented).toBe(false);
    expect(noRag.isThreeStarRecord).toBe(false);

    // 2. With RAG but without Streaming: TTFT ~4.2s > 3s SLA -> Fails!
    const ragNoStream = simulateLevel08InternalDocsQa({ hasRagRetrieval: true, hasStreaming: false });
    expect(ragNoStream.passedTtftSla).toBe(false);
    expect(ragNoStream.isThreeStarRecord).toBe(false);

    // 3. Winning 3-Star: RAG Retrieval (pgvector top_5) + openai_mid + stream: True
    const winning = simulateLevel08InternalDocsQa({ hasRagRetrieval: true, hasStreaming: true });
    expect(winning.passedAnsweredSla).toBe(true);
    expect(winning.answeredPpm).toBe(1_000_000); // 100% answered
    expect(winning.passedTtftSla).toBe(true);
    expect(winning.averageTtftMs <= 3000).toBeTruthy();         // TTFT ~850ms <= 3s
    expect(winning.passedCorrectSla).toBe(true);
    expect(winning.correctPpm >= 720_000).toBeTruthy();         // Correctness >= 72%
    expect(winning.passedCostSla).toBe(true);
    expect(winning.costPerTaskUc).toBe(941357);   // 941,357 UC (0.9414¢/task)
    expect(winning.costPerTaskCents).toBe(0.9414);
    expect(winning.isThreeStarRecord).toBe(true);
    expect(winning.hallucinationPrevented).toBe(true);
    expect(winning.verdict.includes('PASSED')).toBeTruthy();
  });

  // Test 48: LocalCrossEncoderReranker evaluates phrase matching, proximity, and tie-breaking
  it('48. LocalCrossEncoderReranker evaluates query coverage, phrase matching, proximity, and tie-breaking', async () => {
    const reranker = new LocalCrossEncoderReranker();
    const query = 'chính sách hoàn tiền khi hàng vỡ';

    const candidates: RerankCandidate[] = [
      {
        id: 'chunk_1_distractor',
        title: 'Chính sách bảo mật thông tin',
        content: 'Chúng tôi cam kết bảo mật thông tin khách hàng và tài khoản thanh toán tiền hàng.',
        initialRank: 1,
        initialScore: 0.82,
      },
      {
        id: 'chunk_2_perfect_match',
        title: 'Quy định đổi trả và hoàn tiền sản phẩm vỡ hỏng',
        content: 'Chính sách hoàn tiền khi hàng vỡ trong quá trình vận chuyển: Khách hàng chụp ảnh kiện hàng, cửa hàng sẽ hoàn tiền 100% trong 24h.',
        initialRank: 2,
        initialScore: 0.79,
      },
      {
        id: 'chunk_3_partial',
        title: 'Quy trình đóng gói hàng hóa',
        content: 'Nhân viên cần bọc xốp bóng khí 3 lớp để tránh hàng vỡ trong quá trình lưu kho.',
        initialRank: 3,
        initialScore: 0.71,
      },
    ];

    const results = await reranker.rerank(query, candidates);
    expect(results.length).toBe(3);
    // Perfect match should rank #1 despite starting at rank 2
    expect(results[0].id).toBe('chunk_2_perfect_match');
    expect(results[0].rank).toBe(1);
    expect(results[0].initialRank).toBe(2);
    expect(results[0].score > results[1].score).toBeTruthy();
    expect(results[0].score >= 0.70).toBeTruthy();

    // Verify tie-breaking when two candidates have identical content
    const identicalCandidates: RerankCandidate[] = [
      { id: 'b_doc', content: 'Same content', initialRank: 2 },
      { id: 'a_doc', content: 'Same content', initialRank: 1 },
    ];
    const tieResults = await reranker.rerank('content', identicalCandidates);
    expect(tieResults[0].id).toBe('a_doc'); // Preserves lower initialRank (1 < 2)
  });

  // Test 49: LocalCrossEncoderReranker handles Vietnamese diacritics / accents and minRelevanceScore
  it('49. LocalCrossEncoderReranker handles Vietnamese diacritics and minRelevanceScore pruning', async () => {
    const reranker = new LocalCrossEncoderReranker();
    // Query without accents
    const query = 'mau nuoc hang hoa si chuyen nghiep';

    const candidates: RerankCandidate[] = [
      {
        id: 'c1',
        title: 'Màu nước hạng họa sĩ chuyên nghiệp Daniel Smith',
        content: 'Bộ màu nước hạng họa sĩ chuyên nghiệp dạng tuýp 15ml với độ bền sáng tối đa.',
      },
      {
        id: 'c2',
        title: 'Bút chì than vẽ phác thảo',
        content: 'Bút chì than mềm 2B 4B 6B cho người mới bắt đầu.',
      },
    ];

    const results = await reranker.rerank(query, candidates, { minRelevanceScore: 0.3 });
    // Candidate 1 matches via unaccented normalization, candidate 2 is filtered out by minRelevanceScore
    expect(results.length).toBe(1);
    expect(results[0].id).toBe('c1');
    expect(results[0].score >= 0.5).toBeTruthy();
  });

  // Test 50: RemoteRerankApi with mocked fetch for Cohere/Jina
  it('50. RemoteRerankApi formats request, parses relevance scores and respects topK', async () => {
    let capturedBody: any = null;
    let capturedHeaders: any = null;

    const mockFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedHeaders = init?.headers;
      capturedBody = JSON.parse(init?.body as string);
      return new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.965 },
            { index: 0, relevance_score: 0.421 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const reranker = new RemoteRerankApi({
      provider: 'cohere',
      apiKey: 'test-cohere-key',
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    const candidates: RerankCandidate[] = [
      { id: 'cand_0', content: 'Doc zero' },
      { id: 'cand_1', content: 'Doc one' },
    ];

    const results = await reranker.rerank('test query', candidates, { topK: 1 });
    expect(results.length).toBe(1);
    expect(results[0].id).toBe('cand_1');
    expect(results[0].score).toBe(0.965);
    expect(results[0].rank).toBe(1);
    expect(capturedBody.query).toBe('test query');
    expect(capturedBody.top_n).toBe(1);
    expect(capturedHeaders['Authorization']).toBe('Bearer test-cohere-key');
  });

  // Test 51: RemoteRerankApi fails over automatically to LocalCrossEncoderReranker on error
  it('51. RemoteRerankApi automatically falls back to LocalCrossEncoderReranker on remote failure', async () => {
    const failingFetch = async (): Promise<Response> => {
      return new Response('Internal Server Error', { status: 500 });
    };

    const reranker = new RemoteRerankApi({
      provider: 'cohere',
      apiKey: 'test-key',
      maxRetries: 1,
      fallbackToLocal: true,
      fetchFn: failingFetch as unknown as typeof fetch,
    });

    const candidates: RerankCandidate[] = [
      { id: 'c1', content: 'Irrelevant text', title: 'Wrong title' },
      { id: 'c2', content: 'This text explains exactly how to cancel subscription in 2 steps', title: 'Cancel Subscription Guide' },
    ];

    // Must not throw, should fall back seamlessly to LocalCrossEncoderReranker
    const results = await reranker.rerank('cancel subscription guide', candidates);
    expect(results.length).toBe(2);
    expect(results[0].id).toBe('c2'); // Correctly ranked by local fallback!
    expect(results[0].provider).toBe('local');
    expect(results[0].explanation?.includes('Fallback from cohere')).toBeTruthy();
  });

  // Test 52: TwoStageRetrievalPipeline executes Stage 1 Recall -> Stage 2 Rerank -> Stage 3 Pruning
  it('52. TwoStageRetrievalPipeline coordinates Broad Recall -> Precision Rerank -> Context Pruning', async () => {
    // Mock retriever returning 20 candidates (Stage 1 Broad Recall)
    const mockRetriever = async (query: string, topK: number): Promise<RerankCandidate[]> => {
      const all: RerankCandidate[] = [];
      for (let i = 1; i <= topK; i++) {
        if (i === 17) {
          // Ground truth chunk buried deep at position 17 in vector recall
          all.push({
            id: `chunk_${i}_ground_truth`,
            title: 'SOP Xử lý sự cố rách vỡ sản phẩm',
            content: 'Khi hàng bị vỡ, nhân viên chụp 3 góc ảnh và bấm hoàn tiền ngay cho khách.',
            initialRank: i,
            initialScore: 0.65,
          });
        } else {
          all.push({
            id: `chunk_${i}_distractor`,
            title: `Tài liệu quy trình chung số ${i}`,
            content: `Nội dung tổng quát về bảo hộ lao động và nội quy công ty số ${i}.`,
            initialRank: i,
            initialScore: 0.70 + (i * 0.005),
          });
        }
      }
      return all;
    };

    const pipeline = createTwoStageRetrievalPipeline({
      stage1RecallTopK: 20,
      stage2FinalTopK: 5,
      minRelevanceScore: 0.1,
      reranker: new LocalCrossEncoderReranker(),
      retriever: mockRetriever,
    });

    const result = await pipeline.execute('khi hàng bị vỡ hoàn tiền cho khách');
    expect(result.stage1Count).toBe(20);
    expect(result.stage2Count).toBe(5); // Pruned from 20 down to top 5
    expect(result.finalCount).toBe(5);
    expect(result.distractorsPruned).toBe(15);

    // Buried chunk #17 is propelled to #1 by cross-encoder!
    expect(result.finalCandidates[0].id).toBe('chunk_17_ground_truth');
    expect(result.finalCandidates[0].rank).toBe(1);
    expect(result.finalCandidates[0].initialRank).toBe(17);
    expect(result.finalCandidates[0].score >= 0.55).toBeTruthy();
  });

  // Test 53: simulateLevel09FindTheRightChunk proves GonnaCrash Level 09 3-Star SLA & Best Cost
  it('53. simulateLevel09FindTheRightChunk proves GonnaCrash Level 09 3-Star SLA & Best Cost', () => {
    // 1. Without Reranker: Naive vector search suffers from semantic drift -> correctness ~72.5% < 85% SLA -> Fails!
    const noReranker = simulateLevel09FindTheRightChunk({ hasReranker: false, hasStreaming: true });
    expect(noReranker.passedCorrectSla).toBe(false);
    expect(noReranker.correctPpm < 850_000).toBeTruthy();
    expect(noReranker.isThreeStarRecord).toBe(false);

    // 2. With Reranker but without Streaming: TTFT ~4.2s > 3s SLA -> Fails!
    const rerankNoStream = simulateLevel09FindTheRightChunk({ hasReranker: true, hasStreaming: false });
    expect(rerankNoStream.passedTtftSla).toBe(false);
    expect(rerankNoStream.isThreeStarRecord).toBe(false);

    // 3. Winning 3-Star: pgvector top_20 recall + rerank_api top_5 + openai_mid with stream: True
    const winning = simulateLevel09FindTheRightChunk({ hasReranker: true, hasStreaming: true });
    expect(winning.passedAnsweredSla).toBe(true);
    expect(winning.answeredPpm).toBe(1_000_000); // 100% answered >= 99%
    expect(winning.passedTtftSla).toBe(true);
    expect(winning.averageTtftMs <= 3000).toBeTruthy();         // TTFT ~880ms <= 3.0s
    expect(winning.passedCorrectSla).toBe(true);
    expect(winning.correctPpm >= 850_000).toBeTruthy();         // Accuracy ~91.7% >= 85%
    expect(winning.passedCostSla).toBe(true);
    expect(winning.costPerTaskUc).toBe(1041357);  // Exactly 1,041,357 UC (1.0414¢/task)
    expect(winning.costPerTaskCents).toBe(1.0414);
    expect(winning.isThreeStarRecord).toBe(true); // Proves Best Cost 3-Star record!
    expect(winning.accuracyImprovement >= 15).toBeTruthy();     // Jumps from ~72.5% to ~91.7% (+19.2%)
    expect(winning.verdict.includes('PASSED')).toBeTruthy();
  });

  // Test 54: Catalog adapters convert products and document chunks seamlessly
  it('54. Catalog adapters convert products and document chunks to RerankCandidates', () => {
    const catalogProduct = {
      id: 'prod_123',
      name: 'Màu Nước Holbein Artists Water Color 15ml',
      brand: 'Holbein',
      category: 'Màu Nước & Loang Màu',
      tags: ['họa sĩ', 'tuýp 15ml', 'nhật bản'],
      description: 'Màu nước cao cấp từ Nhật Bản, độ hạt mịn và độ trong suốt hoàn hảo.',
      price: 185000,
      matchScore: 0.88,
    };

    const candidate = adaptCatalogProductToCandidate(catalogProduct, 1);
    expect(candidate.id).toBe('prod_123');
    expect(candidate.title).toBe('Màu Nước Holbein Artists Water Color 15ml');
    expect(candidate.content.includes('Holbein')).toBeTruthy();
    expect(candidate.content.includes('185.000đ')).toBeTruthy();
    expect(candidate.initialScore).toBe(0.88);
    expect(candidate.initialRank).toBe(1);

    const docChunk = {
      id: 'doc_sop_01',
      documentId: 'sop_wms',
      chunkIndex: 2,
      title: 'Quy trình giao hàng nhanh',
      content: 'Shipper cần đối chiếu mã đơn hàng trước khi bấm hoàn tất.',
      similarity: 0.77,
    };

    const docCandidate = adaptDocumentChunkToCandidate(docChunk, 3);
    expect(docCandidate.id).toBe('doc_sop_01');
    expect(docCandidate.title).toBe('Quy trình giao hàng nhanh');
    expect(docCandidate.initialScore).toBe(0.77);
    expect(docCandidate.initialRank).toBe(3);
    expect(docCandidate.metadata?.documentId).toBe('sop_wms');
  });
});



