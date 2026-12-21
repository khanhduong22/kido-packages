/**
 * @kido/ai-stream - Level 09 Cross-Encoder Reranker & Two-Stage Retrieval Verification Suite
 *
 * Verifies:
 * 1. LocalCrossEncoderReranker: scoring, query term coverage, phrase proximity, and deterministic tie-breaking.
 * 2. RemoteRerankApi: mock fetch, payload formatting, error handling, retries, and automatic fallback to LocalCrossEncoder.
 * 3. TwoStageRetrievalPipeline: Stage 1 Broad Recall (top 20) -> Stage 2 Cross-Encoder Rerank -> Stage 3 Context Pruning (top 5 + threshold).
 * 4. simulateLevel09FindTheRightChunk: GonnaCrash World 3 Level 09 3-Star SLA validation:
 *    - Answered >= 99%
 *    - First word <= 3.0s
 *    - Correct >= 85% (accuracy jumps from ~72% to >= 87% / 91.67%)
 *    - Cost <= 1.20¢/task (1,200,000 UC), proving Best Cost 1.0414¢/task (1,041,357 UC).
 */

import { describe, it, expect } from 'bun:test';

import {
  LocalCrossEncoderReranker,
  RemoteRerankApi,
  createTwoStageRetrievalPipeline,
  simulateLevel09FindTheRightChunk,
  adaptDocumentChunkToCandidate,
  adaptCatalogProductToCandidate,
  type RerankCandidate,
  AsyncIngestionQueue,
  IngestionPacer,
  MicroBatchChunker,
  IngestionWorker,
  buildPgvectorBatchInsertSql,
  simulateLevel10FreshDocsHourly,
  computeIngestionDecorrelatedJitterMs,
  computeIngestionFullJitterMs,
  adaptKnowledgeDocumentToIngestionJob,
  createCommerceAsyncIngestionPipeline,
  type IngestionJob,
  type BatchUpsertItem,
  stripEmailReplyChain,
  stripLegalDisclaimers,
  stripSignatureBlocks,
  slidingWindowContext,
  ContextBuilder,
  sanitizeContext,
  simulateLevel12BloatedTickets,
  sanitizeSupportTicket,
  type ContextSanitizerOptions,
  type SanitizeResult,
  type GonnaCrashLevel12SimOptions,
  type Level12SimulationResult,
  type SupportTicketLike,
} from '../src/index.js';

describe('Level 09 Cross-Encoder Reranker & Two-Stage Retrieval Suite', () => {

  // ==========================================================================
  // 1. LocalCrossEncoderReranker Unit Tests
  // ==========================================================================
  describe('1. LocalCrossEncoderReranker', () => {
    it('accurately scores candidates based on exact match, proximity, and query coverage', async () => {
      const reranker = new LocalCrossEncoderReranker();
      const query = 'chính sách hoàn tiền khi hàng vỡ';

      const candidates: RerankCandidate[] = [
        {
          id: 'chunk_distractor',
          title: 'Quy định bảo mật thông tin',
          content: 'Bảo mật thông tin thanh toán tiền và tài khoản ngân hàng của khách.',
          initialRank: 1,
          initialScore: 0.85,
        },
        {
          id: 'chunk_exact',
          title: 'Chính sách hoàn tiền khi hàng vỡ',
          content: 'Khi hàng vỡ trong vận chuyển, khách hàng chụp ảnh gửi hỗ trợ để nhận hoàn tiền 100% trong 24 giờ.',
          initialRank: 2,
          initialScore: 0.72,
        },
        {
          id: 'chunk_partial',
          title: 'Quy trình đóng gói hàng dễ vỡ',
          content: 'Đóng gói hàng dễ vỡ với mút xốp chống sốc 3 lớp trước khi giao vận.',
          initialRank: 3,
          initialScore: 0.68,
        },
      ];

      const results = await reranker.rerank(query, candidates);

      expect(results.length).toBe(3);
      // Perfect match must be promoted to rank 1 despite starting at rank 2
      expect(results[0].id).toBe('chunk_exact');
      expect(results[0].rank).toBe(1);
      expect(results[0].initialRank).toBe(2);
      expect(results[0].score > results[1].score).toBeTruthy();
      expect(results[0].score >= 0.70).toBeTruthy();
      expect(results[0].score <= 1.0).toBeTruthy();
    });

    it('performs deterministic tie-breaking preserving lower initialRank', async () => {
      const reranker = new LocalCrossEncoderReranker();
      const identicalCandidates: RerankCandidate[] = [
        { id: 'chunk_z', content: 'Identical documentation snippet for tie break testing.', initialRank: 5 },
        { id: 'chunk_a', content: 'Identical documentation snippet for tie break testing.', initialRank: 2 },
        { id: 'chunk_m', content: 'Identical documentation snippet for tie break testing.', initialRank: 4 },
      ];

      const results = await reranker.rerank('documentation snippet', identicalCandidates);

      expect(results.length).toBe(3);
      // All scores are identical, so tie-breaker must sort by initialRank ascending (2 -> 4 -> 5)
      expect(results[0].id).toBe('chunk_a');
      expect(results[0].initialRank).toBe(2);
      expect(results[1].id).toBe('chunk_m');
      expect(results[1].initialRank).toBe(4);
      expect(results[2].id).toBe('chunk_z');
      expect(results[2].initialRank).toBe(5);
    });

    it('handles unaccented / diacritic-normalized Vietnamese search and minRelevanceScore', async () => {
      const reranker = new LocalCrossEncoderReranker();
      const unaccentedQuery = 'mau nuoc holbein nghe thuat';

      const candidates: RerankCandidate[] = [
        {
          id: 'holbein_art',
          title: 'Màu Nước Holbein Hạng Nghệ Thuật',
          content: 'Bộ màu nước Holbein Artists cao cấp cho họa sĩ chuyên nghiệp.',
        },
        {
          id: 'unrelated',
          title: 'Giấy phác thảo chì',
          content: 'Giấy vẽ ký họa than chì hạt vân thô 160gsm.',
        },
      ];

      const results = await reranker.rerank(unaccentedQuery, candidates, { minRelevanceScore: 0.25 });

      expect(results.length).toBe(1);
      expect(results[0].id).toBe('holbein_art');
      expect(results[0].score >= 0.40).toBeTruthy();
    });
  });

  // ==========================================================================
  // 2. RemoteRerankApi Unit Tests
  // ==========================================================================
  describe('2. RemoteRerankApi', () => {
    it('formats request payload, parses remote scores, and respects topK', async () => {
      let passedPayload: any = null;
      let authHeader: string | null = null;

      const mockFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        authHeader = (init?.headers as Record<string, string>)?.['Authorization'] ?? null;
        passedPayload = JSON.parse(init?.body as string);
        return new Response(
          JSON.stringify({
            results: [
              { index: 1, relevance_score: 0.982 },
              { index: 0, relevance_score: 0.315 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const remoteApi = new RemoteRerankApi({
        provider: 'cohere',
        apiKey: 'co-test-token-xyz',
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      const candidates: RerankCandidate[] = [
        { id: 'cand_a', content: 'First doc' },
        { id: 'cand_b', content: 'Second doc' },
      ];

      const results = await remoteApi.rerank('query string', candidates, { topK: 1 });

      expect(results.length).toBe(1);
      expect(results[0].id).toBe('cand_b');
      expect(results[0].score).toBe(0.982);
      expect(results[0].rank).toBe(1);
      expect(authHeader).toBe('Bearer co-test-token-xyz');
      expect(passedPayload.query).toBe('query string');
      expect(passedPayload.top_n).toBe(1);
    });

    it('falls back automatically to LocalCrossEncoderReranker when remote API returns HTTP 500 or throws', async () => {
      let callCount = 0;
      const failingFetch = async (): Promise<Response> => {
        callCount++;
        return new Response('Remote Server Outage', { status: 500 });
      };

      const remoteApi = new RemoteRerankApi({
        provider: 'cohere',
        apiKey: 'fail-token',
        maxRetries: 1,
        fallbackToLocal: true,
        fetchFn: failingFetch as unknown as typeof fetch,
      });

      const candidates: RerankCandidate[] = [
        { id: 'noise', content: 'Random unhelpful text', title: 'Noise' },
        { id: 'target', content: 'Crucial steps to resolve network connection timeout issue', title: 'Network Troubleshoot' },
      ];

      const results = await remoteApi.rerank('resolve network connection timeout', candidates);

      expect(results.length).toBe(2);
      expect(results[0].id).toBe('target');
      expect(results[0].provider).toBe('local');
      expect(results[0].explanation?.includes('Fallback from cohere')).toBeTruthy();
      expect(callCount >= 2).toBeTruthy(); // 1 initial + 1 retry
    });
  });

  // ==========================================================================
  // 3. TwoStageRetrievalPipeline Unit Tests
  // ==========================================================================
  describe('3. TwoStageRetrievalPipeline', () => {
    it('executes Stage 1 Recall (top 20) -> Stage 2 Rerank -> Stage 3 Prune (top 5 distractors eliminated)', async () => {
      // Mock retriever returning 20 candidates (broad recall)
      const mockRetriever = async (_query: string, topK: number): Promise<RerankCandidate[]> => {
        const pool: RerankCandidate[] = [];
        for (let i = 1; i <= topK; i++) {
          if (i === 18) {
            // Ground truth buried deep at index 18
            pool.push({
              id: `chunk_${i}_golden`,
              title: 'Quy định hoàn tiền và bồi thường hàng vỡ',
              content: 'Khi hàng bị vỡ trong vận chuyển, nhân viên lập tức xử lý hoàn tiền cho khách trong 24 giờ.',
              initialRank: i,
              initialScore: 0.62,
            });
          } else {
            pool.push({
              id: `chunk_${i}_distractor`,
              title: `Tài liệu thông tin chung ${i}`,
              content: `Nội dung tổng quát về bảo hộ lao động và quy chế hành chính ${i}.`,
              initialRank: i,
              initialScore: 0.70 + (i * 0.005),
            });
          }
        }
        return pool;
      };

      const pipeline = createTwoStageRetrievalPipeline({
        stage1RecallTopK: 20,
        stage2FinalTopK: 5,
        minRelevanceScore: 0.0,
        reranker: new LocalCrossEncoderReranker(),
        retriever: mockRetriever,
      });

      const result = await pipeline.execute('khi hàng bị vỡ hoàn tiền cho khách');

      expect(result.stage1Count).toBe(20);
      expect(result.stage2Count).toBe(5);
      expect(result.finalCount).toBe(5);
      expect(result.distractorsPruned).toBe(15);
      // The buried chunk at position 18 must be promoted to rank 1
      expect(result.finalCandidates[0].id).toBe('chunk_18_golden');
      expect(result.finalCandidates[0].rank).toBe(1);
      expect(result.finalCandidates[0].initialRank).toBe(18);
      expect(result.finalCandidates[0].score >= 0.50).toBeTruthy();
      expect(result.totalDurationMs >= 0).toBeTruthy();
      expect(result.stage1DurationMs >= 0).toBeTruthy();
      expect(result.stage2DurationMs >= 0).toBeTruthy();
    });

    it('enforces minRelevanceScore threshold filtering to eliminate unrelated noise', async () => {
      const mockRetriever = async (_query: string, topK: number): Promise<RerankCandidate[]> => {
        const pool: RerankCandidate[] = [];
        for (let i = 1; i <= topK; i++) {
          if (i === 1) {
            pool.push({
              id: 'golden_refund',
              title: 'Chính sách hoàn tiền khi hàng vỡ',
              content: 'Hoàn tiền 100% trong 24 giờ nếu hàng vỡ khi vận chuyển.',
              initialRank: 1,
            });
          } else {
            pool.push({
              id: `unrelated_${i}`,
              title: `Tài liệu kế toán ${i}`,
              content: `Báo cáo quyết toán thuế và chứng từ tài chính số ${i}.`,
              initialRank: i,
            });
          }
        }
        return pool;
      };

      const pipelineWithThreshold = createTwoStageRetrievalPipeline({
        stage1RecallTopK: 20,
        stage2FinalTopK: 5,
        minRelevanceScore: 0.35, // Strict threshold
        reranker: new LocalCrossEncoderReranker(),
        retriever: mockRetriever,
      });

      const result = await pipelineWithThreshold.execute('hoàn tiền khi hàng vỡ');
      // Only the 1 golden candidate scores >= 0.35, all 19 unrelated docs are pruned
      expect(result.stage1Count).toBe(20);
      expect(result.finalCount).toBe(1);
      expect(result.finalCandidates[0].id).toBe('golden_refund');
      expect(result.finalCandidates[0].score >= 0.50).toBeTruthy();
    });
  });

  // ==========================================================================
  // 4. simulateLevel09FindTheRightChunk() 3-Star SLA Verification
  // ==========================================================================
  describe('4. GonnaCrash Level 09 3-Star SLA Simulation Verification', () => {
    it('fails 3-Star SLA when reranker is absent (accuracy ~72.5% < 85%)', () => {
      const naive = simulateLevel09FindTheRightChunk({ hasReranker: false, hasStreaming: true });
      expect(naive.passedCorrectSla).toBe(false);
      expect(naive.correctPpm < 850_000).toBeTruthy();
      expect(naive.isThreeStarRecord).toBe(false);
    });

    it('fails 3-Star SLA when streaming is absent (TTFT ~4.2s > 3.0s)', () => {
      const noStream = simulateLevel09FindTheRightChunk({ hasReranker: true, hasStreaming: false });
      expect(noStream.passedTtftSla).toBe(false);
      expect(noStream.averageTtftMs > 3000).toBeTruthy();
      expect(noStream.isThreeStarRecord).toBe(false);
    });

    it('satisfies 100% GonnaCrash Level 09 3-Star SLA with Two-Stage Reranker + Streaming', () => {
      const winning = simulateLevel09FindTheRightChunk({ hasReranker: true, hasStreaming: true });

      // 1. Answered >= 99%
      expect(winning.passedAnsweredSla).toBe(true);
      expect(winning.answeredPpm >= 990_000).toBeTruthy();
      expect(winning.answeredPpm).toBe(1_000_000);

      // 2. First Word <= 3.0s
      expect(winning.passedTtftSla).toBe(true);
      expect(winning.averageTtftMs <= 3000).toBeTruthy();
      expect(winning.averageTtftMs).toBe(880);

      // 3. Accuracy / Correct >= 85% (jumps from 72.5% to >= 87% / 91.67%)
      expect(winning.passedCorrectSla).toBe(true);
      expect(winning.correctPpm >= 850_000).toBeTruthy();
      expect(winning.correctPpm).toBe(916667);
      expect(winning.accuracyImprovement >= 15).toBeTruthy();

      // 4. Cost <= 1.20¢/task (1,200,000 UC), Best Cost = 1.0414¢/task (1,041,357 UC)
      expect(winning.passedCostSla).toBe(true);
      expect(winning.costPerTaskUc <= 1_200_000).toBeTruthy();
      expect(winning.costPerTaskUc).toBe(1041357);
      expect(winning.costPerTaskCents).toBe(1.0414);

      // 5. Overall 3-Star Record
      expect(winning.isThreeStarRecord).toBe(true);
      expect(winning.verdict.includes('PASSED')).toBeTruthy();
    });
  });

  // ==========================================================================
  // 5. Commerce Catalog Domain Adapters
  // ==========================================================================
  describe('5. Commerce Catalog Domain Adapters', () => {
    it('seamlessly adapts StoreProduct and DocumentChunk to RerankCandidate', () => {
      const product = {
        id: 'cat_prod_001',
        name: 'Giấy Màu Nước Baohong 300gsm Vân Cold Press',
        brand: 'Baohong',
        category: 'Giấy Vẽ Mỹ Thuật',
        tags: ['cotton 100%', '300gsm', 'vân cold press'],
        description: 'Giấy vẽ màu nước 100% cotton cao cấp, thấm hút đều và không bị bở.',
        price: 135000,
        matchScore: 0.84,
      };

      const candidate = adaptCatalogProductToCandidate(product, 2);
      expect(candidate.id).toBe('cat_prod_001');
      expect(candidate.title).toBe('Giấy Màu Nước Baohong 300gsm Vân Cold Press');
      expect(candidate.content.includes('Baohong')).toBeTruthy();
      expect(candidate.content.includes('135.000đ')).toBeTruthy();
      expect(candidate.initialScore).toBe(0.84);
      expect(candidate.initialRank).toBe(2);

      const chunk = {
        id: 'chunk_leave_01',
        documentId: 'sop_leaves',
        chunkIndex: 0,
        title: 'Quy định nghỉ phép năm',
        content: 'Mỗi năm nhân viên chính thức có 12 ngày phép có hưởng lương.',
        similarity: 0.91,
      };

      const chunkCandidate = adaptDocumentChunkToCandidate(chunk, 1);
      expect(chunkCandidate.id).toBe('chunk_leave_01');
      expect(chunkCandidate.title).toBe('Quy định nghỉ phép năm');
      expect(chunkCandidate.initialScore).toBe(0.91);
      expect(chunkCandidate.initialRank).toBe(1);
      expect(chunkCandidate.metadata?.documentId).toBe('sop_leaves');
    });
  });

  // ==========================================================================
  // Level 10 Asynchronous Ingestion Pacing & Rate Regulation Suite
  // ==========================================================================
  describe('Level 10 Asynchronous Ingestion Pacing & Rate Regulation Suite', () => {

    // ------------------------------------------------------------------------
    // 1. AsyncIngestionQueue Unit Tests
    // ------------------------------------------------------------------------
    describe('1. AsyncIngestionQueue', () => {
      it('enqueues jobs with priority ordering and FIFO resolution for equal priorities', () => {
        const queue = new AsyncIngestionQueue<string>({ maxCapacity: 100 });

        // Enqueue in mixed priority order
        const r1 = queue.enqueue({ documentId: 'doc_low', content: 'Low priority doc', priority: 'low' });
        const r2 = queue.enqueue({ documentId: 'doc_crit', content: 'Critical security doc', priority: 'critical' });
        const r3 = queue.enqueue({ documentId: 'doc_norm_1', content: 'Normal doc 1', priority: 'normal' });
        const r4 = queue.enqueue({ documentId: 'doc_high', content: 'High priority doc', priority: 'high' });
        const r5 = queue.enqueue({ documentId: 'doc_norm_2', content: 'Normal doc 2', priority: 'normal' });

        expect(r1.accepted).toBe(true);
        expect(r2.accepted).toBe(true);
        expect(queue.size()).toBe(5);

        // Dequeue should follow priority descending: critical (3) -> high (2) -> normal (1) [FIFO] -> low (0)
        const j1 = queue.dequeue();
        expect(j1?.documentId).toBe('doc_crit');
        expect(j1?.status).toBe('processing');
        expect(typeof j1?.startedAt === 'number').toBeTruthy();

        const j2 = queue.dequeue();
        expect(j2?.documentId).toBe('doc_high');

        const j3 = queue.dequeue();
        expect(j3?.documentId).toBe('doc_norm_1');

        const j4 = queue.dequeue();
        expect(j4?.documentId).toBe('doc_norm_2');

        const j5 = queue.dequeue();
        expect(j5?.documentId).toBe('doc_low');

        expect(queue.dequeue()).toBe(null);
        expect(queue.isEmpty()).toBe(true);
      });

      it('prevents duplicate pending or processing jobs when dedupKey matches', () => {
        const queue = new AsyncIngestionQueue();

        const first = queue.enqueue({ documentId: 'sop_wms_v1', content: 'Initial version' });
        expect(first.accepted).toBe(true);
        expect(first.isDuplicate).toBe(false);
        expect(queue.size()).toBe(1);

        // Duplicate enqueue with same documentId while first is still queued
        const duplicate = queue.enqueue({ documentId: 'sop_wms_v1', content: 'Updated content' });
        expect(duplicate.accepted).toBe(true);
        expect(duplicate.isDuplicate).toBe(true);
        expect(duplicate.jobId).toBe(first.jobId);
        expect(queue.size()).toBe(1); // Size unchanged!

        // Dequeue first job into processing state
        const job = queue.dequeue();
        expect(job?.status).toBe('processing');

        // Attempting duplicate while processing should also deduplicate
        const dupWhileProcessing = queue.enqueue({ documentId: 'sop_wms_v1', content: 'Third try' });
        expect(dupWhileProcessing.isDuplicate).toBe(true);

        // Complete job, which frees up dedupKey
        queue.markCompleted(first.jobId);
        expect(job?.status).toBe('completed');

        // Now a new job with the same key is accepted as net-new
        const fresh = queue.enqueue({ documentId: 'sop_wms_v1', content: 'Fresh version' });
        expect(fresh.accepted).toBe(true);
        expect(fresh.isDuplicate).toBe(false);
        expect(fresh.jobId).not.toBe(first.jobId);
      });

      it('calculates oldestJobAgeMs and tracks metrics accurately', async () => {
        const queue = new AsyncIngestionQueue();
        expect(queue.getOldestJobAgeMs()).toBe(0);

        queue.enqueue({ documentId: 'doc_old', content: 'Old doc' });
        await new Promise((r) => setTimeout(r, 15));

        const ageMs = queue.getOldestJobAgeMs();
        expect(ageMs >= 10, `Expected oldestJobAgeMs >= 10ms, got ${ageMs}ms`).toBeTruthy();

        const stats = queue.getStats();
        expect(stats.queueDepth).toBe(1);
        expect(stats.enqueued).toBe(1);
        expect(stats.processed).toBe(0);
        expect(stats.failed).toBe(0);

        const job = queue.dequeue();
        if (job) {
          queue.markCompleted(job.id);
        }

        const afterStats = queue.getStats();
        expect(afterStats.queueDepth).toBe(0);
        expect(afterStats.processed).toBe(1);
        expect(afterStats.oldestJobAgeMs).toBe(0);
      });

      it('handles requeue with retry count and marks failed after maxRetries', () => {
        const queue = new AsyncIngestionQueue({ defaultMaxRetries: 2 });
        queue.enqueue({ documentId: 'doc_flaky', content: 'Flaky doc', maxRetries: 2 });

        const job = queue.dequeue()!;
        expect(job.retries).toBe(0);

        // Retry 1
        queue.requeue(job);
        expect(job.retries).toBe(1);
        expect(job.status).toBe('retrying');
        expect(queue.size()).toBe(1);

        // Retry 2
        const jobTry2 = queue.dequeue()!;
        queue.requeue(jobTry2);
        expect(jobTry2.retries).toBe(2);
        expect(queue.size()).toBe(1);

        // Retry 3 (exceeds maxRetries = 2)
        const jobTry3 = queue.dequeue()!;
        queue.requeue(jobTry3);
        expect(jobTry3.retries).toBe(3);
        expect(jobTry3.status).toBe('failed');
        expect(queue.size()).toBe(0); // Not re-inserted into queue

        const stats = queue.getStats();
        expect(stats.failed).toBe(1);
      });

      it('enforces backpressure when maxCapacity is reached', () => {
        const queue = new AsyncIngestionQueue({ maxCapacity: 2 });
        const r1 = queue.enqueue({ documentId: 'd1', content: '1' });
        const r2 = queue.enqueue({ documentId: 'd2', content: '2' });
        const r3 = queue.enqueue({ documentId: 'd3', content: '3' });

        expect(r1.accepted).toBe(true);
        expect(r2.accepted).toBe(true);
        expect(r3.accepted).toBe(false);
        expect(r3.reason?.includes('capacity exceeded')).toBeTruthy();
      });

      it('fires onDrain listener when queue becomes empty and supports unregistering', () => {
        const queue = new AsyncIngestionQueue();
        let drainCount = 0;

        const unsubscribe = queue.onDrain(() => {
          drainCount++;
        });

        queue.enqueue({ documentId: 'd1', content: 'c1' });
        const job = queue.dequeue()!;
        queue.markCompleted(job.id);

        expect(drainCount).toBe(1);

        // Unsubscribe and verify no more events
        unsubscribe();
        queue.enqueue({ documentId: 'd2', content: 'c2' });
        const job2 = queue.dequeue()!;
        queue.markCompleted(job2.id);

        expect(drainCount).toBe(1);
      });
    });

    // ------------------------------------------------------------------------
    // 2. IngestionPacer Unit Tests
    // ------------------------------------------------------------------------
    describe('2. IngestionPacer', () => {
      it('enforces token bucket rate limiting and allows acquiring tokens', async () => {
        const pacer = new IngestionPacer({
          maxRequestsPerSecond: 20,
          maxConcurrentRequests: 2,
        });

        const initialStats = pacer.getStats();
        expect(initialStats.tokensAvailable <= 20).toBeTruthy();
        expect(initialStats.activeConcurrent).toBe(0);

        // Acquire slot 1
        await pacer.acquire();
        expect(pacer.getStats().activeConcurrent).toBe(1);

        // Acquire slot 2
        await pacer.acquire();
        expect(pacer.getStats().activeConcurrent).toBe(2);

        // Release slots
        pacer.release();
        expect(pacer.getStats().activeConcurrent).toBe(1);
        pacer.release();
        expect(pacer.getStats().activeConcurrent).toBe(0);
      });

      it('triggers adaptive backoff on HTTP 429 and resets state on success', () => {
        const pacer = new IngestionPacer({
          maxRequestsPerSecond: 50,
          backoffInitialMs: 100,
          backoffMaxMs: 2000,
        });

        expect(pacer.getStats().isInBackoff).toBe(false);

        // Handle 429
        const backoffMs = pacer.handleRateLimit(429);
        expect(backoffMs >= 100).toBeTruthy();
        const statsAfter429 = pacer.getStats();
        expect(statsAfter429.consecutive429s).toBe(1);
        expect(statsAfter429.totalBackoffs).toBe(1);
        expect(statsAfter429.isInBackoff).toBe(true);
        expect(statsAfter429.tokensAvailable).toBe(0); // Token bucket drained!

        // Second consecutive 429 increases backoff
        pacer.handleRateLimit(429);
        expect(pacer.getStats().consecutive429s).toBe(2);
        expect(pacer.getStats().totalBackoffs).toBe(2);

        // Successful request resets consecutive backoffs
        pacer.handleSuccess();
        expect(pacer.getStats().consecutive429s).toBe(0);
      });

      it('validates decorrelated jitter and full jitter mathematical bounds', () => {
        // Decorrelated jitter: sleep between initialDelay and min(maxDelay, prev * 3)
        const prev = 300;
        const init = 100;
        const max = 5000;

        for (let i = 0; i < 20; i++) {
          const sleep = computeIngestionDecorrelatedJitterMs(prev, init, max);
          expect(sleep >= init, `Sleep ${sleep} must be >= init ${init}`).toBeTruthy();
          expect(sleep <= max, `Sleep ${sleep} must be <= max ${max}`).toBeTruthy();
          expect(sleep <= prev * 3, `Sleep ${sleep} must be <= prev * 3 (${prev * 3})`).toBeTruthy();
        }

        // Full jitter: sleep between 0 and min(max, base * 2^attempt)
        for (let attempt = 0; attempt < 5; attempt++) {
          const sleep = computeIngestionFullJitterMs(attempt, 50, 1000);
          expect(sleep >= 0).toBeTruthy();
          expect(sleep <= Math.min(1000, 50 * Math.pow(2, attempt))).toBeTruthy();
        }
      });

      it('executes async operation with proactive pacing, auto-retrying on 429', async () => {
        const pacer = new IngestionPacer({
          maxRequestsPerSecond: 100,
          backoffInitialMs: 10,
          backoffMaxMs: 50,
        });

        let callCount = 0;
        const result = await pacer.executeWithPacing(async () => {
          callCount++;
          if (callCount === 1) {
            const err: any = new Error('Rate limit exceeded');
            err.status = 429;
            throw err;
          }
          return 'ok_embeddings';
        });

        expect(result).toBe('ok_embeddings');
        expect(callCount).toBe(2);
        expect(pacer.getStats().totalBackoffs).toBe(1);
        expect(pacer.getStats().consecutive429s).toBe(0); // Reset on success
      });

      it('executeWithPacing throws when retries exceed maxRetries', async () => {
        const pacer = new IngestionPacer({
          maxRequestsPerSecond: 100,
          backoffInitialMs: 5,
          backoffMaxMs: 20,
        });

        let attempts = 0;
        await expect(async () => {
            await pacer.executeWithPacing(
              async () => {
                attempts++;
                const err: any = new Error('Permanent rate limit failure');
                err.status = 429;
                throw err;
              },
              0,
              2 // maxRetries = 2
            );
          }).rejects.toThrow(/Permanent rate limit failure/);

        expect(attempts >= 3).toBeTruthy(); // initial try + 2 retries
      });
    });

    // ------------------------------------------------------------------------
    // 3. MicroBatchChunker Unit Tests
    // ------------------------------------------------------------------------
    describe('3. MicroBatchChunker', () => {
      it('bundles raw chunks into micro-batches respecting maxBatchSize', () => {
        const chunker = new MicroBatchChunker({ maxBatchSize: 4, maxBatchTokens: 10000 });
        const rawChunks = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'];

        const batches = chunker.batchChunks(rawChunks);
        expect(batches.length).toBe(3);
        expect(batches[0]).toEqual(['c1', 'c2', 'c3', 'c4']);
        expect(batches[1]).toEqual(['c5', 'c6', 'c7', 'c8']);
        expect(batches[2]).toEqual(['c9']);
      });

      it('splits micro-batches when estimated token boundary is exceeded', () => {
        const chunker = new MicroBatchChunker({ maxBatchSize: 10, maxBatchTokens: 500 });
        // estimateTokenCount is ~ chars / 3.5. A 1200-char string is ~343 tokens.
        const longChunk1 = 'A'.repeat(1200); // ~343 tokens
        const longChunk2 = 'B'.repeat(1200); // ~343 tokens
        const longChunk3 = 'C'.repeat(1200); // ~343 tokens

        const batches = chunker.batchChunks([longChunk1, longChunk2, longChunk3]);
        // Even though maxBatchSize is 10, combining any two chunks exceeds 500 tokens!
        expect(batches.length).toBe(3);
        expect(batches[0]).toEqual([longChunk1]);
        expect(batches[1]).toEqual([longChunk2]);
        expect(batches[2]).toEqual([longChunk3]);
      });

      it('bundles DocumentChunk objects preserving chunk metadata and token counts', () => {
        const chunker = new MicroBatchChunker({ maxBatchSize: 2 });
        const docChunks = [
          { id: 'c1', documentId: 'doc_1', chunkIndex: 0, content: 'Para 1', tokenCount: 10 },
          { id: 'c2', documentId: 'doc_1', chunkIndex: 1, content: 'Para 2', tokenCount: 12 },
          { id: 'c3', documentId: 'doc_1', chunkIndex: 2, content: 'Para 3', tokenCount: 15 },
        ];

        const batches = chunker.batchDocumentChunks(docChunks);
        expect(batches.length).toBe(2);
        expect(batches[0].length).toBe(2);
        expect(batches[1].length).toBe(1);
        expect(batches[0][0].id).toBe('c1');
        expect(batches[1][0].id).toBe('c3');
      });

      it('handles empty chunks array gracefully', () => {
        const chunker = new MicroBatchChunker();
        expect(chunker.batchChunks([])).toEqual([]);
        expect(chunker.batchDocumentChunks([])).toEqual([]);
      });
    });

    // ------------------------------------------------------------------------
    // 4. BatchVectorUpserter (buildPgvectorBatchInsertSql)
    // ------------------------------------------------------------------------
    describe('4. BatchVectorUpserter (buildPgvectorBatchInsertSql)', () => {
      it('generates multi-row parameterized SQL with standard vector cast', () => {
        const items: BatchUpsertItem[] = [
          { id: 'chunk_1', documentId: 'doc_1', content: 'Text 1', embedding: [0.1, 0.2, 0.3] },
          { id: 'chunk_2', documentId: 'doc_1', content: 'Text 2', embedding: [0.4, 0.5, 0.6] },
        ];

        const { query, params } = buildPgvectorBatchInsertSql(items, { tableName: 'DocumentChunk' });

        expect(query.includes('INSERT INTO "DocumentChunk"')).toBeTruthy();
        expect(query.includes('($1, $2, $3, $4::vector, NOW())')).toBeTruthy();
        expect(query.includes('($5, $6, $7, $8::vector, NOW())')).toBeTruthy();
        expect(query.includes('ON CONFLICT ("id") DO UPDATE SET')).toBeTruthy();

        expect(params.length).toBe(8);
        expect(params[0]).toBe('chunk_1');
        expect(params[1]).toBe('doc_1');
        expect(params[2]).toBe('Text 1');
        expect(params[3]).toBe('[0.1,0.2,0.3]');
        expect(params[4]).toBe('chunk_2');
      });

      it('supports halfvec cast and custom database schema', () => {
        const items: BatchUpsertItem[] = [
          { id: 'chunk_h1', documentId: 'doc_h', content: 'Halfvec text', embedding: [0.9, 0.8] },
        ];

        const { query } = buildPgvectorBatchInsertSql(items, {
          tableName: 'KnowledgeChunk',
          schema: 'acme',
          useHalfvec: true,
        });

        expect(query.includes('"acme"."KnowledgeChunk"')).toBeTruthy();
        expect(query.includes('$4::halfvec')).toBeTruthy();
      });

      it('returns empty query and empty params when input items is empty', () => {
        const result = buildPgvectorBatchInsertSql([]);
        expect(result.query).toBe('');
        expect(result.params).toEqual([]);
      });
    });

    // ------------------------------------------------------------------------
    // 5. IngestionWorker Unit Tests
    // ------------------------------------------------------------------------
    describe('5. IngestionWorker', () => {
      it('processes queued jobs, micro-batches chunks, calls embed and upsert callbacks', async () => {
        const queue = new AsyncIngestionQueue<string>();
        const embeddedBatches: string[][] = [];
        const upsertedItems: BatchUpsertItem[] = [];

        const worker = new IngestionWorker({
          queue,
          concurrency: 1, // Single Tier-S Worker
          pollIntervalMs: 5,
          chunkingOptions: { maxTokens: 100, overlapTokens: 10 },
          embedBatch: async (chunks: string[]) => {
            embeddedBatches.push(chunks);
            return chunks.map(() => [0.123, 0.456, 0.789]);
          },
          upsertBatch: async (items: BatchUpsertItem[]) => {
            upsertedItems.push(...items);
          },
        });

        // Enqueue 2 documents
        queue.enqueue({
          documentId: 'doc_sop_hr',
          title: 'Quy trình nhân sự',
          content: 'Chính sách nghỉ lễ và công tác phí cho nhân viên chính thức.',
        });

        queue.enqueue({
          documentId: 'doc_sop_wms',
          title: 'Quy trình kho bãi',
          content: 'Kiểm kê định kỳ vào ngày 25 hàng tháng. Báo cáo hàng hỏng ngay trong ngày.',
        });

        // Start worker and drain
        worker.start();
        const drained = await worker.drain(2000);
        expect(drained).toBe(true);
        await worker.stop();

        // Verify processing
        const stats = worker.getStats();
        expect(stats.totalJobsProcessed).toBe(2);
        expect(stats.totalJobsFailed).toBe(0);
        expect(stats.totalChunksEmbedded >= 2).toBeTruthy();
        expect(stats.isDrained).toBe(true);

        expect(embeddedBatches.length >= 1).toBeTruthy();
        expect(upsertedItems.length >= 2).toBeTruthy();
        expect(upsertedItems[0].documentId).toBe('doc_sop_hr');
        expect(upsertedItems[0].embedding).toEqual([0.123, 0.456, 0.789]);
      });

      it('requeues on transient error and marks failed after maxRetries', async () => {
        const queue = new AsyncIngestionQueue({ defaultMaxRetries: 1 });
        const pacer = new IngestionPacer({ backoffInitialMs: 10, backoffMaxMs: 25 });
        let embedAttempts = 0;
        let jobErrors = 0;

        const worker = new IngestionWorker({
          queue,
          pacer,
          concurrency: 1,
          pollIntervalMs: 5,
          embedBatch: async () => {
            embedAttempts++;
            throw new Error('Upstream embedding service 503 unavailable');
          },
          upsertBatch: async () => {},
          onJobError: () => {
            jobErrors++;
          },
        });

        queue.enqueue({
          documentId: 'doc_failing',
          content: 'Content doomed to fail',
          maxRetries: 1,
        });

        worker.start();
        await worker.drain(2000);
        await worker.stop();

        const stats = worker.getStats();
        expect(stats.totalJobsProcessed).toBe(0);
        expect(stats.totalJobsFailed).toBe(1);
        expect(jobErrors).toBe(1);
        expect(embedAttempts >= 2).toBeTruthy(); // Initial attempt + 1 retry
      });
    });

    // ------------------------------------------------------------------------
    // 6. GonnaCrash Level 10 3-Star SLA Simulation Verification
    // ------------------------------------------------------------------------
    describe('6. GonnaCrash Level 10 3-Star SLA Simulation Verification', () => {
      it('fails 3-Star SLA when ingestion is synchronous in App Server (no queue)', () => {
        const naive = simulateLevel10FreshDocsHourly({ hasQueue: false });

        // 1. Ingestion collapse: >600 requests dropped with HTTP 429
        expect(naive.passedFreshDocsSla).toBe(false);
        expect(naive.http429DropCount).toBe(600); // 10 req/s overflow * 60s
        expect(naive.freshDocsAnsweredPpm).toBe(833333); // Only 83.3% < 99.9%
        expect(naive.passedJobsCompletedSla).toBe(false);

        // 2. Realtime Q&A starved due to thread pool exhaustion
        expect(naive.passedQaAnsweredSla).toBe(false);
        expect(naive.qaAnsweredPpm).toBe(780000); // 78% < 99%
        expect(naive.passedQaFirstWordSla).toBe(false);
        expect(naive.qaFirstWordSec).toBe(4.8);   // 4.8s > 3.0s SLA
        expect(naive.passedQaCorrectSla).toBe(false);
        expect(naive.qaCorrectPpm).toBe(506667); // 50.67% < 72%

        // 3. Overall failure
        expect(naive.isThreeStarRecord).toBe(false);
        expect(naive.verdict.includes('FAILED')).toBeTruthy();
      });

      it('fails 3-Star SLA when queue exists but pacer is disabled (burst 429 drops)', () => {
        const unpaced = simulateLevel10FreshDocsHourly({ hasQueue: true, hasPacer: false, hasMicroBatching: false });

        expect(unpaced.passedFreshDocsSla).toBe(false);
        expect(unpaced.http429DropCount > 0).toBeTruthy();
        expect(unpaced.isThreeStarRecord).toBe(false);
        expect(unpaced.verdict.includes('FAILED')).toBeTruthy();
      });

      it('satisfies 100% GonnaCrash Level 10 3-Star SLA with Asynchronous Paced Pipeline', () => {
        const winning = simulateLevel10FreshDocsHourly({
          hasQueue: true,
          hasPacer: true,
          hasMicroBatching: true,
          hasStreaming: true,
          workerCount: 1, // 1 Tier-S Worker
        });

        // 1. Ingestion SLA: fresh docs answered >= 99.9%, jobs completed >= 99.9%
        expect(winning.passedFreshDocsSla).toBe(true);
        expect(winning.freshDocsAnsweredPpm).toBe(1_000_000); // 100% fresh docs answered
        expect(winning.passedJobsCompletedSla).toBe(true);
        expect(winning.jobsCompletedPpm).toBe(1_000_000);    // 100% jobs completed
        expect(winning.http429DropCount).toBe(0);            // 0% rate limit drops!

        // 2. Oldest job waiting SLA: <= 600s (10 minutes)
        expect(winning.passedOldestJobSla).toBe(true);
        expect(winning.oldestJobWaitingSec <= 600).toBeTruthy();
        expect(winning.oldestJobWaitingSec).toBe(490);       // ~490s well within 10 min window

        // 3. Realtime Q&A stream SLA: answered >= 99%, TTFT <= 3.0s, correct >= 72%
        expect(winning.passedQaAnsweredSla).toBe(true);
        expect(winning.qaAnsweredPpm).toBe(1_000_000);       // 100% Q&A answered
        expect(winning.passedQaFirstWordSla).toBe(true);
        expect(winning.qaFirstWordSec).toBe(0.88);           // 880ms TTFT <= 3.0s
        expect(winning.passedQaCorrectSla).toBe(true);
        expect(winning.qaCorrectPpm).toBe(760000);           // 76% correct >= 72%

        // 4. Budget & Best Cost SLA: <= 1.10¢/task, proving 0.9514¢/task record
        expect(winning.passedCostSla).toBe(true);
        expect(winning.costPerTaskUc <= 1_100_000).toBeTruthy();
        expect(winning.costPerTaskUc).toBe(951361);          // Exactly 951,361 UC
        expect(winning.costPerTaskCents).toBe(0.9514);       // 0.9514¢/task
        expect(winning.isThreeStarRecord).toBe(true);
        expect(winning.verdict.includes('PASSED')).toBeTruthy();
      });

      it('detects cost regression if workerCount is scaled to 2, failing exact 3-Star Best Cost record', () => {
        const scaled = simulateLevel10FreshDocsHourly({
          hasQueue: true,
          hasPacer: true,
          hasMicroBatching: true,
          hasStreaming: true,
          workerCount: 2, // 2 Tier-S Workers incurs +193 UC
        });

        expect(scaled.costPerTaskUc).toBe(951554); // 951,361 + 193 = 951,554 UC
        expect(scaled.isThreeStarRecord).toBe(false); // Fails the strict best-cost record
      });
    });

    // ------------------------------------------------------------------------
    // 7. Commerce Ingestion Pipeline Integration Adapters
    // ------------------------------------------------------------------------
    describe('7. Commerce Ingestion Pipeline Integration Adapters', () => {
      it('adapts KnowledgeDocumentLike into IngestionJob with priority and metadata', () => {
        const sampleDoc = {
          id: 'doc_art_guide',
          title: 'Hướng dẫn bảo quản cọ màu nước lông chồn',
          content: 'Rửa sạch cọ bằng nước ấm và xà phòng chuyên dụng sau mỗi lần vẽ.',
          path: '/sop/art/brushes.md',
          tenantId: 'acme_vn',
          metadata: { author: 'Kido', version: '2.0' },
        };

        const job = adaptKnowledgeDocumentToIngestionJob(sampleDoc, 'high');
        expect(job.documentId).toBe('doc_art_guide');
        expect(job.title).toBe('Hướng dẫn bảo quản cọ màu nước lông chồn');
        expect(job.priority).toBe(2); // high = 2
        expect(job.status).toBe('queued');
        expect(job.metadata?.tenantId).toBe('acme_vn');
        expect(job.metadata?.author).toBe('Kido');
        expect(job.dedupKey).toBe('doc_art_guide');
      });

      it('creates and runs an end-to-end commerce async ingestion pipeline with mock DB executeRaw', async () => {
        const executedQueries: Array<{ query: string; params: unknown[] }> = [];

        const pipeline = createCommerceAsyncIngestionPipeline({
          maxRps: 50,
          batchSize: 16,
          concurrency: 1,
          embedContentBatch: async (chunks: string[]) => {
            return chunks.map(() => [0.01, 0.02, 0.03]);
          },
          prismaExecuteRaw: async (query: string, ...params: unknown[]) => {
            executedQueries.push({ query, params });
          },
        });

        // 1. Enqueue document (HTTP 202 response simulation)
        const response = pipeline.enqueueDocument(
          {
            id: 'sop_cash_handling',
            title: 'Quy định bàn giao quỹ tiền mặt cuối ngày',
            content: 'Cuối ca, thu ngân đối chiếu tiền trong két với báo cáo ca trên POS và ký biên bản bàn giao.',
          },
          'critical'
        );

        expect(response.accepted).toBe(true);
        expect(response.status).toBe('queued');
        expect(response.estimatedWaitMs >= 0).toBeTruthy();

        // 2. Start worker and drain
        pipeline.start();
        const drained = await pipeline.drain(2000);
        expect(drained).toBe(true);
        await pipeline.stop();

        // 3. Verify PostgreSQL batch query was executed
        expect(executedQueries.length >= 1).toBeTruthy();
        const { query, params } = executedQueries[0];
        expect(query.includes('INSERT INTO "DocumentChunk"')).toBeTruthy();
        expect(query.includes('$4::halfvec')).toBeTruthy();
        expect(params[1]).toBe('sop_cash_handling');

        const stats = pipeline.getStats();
        expect(stats.totalJobsProcessed).toBe(1);
        expect(stats.isDrained).toBe(true);
      });
    });
  });

  // ==========================================================================
  // Level 12 Context Sanitizer & Email Chain Truncation Suite
  // ==========================================================================
  describe('Level 12 Context Sanitizer & Email Chain Truncation Suite', () => {

    // ------------------------------------------------------------------------
    // 1. stripEmailReplyChain Tests
    // ------------------------------------------------------------------------
    describe('1. stripEmailReplyChain', () => {
      it('strips single-level and nested quote blocks (>) from email bodies', () => {
        const input = [
          'Chào bạn, đơn hàng màu nước của tôi bị vỡ hũ màu trắng khi nhận hàng.',
          'Tôi cần đổi sản phẩm mới hoặc hoàn tiền.',
          '> On Jan 10, 2026, Support Team wrote:',
          '> Quý khách vui lòng cung cấp video khui hàng.',
          '>> On Jan 09, 2026, Customer wrote:',
          '>> Đơn hàng của tôi đã được giao chưa?',
        ].join('\n');

        const cleaned = stripEmailReplyChain(input);
        expect(!cleaned.includes('Quý khách vui lòng cung cấp video khui hàng.')).toBeTruthy();
        expect(!cleaned.includes('Đơn hàng của tôi đã được giao chưa?')).toBeTruthy();
        expect(cleaned.includes('Chào bạn, đơn hàng màu nước của tôi bị vỡ hũ màu trắng khi nhận hàng.')).toBeTruthy();
        expect(cleaned.includes('Tôi cần đổi sản phẩm mới hoặc hoàn tiền.')).toBeTruthy();
      });

      it('strips Gmail / Apple Mail reply headers (On ... wrote:)', () => {
        const input = [
          'Please cancel my subscription and issue a full refund immediately.',
          '',
          'On Mon, Jan 15, 2024 at 10:30 AM, Support Agent <support@example.com> wrote:',
          'Hello, thank you for contacting us. How can we help you today?',
        ].join('\n');

        const cleaned = stripEmailReplyChain(input);
        expect(cleaned).toBe('Please cancel my subscription and issue a full refund immediately.');
        expect(!cleaned.includes('On Mon, Jan 15')).toBeTruthy();
        expect(!cleaned.includes('support@example.com')).toBeTruthy();
      });

      it('strips standard Outlook / Exchange dividers and multi-line headers', () => {
        const input = [
          'Hệ thống POS tại chi nhánh Quận 1 không đồng bộ được tồn kho.',
          '',
          '-----Original Message-----',
          'From: Store Manager <manager.q1@acme-store.example.com>',
          'Sent: Monday, November 17, 2025 8:30 AM',
          'To: Tech Support <it@acme-store.example.com>',
          'Subject: Báo cáo tồn kho cuối ngày',
          '',
          'Tồn kho cọ vẽ lông chồn hiện tại ghi nhận 0 trên kệ.',
        ].join('\n');

        const cleaned = stripEmailReplyChain(input);
        expect(cleaned).toBe('Hệ thống POS tại chi nhánh Quận 1 không đồng bộ được tồn kho.');
        expect(!cleaned.includes('Original Message')).toBeTruthy();
        expect(!cleaned.includes('Store Manager')).toBeTruthy();
        expect(!cleaned.includes('Tồn kho cọ vẽ lông chồn')).toBeTruthy();
      });

      it('strips Exchange 10+ underscore horizontal rule dividers', () => {
        const input = [
          'Vui lòng cập nhật chiết khấu 15% cho khách VIP.',
          '________________________________',
          'From: accounting@acme-store.example.com',
          'Tất cả chiết khấu cần phê duyệt của Giám đốc.',
        ].join('\n');

        const cleaned = stripEmailReplyChain(input);
        expect(cleaned).toBe('Vui lòng cập nhật chiết khấu 15% cho khách VIP.');
        expect(!cleaned.includes('accounting@acme-store.example.com')).toBeTruthy();
      });

      it('strips Vietnamese email reply threads (Vào lúc ..., ... đã viết: / Ngày ... / Thư gốc)', () => {
        const input = [
          'Tôi muốn thay đổi địa chỉ giao hàng sang 123 Nguyễn Huệ, Quận 1.',
          '',
          'Vào lúc 09:15 Th 4, 12 thg 11, 2025, Nguyen Van A <a@example.com> đã viết:',
          'Cảm ơn bạn đã đặt hàng giấy vẽ Arches 300gsm.',
          '',
          'Ngày 10/11/2025 14:00, CSKH Acme đã viết:',
          'Đơn hàng đang được chuẩn bị tại kho.',
        ].join('\n');

        const cleaned = stripEmailReplyChain(input);
        expect(cleaned).toBe('Tôi muốn thay đổi địa chỉ giao hàng sang 123 Nguyễn Huệ, Quận 1.');
        expect(!cleaned.includes('Nguyen Van A')).toBeTruthy();
        expect(!cleaned.includes('CSKH Acme')).toBeTruthy();
        expect(!cleaned.includes('giấy vẽ Arches')).toBeTruthy();
      });

      it('strips multilingual headers (French, German, Spanish)', () => {
        const french = [
          'Pouvez-vous confirmer ma commande ?',
          'Le 10 nov. 2025 à 09:30, Jean-Luc Dupont a écrit :',
          'Merci pour votre commande.',
        ].join('\n');
        expect(stripEmailReplyChain(french)).toBe('Pouvez-vous confirmer ma commande ?');

        const german = [
          'Ich möchte meine Bestellung stornieren.',
          'Am 15.01.2025 schrieb Max Mustermann:',
          'Ihre Bestellung ist eingegangen.',
        ].join('\n');
        expect(stripEmailReplyChain(german)).toBe('Ich möchte meine Bestellung stornieren.');

        const spanish = [
          'Por favor cambien mi dirección de entrega.',
          'El 15 de enero de 2025, Carlos escribió:',
          'Su pedido ha sido enviado.',
        ].join('\n');
        expect(stripEmailReplyChain(spanish)).toBe('Por favor cambien mi dirección de entrega.');
      });

      it('strips forwarded message indicators (-----Forwarded message----- / Begin forwarded message:)', () => {
        const input = [
          'Chuyển tiếp báo cáo lỗi thanh toán qua cổng ZaloPay.',
          '',
          '---------- Forwarded message ---------',
          'From: khachhang@gmail.com',
          'Subject: Lỗi quét mã QR',
          'Không thể quét mã QR trên màn hình checkout.',
        ].join('\n');

        const cleaned = stripEmailReplyChain(input);
        expect(cleaned).toBe('Chuyển tiếp báo cáo lỗi thanh toán qua cổng ZaloPay.');
        expect(!cleaned.includes('khachhang@gmail.com')).toBeTruthy();
      });

      it('does not trigger false positives on mid-sentence words', () => {
        const text = 'On Monday we will release version 2.0 with enhanced streaming capabilities.';
        expect(stripEmailReplyChain(text)).toBe(text);

        const vnText = 'Vào lúc này chúng tôi chưa có nhu cầu mua thêm tài khoản.';
        expect(stripEmailReplyChain(vnText)).toBe(vnText);
      });
    });

    // ------------------------------------------------------------------------
    // 2. stripLegalDisclaimers Tests
    // ------------------------------------------------------------------------
    describe('2. stripLegalDisclaimers', () => {
      it('strips standard English corporate confidentiality notices', () => {
        const input = [
          'The customer has requested an expedited replacement brush.',
          '',
          'This email and any attachments are confidential and intended solely for the use of the individual or entity to whom they are addressed. If you have received this message in error, please notify the sender immediately and delete it from your system.',
        ].join('\n');

        const cleaned = stripLegalDisclaimers(input);
        expect(cleaned).toBe('The customer has requested an expedited replacement brush.');
        expect(!cleaned.includes('confidential and intended solely')).toBeTruthy();
      });

      it('strips Privileged/Confidential Information boilerplate and unintended recipient warnings', () => {
        const input = [
          'Please process refund for order #LIM-9921.',
          '',
          'Privileged/Confidential Information may be contained in this message. If you are not the intended recipient you must not use, disclose, copy or distribute this message or its attachments.',
        ].join('\n');

        const cleaned = stripLegalDisclaimers(input);
        expect(cleaned).toBe('Please process refund for order #LIM-9921.');
        expect(!cleaned.includes('Privileged/Confidential Information')).toBeTruthy();
      });

      it('strips Vietnamese corporate confidentiality notices and statutory warnings', () => {
        const input = [
          'Biên bản đối soát ca làm việc ngày 17/11 đã được gửi.',
          '',
          'Email này và các tệp đính kèm là bảo mật và chỉ phục vụ cho người nhận được nêu tên. Nếu bạn không phải là người nhận được chỉ định, vui lòng xóa thư này và thông báo ngay cho người gửi.',
        ].join('\n');

        const cleaned = stripLegalDisclaimers(input);
        expect(cleaned).toBe('Biên bản đối soát ca làm việc ngày 17/11 đã được gửi.');
        expect(!cleaned.includes('Email này và các tệp đính kèm là bảo mật')).toBeTruthy();
      });

      it('strips environmental printing reminders and anti-virus security scanner notices', () => {
        const input = [
          'Cần kiểm tra lại hạn mức tồn kho giấy màu nước Fabriano.',
          'Please consider the environment before printing this e-mail.',
          'This email has been scanned for viruses by Proofpoint Security Gateway.',
          'Scanned by ClamAV Antivirus Suite.',
        ].join('\n');

        const cleaned = stripLegalDisclaimers(input);
        expect(cleaned).toBe('Cần kiểm tra lại hạn mức tồn kho giấy màu nước Fabriano.');
        expect(!cleaned.includes('environment before printing')).toBeTruthy();
        expect(!cleaned.includes('Proofpoint')).toBeTruthy();
        expect(!cleaned.includes('ClamAV')).toBeTruthy();
      });

      it('strips marketing unsubscribe links and mailing list footers', () => {
        const input = [
          'New seasonal promo guidelines are now active.',
          'If you no longer wish to receive these emails, click here to unsubscribe.',
          'Unsubscribe: https://newsletter.acme-store.example.com/opt-out?id=88312',
        ].join('\n');

        const cleaned = stripLegalDisclaimers(input, { stripUnsubscribe: true });
        expect(cleaned).toBe('New seasonal promo guidelines are now active.');
        expect(!cleaned.includes('unsubscribe')).toBeTruthy();
        expect(!cleaned.includes('opt-out')).toBeTruthy();
      });

      it('preserves valid sentences containing the word confidential in business context', () => {
        const input = 'We must ensure that all customer payment data is treated as confidential in our SOC2 audit.';
        const cleaned = stripLegalDisclaimers(input);
        expect(cleaned).toBe(input);
      });
    });

    // ------------------------------------------------------------------------
    // 3. stripSignatureBlocks Tests
    // ------------------------------------------------------------------------
    describe('3. stripSignatureBlocks', () => {
      it('strips RFC 3676 standard signature delimiters (-- \\n)', () => {
        const input = [
          'Khách báo lỗi cổng thanh toán thẻ quốc tế không nhận thẻ JCB.',
          '--',
          'Nguyễn Văn A',
          'Lead Support Specialist',
          'Acme Commerce Vietnam',
        ].join('\n');

        const cleaned = stripSignatureBlocks(input);
        expect(cleaned).toBe('Khách báo lỗi cổng thanh toán thẻ quốc tế không nhận thẻ JCB.');
        expect(!cleaned.includes('Nguyễn Văn A')).toBeTruthy();
        expect(!cleaned.includes('Lead Support Specialist')).toBeTruthy();
      });

      it('strips mobile device tags (Sent from my iPhone / Android / Gửi từ iPhone)', () => {
        const input = [
          'Tôi đã nhận được hàng nhưng thiếu tuýp màu xanh cobalt.',
          'Sent from my iPhone',
        ].join('\n');

        expect(stripSignatureBlocks(input)).toBe('Tôi đã nhận được hàng nhưng thiếu tuýp màu xanh cobalt.');

        const vnInput = [
          'Tôi đang đợi phản hồi về đơn hàng #12345.',
          'Gửi từ iPhone của tôi',
        ].join('\n');

        expect(stripSignatureBlocks(vnInput)).toBe('Tôi đang đợi phản hồi về đơn hàng #12345.');

        const androidInput = [
          'Đã kiểm tra lại trên ứng dụng di động.',
          'Sent from my Galaxy device',
        ].join('\n');

        expect(stripSignatureBlocks(androidInput)).toBe('Đã kiểm tra lại trên ứng dụng di động.');
      });

      it('strips multi-line closing salutations (Best regards, Sincerely, Trân trọng)', () => {
        const inputEn = [
          'Please find attached the quarterly inventory valuation report.',
          '',
          'Best regards,',
          'John Doe',
          'Head of Operations',
          'Phone: +1 555-0199',
        ].join('\n');

        const cleanedEn = stripSignatureBlocks(inputEn);
        expect(cleanedEn).toBe('Please find attached the quarterly inventory valuation report.');
        expect(!cleanedEn.includes('Best regards')).toBeTruthy();
        expect(!cleanedEn.includes('John Doe')).toBeTruthy();

        const inputVn = [
          'Hôm nay cửa hàng cần nhập thêm 50 tập giấy vẽ chì A4.',
          '',
          'Trân trọng,',
          'Trần Thị B',
          'Cửa hàng trưởng Acme HCM',
          'SĐT: 0909123456',
        ].join('\n');

        const cleanedVn = stripSignatureBlocks(inputVn);
        expect(cleanedVn).toBe('Hôm nay cửa hàng cần nhập thêm 50 tập giấy vẽ chì A4.');
        expect(!cleanedVn.includes('Trân trọng')).toBeTruthy();
        expect(!cleanedVn.includes('Trần Thị B')).toBeTruthy();
      });

      it('strips trailing contact info blocks (Phone, Email, Hotline, Website)', () => {
        const input = [
          'Nhờ IT reset mật khẩu tài khoản thu ngân ca sáng.',
          'Phone: 0987654321',
          'Email: support@acme-store.example.com',
          'Website: https://acme-store.example.com',
        ].join('\n');

        const cleaned = stripSignatureBlocks(input);
        expect(cleaned).toBe('Nhờ IT reset mật khẩu tài khoản thu ngân ca sáng.');
        expect(!cleaned.includes('0987654321')).toBeTruthy();
      });

      it('does not strip mid-sentence uses of closing salutations', () => {
        const text = 'Chúng tôi luôn trân trọng sự đồng hành của quý khách hàng trong suốt năm qua.';
        expect(stripSignatureBlocks(text)).toBe(text);
      });
    });

    // ------------------------------------------------------------------------
    // 4. slidingWindowContext Tests
    // ------------------------------------------------------------------------
    describe('4. slidingWindowContext', () => {
      it('returns original text when token count is within maxTokens budget', () => {
        const text = 'Một đoạn văn bản ngắn không vượt quá ngân sách token.';
        expect(slidingWindowContext(text, 1000)).toBe(text);
      });

      it('bounds text to tail window keeping recent context', () => {
        const paragraphs = [
          'Đoạn văn 1: Lịch sử trao đổi từ tuần trước về chính sách giá sỉ.',
          'Đoạn văn 2: Báo cáo kiểm kê kho từ tháng trước về màu nước.',
          'Đoạn văn 3: Yêu cầu mới nhất hôm nay: Khách hàng yêu cầu xuất hóa đơn VAT gấp cho đơn hàng #889.',
        ].join('\n\n');

        const bounded = slidingWindowContext(paragraphs, 30, { strategy: 'tail' });
        expect(bounded.includes('Yêu cầu mới nhất hôm nay')).toBeTruthy();
        expect(!bounded.includes('Lịch sử trao đổi từ tuần trước')).toBeTruthy();
      });

      it('bounds text to head window when requested', () => {
        const paragraphs = [
          'Đoạn văn 1: Quy định cốt lõi về chính sách bảo hành sản phẩm nghệ thuật.',
          'Đoạn văn 2: Chi tiết các điều khoản bổ sung năm 2024.',
          'Đoạn văn 3: Chi tiết các điều khoản bổ sung năm 2025.',
        ].join('\n\n');

        const bounded = slidingWindowContext(paragraphs, 25, { strategy: 'head' });
        expect(bounded.includes('Quy định cốt lõi')).toBeTruthy();
        expect(!bounded.includes('năm 2025')).toBeTruthy();
      });

      it('bounds text with head-tail strategy showing truncation note', () => {
        const paragraphs = [
          'Đầu: Tóm tắt yêu cầu chính của khách hàng.',
          'Giữa 1: Dữ liệu trao đổi trung gian dài dòng...',
          'Giữa 2: Thêm dữ liệu thảo luận kỹ thuật không liên quan...',
          'Cuối: Quyết định chốt đơn cuối cùng của quản lý.',
        ].join('\n\n');

        const bounded = slidingWindowContext(paragraphs, 25, { strategy: 'head-tail' });
        expect(bounded.includes('Đầu: Tóm tắt')).toBeTruthy();
        expect(bounded.includes('Cuối: Quyết định')).toBeTruthy();
        expect(bounded.includes('[... content truncated for context budget ...]')).toBeTruthy();
      });
    });

    // ------------------------------------------------------------------------
    // 5. ContextBuilder Pipeline & Token Reduction Tests
    // ------------------------------------------------------------------------
    describe('5. ContextBuilder & sanitizeContext Pipeline', () => {
      it('orchestrates end-to-end sanitization with high token reduction (>80% on 12k bloated ticket)', () => {
        // Construct a bloated support ticket simulating GonnaCrash Level 12 (12,000 tokens)
        const coreTicket = [
          'CẦN HỖ TRỢ GẤP: Khách hàng VIP phản ánh đơn hàng #LIM-7788 bị thiếu 3 tuýp màu nước Holbein Artists và 1 cọ tỉa bản số 0.',
          'Khách hàng cần giao bù trong chiều nay trước 17:00 tại cơ sở Thảo Điền, TP. Thủ Đức.',
        ].join('\n');

        // Multi-layered nested quotes and email reply history
        const quotedHistory = Array.from({ length: 40 }, (_, i) => [
          `> On Jan ${10 + (i % 20)}, 2026, Internal Sales wrote:`,
          `> Follow-up thread note #${i}: The customer previously inquired about bulk discount for Holbein watercolor sets.`,
          `> Checking warehouse availability across Hanoi and HCM distribution centers.`,
          `>> On Jan ${5 + (i % 15)}, 2026, Warehouse Operations wrote:`,
          `>> Stock level verified for item SKU-HB-${1000 + i}. Current count is 14 units.`,
          `>> Please confirm purchase order with supplier before dispatching.`,
        ].join('\n')).join('\n\n');

        // Corporate legal disclaimers
        const legalDisclaimer = [
          'This email and any attachments are confidential and intended solely for the use of the individual or entity to whom they are addressed.',
          'If you have received this message in error, please notify the sender immediately and delete it from your system.',
          'Privileged/Confidential Information may be contained in this message. Any unauthorized review, use, disclosure or distribution is strictly prohibited.',
          'Email này và các tệp đính kèm là bảo mật và chỉ dành cho người nhận được chỉ định.',
          'Please consider the environment before printing this e-mail.',
          'This email has been scanned for viruses by Proofpoint Security Gateway.',
          'If you no longer wish to receive these emails, click here to unsubscribe.',
          'Unsubscribe: https://mail.acme-store.example.com/opt-out',
        ].join('\n\n');

        // Multi-line signature
        const signature = [
          '--',
          'Trân trọng,',
          'Nguyễn Văn Trưởng Phòng',
          'Giám đốc Kinh doanh Vùng Nam Bộ | Acme Corporation',
          'Hotline: 1900 6868 | SĐT: 0909 888 999',
          'Email: truongphong.sales@acme-store.example.com | Website: https://acme-store.example.com',
          'Địa chỉ: 45 Lê Duẩn, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
          'Sent from my iPhone',
        ].join('\n');

        const bloatedTicket = [
          coreTicket,
          '',
          'On Mon, Nov 17, 2025 at 8:00 AM, Sales Staff wrote:',
          quotedHistory,
          '',
          legalDisclaimer,
          '',
          signature,
        ].join('\n');

        const result = sanitizeContext(bloatedTicket, {
          maxTokens: 1000,
        });

        expect(result.originalTokens > 1000, `Expected original tokens > 1000, got ${result.originalTokens}`).toBeTruthy();
        expect(result.sanitizedTokens < result.originalTokens).toBeTruthy();
        // Requirement: >80% token reduction
        expect(result.reductionRatio >= 0.80, `Expected reductionRatio >= 0.80, got ${result.reductionRatio} (${result.originalTokens} -> ${result.sanitizedTokens})`).toBeTruthy();

        // Core business message MUST be preserved
        expect(result.cleanText.includes('CẦN HỖ TRỢ GẤP')).toBeTruthy();
        expect(result.cleanText.includes('Khách hàng VIP phản ánh đơn hàng #LIM-7788')).toBeTruthy();
        expect(result.cleanText.includes('giao bù trong chiều nay trước 17:00')).toBeTruthy();

        // All junk MUST be stripped
        expect(!result.cleanText.includes('Proofpoint')).toBeTruthy();
        expect(!result.cleanText.includes('Sent from my iPhone')).toBeTruthy();
        expect(!result.cleanText.includes('Stock level verified')).toBeTruthy();
        expect(!result.cleanText.includes('truongphong.sales@acme-store.example.com')).toBeTruthy();

        // Verify summary segment flags
        expect(result.segmentsSummary.quotedHistory).toBe(true);
        expect(result.segmentsSummary.signature).toBe(true);
        expect(result.segmentsSummary.legalDisclaimer).toBe(true);

        // Execution time should be fast (< 50ms)
        expect(result.durationMs >= 0).toBeTruthy();
        expect(result.durationMs < 50, `Expected durationMs < 50, got ${result.durationMs}`).toBeTruthy();
      });

      it('handles empty and whitespace-only inputs gracefully', () => {
        const emptyResult = sanitizeContext('');
        expect(emptyResult.cleanText).toBe('');
        expect(emptyResult.originalTokens).toBe(0);
        expect(emptyResult.sanitizedTokens).toBe(0);
        expect(emptyResult.reductionRatio).toBe(0);

        const wsResult = sanitizeContext('   \n\n\t  ');
        expect(wsResult.cleanText).toBe('');
      });

      it('leaves clean text without junk segments unchanged', () => {
        const cleanMessage = 'Xin chào, vui lòng cho hỏi cửa hàng có bán màu nước Daniel Smith dạng tuýp 15ml không?';
        const result = sanitizeContext(cleanMessage);
        expect(result.cleanText).toBe(cleanMessage);
        expect(result.reductionRatio).toBe(0);
        expect(result.segmentsSummary.quotedHistory).toBe(false);
        expect(result.segmentsSummary.signature).toBe(false);
        expect(result.segmentsSummary.legalDisclaimer).toBe(false);
      });
    });

    // ------------------------------------------------------------------------
    // 6. GonnaCrash Level 12 3-Star SLA Simulation Verification
    // ------------------------------------------------------------------------
    describe('6. GonnaCrash Level 12 3-Star SLA Simulation Verification', () => {
      it('fails 3-Star SLA when ContextBuilder is absent (Context Rot collapses accuracy and blows budget)', () => {
        const baseline = simulateLevel12BloatedTickets({
          hasContextBuilder: false,
          totalTicks: 240,
          arrivalRateRps: 3,
        });

        expect(baseline.totalTickets).toBe(720);
        expect(baseline.bloatedTickets).toBe(540); // 180s * 3 rps = 540 bloated tickets
        expect(baseline.contextRotPrevented).toBe(false);

        // Accuracy collapses below 95% SLA target due to noise
        expect(baseline.accuracyRate < 0.95, `Expected accuracyRate < 0.95 without ContextBuilder, got ${baseline.accuracyRate}`).toBeTruthy();
        expect(baseline.passedAccuracySla).toBe(false);

        // Fallback rate to expensive LLM surges
        expect(baseline.fallbackRate > 0.50, `Expected high fallback rate (>0.50), got ${baseline.fallbackRate}`).toBeTruthy();

        // Cost per task surges to >0.60¢, exceeding the 0.13¢ budget
        expect(baseline.costPerTaskUc > 130000, `Expected costPerTaskUc > 130000, got ${baseline.costPerTaskUc}`).toBeTruthy();
        expect(baseline.passedCostSla).toBe(false);
        expect(baseline.isThreeStarRecord).toBe(false);
        expect(baseline.verdict.includes('FAILED')).toBeTruthy();
      });

      it('satisfies 100% GonnaCrash Level 12 3-Star SLA with ContextBuilder', () => {
        const optimal = simulateLevel12BloatedTickets({
          hasContextBuilder: true,
          totalTicks: 240,
          arrivalRateRps: 3,
        });

        // 1. Total Tickets: 240s * 3 req/s = 720 tickets
        expect(optimal.totalTickets).toBe(720);
        expect(optimal.bloatedTickets).toBe(540);
        expect(optimal.contextRotPrevented).toBe(true);

        // 2. Ticket Answered SLA: >= 99% (990,000 ppm)
        expect(optimal.passedAnsweredSla).toBe(true);
        expect(optimal.answeredPpm >= 990000).toBeTruthy();

        // 3. Response Time SLA: <= 2.0s
        expect(optimal.passedResponseTimeSla).toBe(true);
        expect(optimal.averageResponseTimeSec <= 2.0, `Expected averageResponseTimeSec <= 2.0s, got ${optimal.averageResponseTimeSec}s`).toBeTruthy();

        // 4. Classification Accuracy SLA: >= 95% (950,000 ppm)
        expect(optimal.passedAccuracySla).toBe(true);
        expect(optimal.accuracyRate >= 0.95, `Expected accuracyRate >= 0.95, got ${optimal.accuracyRate}`).toBeTruthy();
        expect(optimal.accuracyPpm >= 950000).toBeTruthy();

        // 5. Cost SLA: <= 0.13¢ (130,000 UC)
        expect(optimal.passedCostSla).toBe(true);
        expect(optimal.costPerTaskUc <= 130000, `Expected costPerTaskUc <= 130000, got ${optimal.costPerTaskUc}`).toBeTruthy();

        // 6. Proving exact Global 3-Star Best Cost Record: 0.1086¢ / 108,592 UC
        expect(optimal.costPerTaskUc).toBe(108592);
        expect(optimal.costPerTaskCents).toBe(0.1086);

        // 7. Token Reduction Ratio on bloated tickets: > 80% (12k -> 800 tokens = ~93.3%)
        expect(optimal.tokenReductionRatio >= 0.80, `Expected tokenReductionRatio >= 0.80, got ${optimal.tokenReductionRatio}`).toBeTruthy();

        // 8. 3-Star Record Flag & Verdict
        expect(optimal.isThreeStarRecord).toBe(true);
        expect(optimal.verdict).toBe('PASSED (★★★ 3-Star Record)');
      });
    });

    // ------------------------------------------------------------------------
    // 7. Support Ticket Domain Adapter Tests
    // ------------------------------------------------------------------------
    describe('7. Support Ticket Domain Adapter (sanitizeSupportTicket)', () => {
      it('adapts incoming customer ticket stripping email quotes and signatures', () => {
        const rawTicket: SupportTicketLike = {
          id: 'ticket_supp_4421',
          subject: 'Hỏi về đơn hàng giao chậm',
          customerEmail: 'khachhang.vip@gmail.com',
          metadata: { channel: 'email', priority: 'high', storeId: 'hcm_d1' },
          body: [
            'Cho mình hỏi đơn hàng số #88219 đặt từ hôm thứ Hai sao giờ chưa nhận được?',
            '',
            'Vào lúc 14:00 Th 2, 10 thg 11, 2025, CSKH Acme <cskh@acme-store.example.com> đã viết:',
            'Đơn hàng của quý khách đã được đóng gói và giao cho đơn vị vận chuyển.',
            '',
            'This email and any attachments are confidential.',
            '--',
            'Trân trọng,',
            'Nguyễn Văn C',
            'Sent from my iPhone',
          ].join('\n'),
        };

        const sanitized = sanitizeSupportTicket(rawTicket);

        expect(sanitized.id).toBe('ticket_supp_4421');
        expect(sanitized.subject).toBe('Hỏi về đơn hàng giao chậm');
        expect(sanitized.customerEmail).toBe('khachhang.vip@gmail.com');
        expect(sanitized.metadata?.storeId).toBe('hcm_d1');

        expect(sanitized.cleanBody).toBe('Cho mình hỏi đơn hàng số #88219 đặt từ hôm thứ Hai sao giờ chưa nhận được?');
        expect(!sanitized.cleanBody.includes('CSKH Acme')).toBeTruthy();
        expect(!sanitized.cleanBody.includes('confidential')).toBeTruthy();
        expect(!sanitized.cleanBody.includes('Sent from my iPhone')).toBeTruthy();

        expect(sanitized.originalTokens > sanitized.sanitizedTokens).toBeTruthy();
        expect(sanitized.reductionRatio > 0.5).toBeTruthy();
        expect(sanitized.strippedSegments.includes('email_reply_chain')).toBeTruthy();
      });
    });
  });
});
