/**
 * @kido/ai-stream - Level 25 Full-Duplex Voice Pipeline Test Suite
 */
import { describe, it, expect } from 'bun:test';

import {
  VoiceSentenceChunker,
  createVoiceSentenceChunker,
  sanitizeForSpeech,
  VoiceTurnController,
  createVoiceTurnController,
  VoiceLatencyBudgetTracker,
  createVoiceLatencyBudgetTracker,
  isVoiceBargeInError,
  runVoiceStreamPipeline,
  simulateLevel25VoiceAssistantLatency,
  LEVEL25_COST_COMPONENTS_UC,
  LEVEL25_SLA_TARGETS,
  type SttTranscriptEvent,
  type VoicePipelineEvent,
  type VoiceSentenceChunk,
} from '../src/voice-pipeline/index.js';
import * as rootPackage from '../src/index.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('Level 25 Full-Duplex Voice Pipeline (`voice-pipeline`)', () => {
  describe('1. Bilingual VI/EN VoiceSentenceChunker & sanitizeForSpeech', () => {
    it('prevents false splits on abbreviations, decimals, VND currency, URLs & numbered lists', () => {
      const chunker = createVoiceSentenceChunker({ minChunkChars: 12, firstClauseCommaFlush: false });
      const tokens = [
        'Dr. Nguyen và Mr. Smith ở TP. Hồ Chí Minh ',
        'đặt gói trị giá 150.000đ với độ trễ 1.',
        '2s (v.v. và e.g. hỗ trợ 1,200 ms). ',
        'Xem https://docs.example.com/v1.2/voice để cấu hình. ',
        '1. Bật streaming STT và LLM. ',
        '2. Bật streaming TTS ngay lập tức!',
      ];

      const emitted = tokens.flatMap((t) => chunker.push(t)).concat(chunker.flush());
      expect(emitted.length).toBe(4);
      expect(emitted[0]!.text.includes('Dr. Nguyen') && emitted[0]!.text.includes('Mr. Smith')).toBeTruthy();
      expect(emitted[0]!.text.includes('TP. Hồ Chí Minh') && emitted[0]!.text.includes('150.000đ')).toBeTruthy();
      expect(emitted[0]!.text.includes('1.2s') && emitted[0]!.text.includes('v.v.') && emitted[0]!.text.includes('e.g.')).toBeTruthy();
      expect(emitted[0]!.isFirstClause).toBe(true);
      expect(emitted[1]!.text.includes('https://docs.example.com/v1.2/voice')).toBeTruthy();
      expect(emitted[1]!.speakableText).toBe('Xem để cấu hình.');
      expect(emitted[2]!.text).toBe('1. Bật streaming STT và LLM.');
      expect(emitted[3]!.text).toBe('2. Bật streaming TTS ngay lập tức!');
      expect(emitted[3]!.isFinal).toBe(true);
    });

    it('flushes only the first clause early on comma/em-dash and respects maxBufferChars', () => {
      const chunker = new VoiceSentenceChunker({
        minChunkChars: 16,
        firstClauseCommaFlush: true,
        firstClauseMinChars: 16,
        maxBufferChars: 65,
      });

      const c1 = chunker.push('Xin chào quý khách hàng, chúng tôi đang kiểm tra, và sẽ báo ngay. ');
      expect(c1.length).toBe(2);
      expect(c1[0]!.reason).toBe('first_clause_comma');
      expect(c1[0]!.text).toBe('Xin chào quý khách hàng,');
      expect(c1[0]!.isFirstClause).toBe(true);
      expect(c1[1]!.reason).toBe('sentence_boundary');
      expect(c1[1]!.text).toBe('chúng tôi đang kiểm tra, và sẽ báo ngay.');
      expect(c1[1]!.isFirstClause).toBe(false);

      chunker.reset();
      const dash = chunker.push('Hệ thống CommerceVoiceBot đã sẵn sàng — vui lòng nói câu hỏi.');
      expect(dash.length).toBe(1);
      expect(dash[0]!.reason).toBe('first_clause_comma');
      expect(dash[0]!.text).toBe('Hệ thống CommerceVoiceBot đã sẵn sàng —');

      chunker.reset();
      const runOn = chunker.push(
        'đây là một câu rất dài không hề có dấu chấm hay dấu phẩy nào để kiểm tra bộ đệm tối đa của bộ cắt câu'
      );
      expect(runOn.length >= 1).toBeTruthy();
      expect(runOn[0]!.reason).toBe('max_buffer');
      expect(runOn[0]!.text.length <= 65).toBeTruthy();
    });

    it('sanitizes markdown syntax for natural TTS speech while keeping snake_case & Vietnamese', () => {
      const md = [
        '### **BankingVoiceAssistant** Thông Báo',
        '- Gói `openai_small` giá **150.000đ** (_tiết kiệm 95%_)',
        '- Xem [bảng giá](https://example.com/pricing) hoặc https://example.com/raw.',
        '```ts\nconst secret = { stream: true };\n```',
      ].join('\n');

      const spoken = sanitizeForSpeech(md);
      expect(!spoken.includes('###') && !spoken.includes('**') && !spoken.includes('```') && !spoken.includes('https://')).toBeTruthy();
      expect(spoken.includes('BankingVoiceAssistant Thông Báo')).toBeTruthy();
      expect(spoken.includes('openai_small') && spoken.includes('150.000đ')).toBeTruthy();
      expect(spoken.includes('(tiết kiệm 95%)') && spoken.includes('Xem bảng giá hoặc.')).toBeTruthy();
    });
  });

  describe('2. VoiceTurnController & VoiceLatencyBudgetTracker', () => {
    it('runs full-duplex STT endpointing, state transitions, and AbortController barge-in', () => {
      let clockMs = 1_000;
      const transitions: string[] = [];
      let bargeInEvents = 0;

      const controller = createVoiceTurnController({
        now: () => clockMs,
        endpointSilenceMs: 350,
        onStateChange: (e) => transitions.push(`${e.from}->${e.to}`),
        onBargeIn: () => {
          bargeInEvents += 1;
        },
      });

      expect(controller.getState()).toBe('idle');
      controller.startListening();
      expect(controller.ingestSttEvent({ text: 'Kiểm tra', isFinal: false, timestampMs: 1_050 }).committed).toBe(false);
      expect(controller.ingestSttEvent({ text: 'Kiểm tra đơn hàng', isFinal: true, speechFinal: false, timestampMs: 1_120 }).committed).toBe(false);

      const committed = controller.ingestSttEvent({
        text: 'mã 8842',
        isFinal: true,
        speechFinal: true,
        timestampMs: 1_220,
      });
      expect(committed.committed).toBe(true);
      expect(committed.transcript).toBe('Kiểm tra đơn hàng mã 8842');
      expect(committed.turnId).toBe(1);
      expect(committed.signal && !committed.signal.aborted).toBeTruthy();
      expect(controller.beginSpeaking()).toBe(true);
      expect(controller.getState()).toBe('speaking');

      const interrupt = controller.ingestSttEvent({
        text: 'Khoan đã, đổi địa chỉ',
        isFinal: false,
        vadSpeechDetected: true,
        timestampMs: 1_600,
      });
      expect(interrupt.bargedIn).toBe(true);
      expect(committed.signal.aborted).toBe(true);
      expect(isVoiceBargeInError(committed.signal.reason)).toBe(true);
      expect(bargeInEvents).toBe(1);
      expect(controller.getState()).toBe('listening');

      clockMs = 1_960;
      const endpointed = controller.checkEndpointing();
      expect(endpointed.committed).toBe(true);
      expect(endpointed.turnId).toBe(2);
      expect(endpointed.transcript).toBe('Khoan đã, đổi địa chỉ');

      controller.completeTurn();
      expect(controller.getState()).toBe('idle');
      expect(controller.getSnapshot().completedTurns).toBe(1);
      expect(controller.getSnapshot().bargeInCount).toBe(1);
      expect(transitions.includes('speaking->interrupted')).toBeTruthy();
    });

    it('tracks per-stage latency budget, bottleneck attribution, and Level 25 reason codes', () => {
      let t = 10_000;
      const tracker = createVoiceLatencyBudgetTracker({ budgetMs: 1_200, now: () => t });
      tracker.markSpeechEnd();
      t += 220;
      tracker.markSttFinal();
      t += 240;
      tracker.markLlmFirstToken();
      t += 100;
      tracker.markFirstClauseReady();
      t += 190;
      tracker.markTtsFirstAudio();

      const fast = tracker.getReport();
      expect([fast.sttFinalMs, fast.llmTtftMs, fast.firstClauseMs, fast.ttsFirstAudioMs, fast.e2eFirstAudioMs]).toEqual([220, 240, 100, 190, 750]);
      expect(fast.withinBudget).toBe(true);
      expect(fast.headroomMs).toBe(450);
      expect(fast.bottleneckStage).toBe('llm');
      expect(fast.reasonCodes).toEqual([]);

      const batch = VoiceLatencyBudgetTracker.fromDurations({
        sttFinalMs: 1_000,
        llmTtftMs: 2_000,
        firstClauseMs: 0,
        ttsFirstAudioMs: 1_400,
      });
      expect(batch.e2eFirstAudioMs).toBe(4_400);
      expect(batch.withinBudget).toBe(false);
      expect(batch.reasonCodes.includes('unstreamed_speech')).toBeTruthy();
      expect(batch.reasonCodes.includes('no_streaming_ttft')).toBeTruthy();
      expect(batch.reasonCodes.includes('latency_budget_exceeded')).toBeTruthy();
    });
  });

  describe('3. runVoiceStreamPipeline (Concurrent FIFO TTS + Streaming + Barge-In)', () => {
    it('runs STT -> LLM -> Chunker -> concurrent TTS while enforcing strict FIFO audio order', async () => {
      async function* mockStt(): AsyncIterable<SttTranscriptEvent> {
        yield { text: 'Đơn hàng của tôi', isFinal: false };
        yield { text: 'Đơn hàng của tôi khi nào giao?', isFinal: true, speechFinal: true };
      }

      async function* mockLlm(): AsyncIterable<string> {
        for (const token of [
          'Chào bạn tại TP. Hồ Chí Minh, ',
          'đơn hàng trị giá 150.000đ đang được đóng gói. ',
          'Dự kiến giao vào ngày mai!',
        ]) {
          await delay(8);
          yield token;
        }
      }

      const ttsFinishes: number[] = [];
      const ttsDelays = [45, 8, 5]; // Clause 0 is deliberately slower than 1 and 2
      const events: VoicePipelineEvent[] = [];

      const gen = runVoiceStreamPipeline({
        sttStream: mockStt(),
        llmStream: () => mockLlm(),
        chunkerOptions: { minChunkChars: 14, firstClauseMinChars: 14, firstClauseCommaFlush: true },
        maxConcurrentTts: 3,
        ttsSynthesize: async (clause: VoiceSentenceChunk) => {
          await delay(ttsDelays[clause.index] ?? 5);
          ttsFinishes.push(clause.index);
          return { bytes: new TextEncoder().encode(`audio:${clause.index}`), mimeType: 'audio/pcm', durationMs: 300 };
        },
      });

      while (true) {
        const step = await gen.next();
        if (step.done) {
          expect(step.value.interrupted).toBe(false);
          expect(step.value.clausesEmitted).toBe(3);
          expect(step.value.audioFramesEmitted).toBe(3);
          expect(step.value.transcript).toBe('Đơn hàng của tôi khi nào giao?');
          break;
        }
        events.push(step.value);
      }

      expect(ttsFinishes.indexOf(1) < ttsFinishes.indexOf(0)).toBeTruthy();
      const audioEvents = events.filter((e) => e.type === 'tts_audio');
      expect(audioEvents.map((e) => e.clauseIndex)).toEqual([0, 1, 2]);
      expect(audioEvents[0]!.isFirstAudio).toBe(true);
      expect(audioEvents[1]!.isFirstAudio).toBe(false);
      expect(events.some((e) => e.type === 'stt_interim') && events.some((e) => e.type === 'stt_final')).toBeTruthy();
    });

    it('supports streaming AsyncIterable TTS chunks and aborts immediately on barge-in', async () => {
      const controller = new VoiceTurnController();
      let observedSignalAborted = false;

      async function* mockLlm(_q: string, signal: AbortSignal): AsyncIterable<string> {
        for (const p of [
          'Đây là câu đầu tiên rất mượt mà, ',
          'đây là câu thứ hai không được phát sau barge-in. ',
          'Và đây là câu thứ ba bị hủy hoàn toàn.',
        ]) {
          if (signal.aborted) break;
          yield p;
          await delay(25);
        }
      }

      const audioClausesEmitted: number[] = [];
      let sawInterruptedEvent = false;

      const gen = runVoiceStreamPipeline({
        transcript: 'Giải thích quy trình đổi trả',
        turnController: controller,
        llmStream: (q, sig) => mockLlm(q, sig),
        chunkerOptions: { minChunkChars: 12, firstClauseMinChars: 12 },
        ttsSynthesize: async function* (clause, signal) {
          signal.addEventListener('abort', () => {
            observedSignalAborted = true;
          });
          yield new TextEncoder().encode(`chunk-a:${clause.index}`);
          await delay(15);
          if (signal.aborted) return;
          yield new TextEncoder().encode(`chunk-b:${clause.index}`);
        },
      });

      while (true) {
        const step = await gen.next();
        if (step.done) {
          expect(step.value.interrupted).toBe(true);
          expect(step.value.interruptionReason).toBe('caller_cut_in');
          break;
        }
        if (step.value.type === 'tts_audio') {
          audioClausesEmitted.push(step.value.clauseIndex);
          if (step.value.isFirstAudio) controller.triggerBargeIn('caller_cut_in');
        } else if (step.value.type === 'interrupted') {
          sawInterruptedEvent = true;
        }
      }

      expect(sawInterruptedEvent).toBe(true);
      expect(observedSignalAborted).toBe(true);
      expect(audioClausesEmitted).toEqual([0]);
      expect(controller.getState()).toBe('interrupted');
    });
  });

  describe('4. GonnaCrash Level 25 Simulator & Root Export Parity', () => {
    it('proves serial batch, partial streaming & openai_mid fail while openai_small hits 663,289 UC', () => {
      const sim = simulateLevel25VoiceAssistantLatency();
      expect(sim.levelKey).toBe(LEVEL25_SLA_TARGETS.levelKey);
      expect(sim.concept).toBe(LEVEL25_SLA_TARGETS.concept);

      // (a) Serial batch: 4,400ms > 1,200ms -> FAIL
      const serial = sim.comparisons.serial_batch;
      expect(serial.firstAudioMs).toBe(4_400);
      expect(serial.passedFirstAudioSla).toBe(false);
      expect(serial.passedSla).toBe(false);
      expect(serial.reasonCodes.includes('unstreamed_speech') && serial.reasonCodes.includes('no_streaming_ttft')).toBeTruthy();

      // (b) Partial streaming (LLM only; STT+TTS batch): 2,740ms > 1,200ms -> FAIL
      const partial = sim.comparisons.partial_streaming;
      expect(partial.firstAudioMs > 1_200).toBeTruthy();
      expect(partial.passedFirstAudioSla).toBe(false);
      expect(partial.passedSla).toBe(false);
      expect(partial.reasonCodes.includes('unstreamed_speech')).toBeTruthy();

      // (c) Full-duplex streaming with openai_mid: 910,289 UC > 770,000 UC -> BUDGET FAIL
      const mid = sim.comparisons.streaming_mid_model;
      expect(mid.llmModel).toBe('openai_mid');
      expect(mid.firstAudioMs).toBe(1_160);
      expect(mid.passedFirstAudioSla).toBe(true);
      expect(mid.passedAccuracySla).toBe(true);
      expect(mid.costPerTaskUc).toBe(910_289);
      expect(mid.passedCostSla).toBe(false);
      expect(mid.passedSla).toBe(false);
      expect(mid.reasonCodes.includes('budget_exceeded')).toBeTruthy();

      // (d) Full-duplex streaming with openai_small: exact 663,289 UC 3-Star Record PASS!
      expect(sim.strategy).toBe('full_duplex_three_star');
      expect(sim.llmModel).toBe('openai_small');
      expect(sim.firstAudioMs >= 700 && sim.firstAudioMs <= 850).toBeTruthy();
      expect(sim.passedAnsweredSla && sim.passedFirstAudioSla && sim.passedAccuracySla && sim.passedCostSla).toBe(true);
      expect(sim.passedSla).toBe(true);
      expect(sim.isThreeStarRecord).toBe(true);
      expect(sim.costPerTaskUc).toBe(LEVEL25_SLA_TARGETS.threeStarBestCostUc);
      expect(sim.costBreakdownUc.appServerUc + sim.costBreakdownUc.sttUc + sim.costBreakdownUc.ttsUc + sim.costBreakdownUc.llmUc).toBe(663_289);
      expect(LEVEL25_COST_COMPONENTS_UC.appServerSmallUc +
          LEVEL25_COST_COMPONENTS_UC.sttPerTurnUc +
          LEVEL25_COST_COMPONENTS_UC.ttsPerTurnUc +
          LEVEL25_COST_COMPONENTS_UC.openaiSmallUc).toBe(663_289);

      expect(sim.probes.firstClauseFlushedEarly).toBe(true);
      expect(sim.probes.protectedEntitiesIntact).toBe(true);
      expect(sim.probes.markdownStrippedForSpeech).toBe(true);
      expect(sim.probes.bargeInAbortedSignal).toBe(true);

      // Root @kido/ai-stream re-export parity (zero collision check)
      expect(rootPackage.VoiceSentenceChunker).toBe(VoiceSentenceChunker);
      expect(rootPackage.VoiceTurnController).toBe(VoiceTurnController);
      expect(rootPackage.VoiceLatencyBudgetTracker).toBe(VoiceLatencyBudgetTracker);
      expect(rootPackage.runVoiceStreamPipeline).toBe(runVoiceStreamPipeline);
      expect(rootPackage.simulateLevel25VoiceAssistantLatency).toBe(simulateLevel25VoiceAssistantLatency);
    });
  });
});
