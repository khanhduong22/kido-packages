import { describe, expect, it } from 'bun:test';
import { gzipSync } from 'node:zlib';
import {
  createTinyAsrSttStream,
  detectTinyAsrCapabilities,
  formatTinyAsrWords,
  gunzipIfNeeded,
  isTinyAsrModelCached,
  joinTranscriptSegments,
  resolveTinyAsrAssetUrls,
  TINYASR_DEFAULT_MODEL_FALLBACK_BASES,
  TINYASR_DEFAULT_WASM_FALLBACK_BASES,
  TinyAsrTranscriptAccumulator,
} from '../src/tinyasr/index.js';
import { runVoiceStreamPipeline, VoiceTurnController } from '../src/voice-pipeline/index.js';

describe('@kido/ai-stream/tinyasr', () => {
  it('formats Vietnamese words honoring join flags and tinypar paragraph breaks', () => {
    const out = formatTinyAsrWords([
      { text: 'Đêm', start: 0, end: 0.2 },
      { text: 'qua', start: 0.2, end: 0.4 },
      { text: 'tôi', start: 0.4, end: 0.6 },
      { text: 'mơ', start: 0.6, end: 0.8 },
      { text: ',', start: 0.8, end: 0.85, join: true },
      { text: 'nước', start: 0.9, end: 1.1 },
      { text: 'dâng.', start: 1.1, end: 1.4 },
      { text: '\n\n', start: 1.4, end: 1.4, join: true },
      { text: 'Mọi', start: 1.5, end: 1.7 },
      { text: 'người', start: 1.7, end: 1.9 },
      { text: 'bình', start: 1.9, end: 2.1 },
      { text: 'tĩnh.', start: 2.1, end: 2.4 },
    ]);
    expect(out).toBe('Đêm qua tôi mơ, nước dâng.\n\nMọi người bình tĩnh.');
    expect(joinTranscriptSegments('Xin chào\n\n', 'bạn')).toBe('Xin chào\n\nbạn');
    expect(joinTranscriptSegments('Xin chào', ', bạn', true)).toBe('Xin chào, bạn');
  });

  it('tracks partial -> commit -> replace -> eou transitions accurately', () => {
    const acc = new TinyAsrTranscriptAccumulator({ eouThreshold: 0.6 });

    const p1 = acc.applyEvents(
      [
        {
          type: 'partial',
          open: [{ text: 'Cho', start: 0.1, end: 0.3 }],
          tail: [{ text: 'mình', start: 0.3, end: 0.5 }],
        },
      ],
      100
    );
    expect(p1.snapshot.fullText).toBe('Cho mình');
    expect(p1.snapshot.isFinal).toBe(false);
    expect(p1.eouTriggered).toBe(false);
    expect(p1.sttEvents[0]).toMatchObject({
      text: 'Cho mình',
      isFinal: false,
      vadSpeechDetected: true,
    });

    const c1 = acc.applyEvents(
      [
        {
          type: 'commit',
          words: [
            { text: 'Cho', start: 0.1, end: 0.3 },
            { text: 'mình', start: 0.3, end: 0.5 },
            { text: 'hỏi', start: 0.5, end: 0.7 },
          ],
        },
        { type: 'eou', at: 1.5, p: 0.42 },
      ],
      200
    );
    expect(c1.snapshot.committedText).toBe('Cho mình hỏi');
    expect(c1.eouTriggered).toBe(false);
    expect(c1.snapshot.eouProbability).toBeCloseTo(0.42, 2);

    const eou = acc.applyEvents([{ type: 'eou', at: 2.0, p: 0.88 }], 300);
    expect(eou.eouTriggered).toBe(true);
    expect(eou.sttEvents[0]).toMatchObject({
      text: 'Cho mình hỏi',
      isFinal: true,
      speechFinal: true,
      confidence: 0.88,
    });

    const replaced = acc.applyEvents(
      [
        {
          type: 'replace',
          words: [
            { text: 'Cho', start: 0.1, end: 0.3 },
            { text: 'mình', start: 0.3, end: 0.5 },
            { text: 'hỏi.', start: 0.5, end: 0.7 },
            { text: '\n\n', start: 0.7, end: 0.7, join: true },
            { text: 'Cảm', start: 0.9, end: 1.1 },
            { text: 'ơn!', start: 1.1, end: 1.3 },
          ],
        },
      ],
      400
    );
    expect(replaced.snapshot.committedText).toBe('Cho mình hỏi.\n\nCảm ơn!');
    expect(replaced.snapshot.interimText).toBe('');
    expect(replaced.sttEvents[0]?.speechFinal).toBe(true);
  });

  it('bridges directly into VoiceTurnController & runVoiceStreamPipeline', async () => {
    const acc = new TinyAsrTranscriptAccumulator({ eouThreshold: 0.55 });
    const bridge = createTinyAsrSttStream();

    const r1 = acc.applyEvents(
      [{ type: 'partial', open: [{ text: 'Tư vấn', start: 0, end: 0.4 }], tail: [] }],
      10
    );
    r1.sttEvents.forEach((e) => bridge.push(e));
    const r2 = acc.applyEvents(
      [
        {
          type: 'commit',
          words: [
            { text: 'Tư', start: 0, end: 0.2 },
            { text: 'vấn', start: 0.2, end: 0.4 },
            { text: 'màu', start: 0.4, end: 0.6 },
            { text: 'nước', start: 0.6, end: 0.9 },
          ],
        },
        { type: 'eou', at: 1.2, p: 0.91 },
      ],
      20
    );
    r2.sttEvents.forEach((e) => bridge.push(e));
    bridge.close();

    const events: string[] = [];
    let finalTranscript = '';
    const turnController = new VoiceTurnController();
    for await (const ev of runVoiceStreamPipeline({
      sttStream: bridge.stream,
      turnController,
      llmStream: async function* () {
        yield 'Bạn thử màu ';
        yield 'gouache nha.';
      },
      ttsSynthesize: async () => ({
        bytes: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/mpeg',
      }),
    })) {
      events.push(ev.type);
      if (ev.type === 'stt_final') finalTranscript = ev.text;
    }

    expect(finalTranscript).toBe('Tư vấn màu nước');
    expect(events).toContain('stt_interim');
    expect(events).toContain('stt_final');
    expect(events).toContain('tts_audio');
    expect(events).toContain('turn_complete');
  });

  it('resolves ordered self-hosted CDN URLs with pinned upstream fallbacks', () => {
    const resolved = resolveTinyAsrAssetUrls({
      assetBaseUrl: 'https://kido-limart.b-cdn.net/asr/v1/',
      fallbackAssetBaseUrls: ['/asr/v1/'],
      paraFile: 'tinypar.tpar.gz',
    });

    expect(resolved.wasmRelaxed[0]).toBe(
      'https://kido-limart.b-cdn.net/asr/v1/tinyasr-relaxed.wasm'
    );
    expect(resolved.wasmRelaxed[1]).toBe('/asr/v1/tinyasr-relaxed.wasm');
    expect(resolved.wasmRelaxed).toContain(
      `${TINYASR_DEFAULT_WASM_FALLBACK_BASES[0]}/tinyasr-relaxed.wasm`
    );
    expect(resolved.model[0]).toBe('https://kido-limart.b-cdn.net/asr/v1/vi.tzf.gz');
    expect(resolved.model).toContain(
      `${TINYASR_DEFAULT_MODEL_FALLBACK_BASES[0]}/vi.tzf.gz`
    );
    expect(resolved.para?.[0]).toBe('https://kido-limart.b-cdn.net/asr/v1/tinypar.tpar.gz');

    const withoutPara = resolveTinyAsrAssetUrls({});
    expect(withoutPara.para).toBeNull();
  });

  it('decompresses gzip payloads and passes through raw bytes untouched', async () => {
    const raw = new TextEncoder().encode('tinyasr-test-payload-việt-nam');
    const rawBuf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const passthrough = await gunzipIfNeeded(rawBuf);
    expect(new TextDecoder().decode(passthrough)).toBe('tinyasr-test-payload-việt-nam');

    const gz = gzipSync(raw);
    const gzBuf = gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength);
    const unpacked = await gunzipIfNeeded(gzBuf);
    expect(new TextDecoder().decode(unpacked)).toBe('tinyasr-test-payload-việt-nam');
  });

  it('handles SSR environments cleanly without throwing', async () => {
    const caps = detectTinyAsrCapabilities();
    expect(caps.supported).toBe(false);
    expect(caps.reason).toBeDefined();
    expect(await isTinyAsrModelCached()).toBe(false);
  });
});
