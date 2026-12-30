/**
 * @kido/ai-stream/tinyasr - Pure Event Adapter & Asset Resolver
 *
 * Deterministic, runtime-agnostic helpers testable in Bun/Node without browser globals.
 * Exact word-joining semantics match dkaraush/tinyasr `web/index.html`.
 */

import {
  TINYASR_DEFAULT_MODEL_FALLBACK_BASES,
  TINYASR_DEFAULT_MODEL_FILE,
  TINYASR_DEFAULT_VAD_FILE,
  TINYASR_DEFAULT_WASM_FALLBACK_BASES,
  type TinyAsrAccumulatorResult,
  type TinyAsrAssetConfig,
  type TinyAsrBridgeSttEvent,
  type TinyAsrRawEvent,
  type TinyAsrResolvedAssetUrls,
  type TinyAsrSttStreamHandle,
  type TinyAsrTranscriptSnapshot,
  type TinyAsrWord,
} from './types.js';

function isLineBreakToken(word: TinyAsrWord | undefined): boolean {
  return word?.text === '\n' || word?.text === '\n\n';
}

/** Formats TinyASR timed words into text, honoring `join: true` and `\n`/`\n\n` breaks. */
export function formatTinyAsrWords(words: readonly TinyAsrWord[]): string {
  let out = '';
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!word) continue;
    if (isLineBreakToken(word)) {
      out += word.text;
      continue;
    }
    const prev = i > 0 ? words[i - 1] : undefined;
    const needsSpace = i > 0 && !isLineBreakToken(prev) && !word.join;
    out += needsSpace ? ` ${word.text}` : word.text;
  }
  return out;
}

/** Joins two rendered transcript segments without duplicating spaces around line breaks. */
export function joinTranscriptSegments(
  base: string,
  addition: string,
  firstAdditionJoin = false
): string {
  if (!base) return addition;
  if (!addition) return base;
  if (
    firstAdditionJoin ||
    base.endsWith('\n') ||
    base.endsWith(' ') ||
    addition.startsWith('\n') ||
    addition.startsWith(' ')
  ) {
    return `${base}${addition}`;
  }
  return `${base} ${addition}`;
}

/**
 * Stateful accumulator turning raw TinyASR JSON events (`commit`, `replace`, `partial`, `eou`)
 * into UI snapshots and `VoiceTurnController`-compatible `SttTranscriptEvent` frames.
 */
export class TinyAsrTranscriptAccumulator {
  private readonly eouThreshold: number;
  private committedWords: TinyAsrWord[] = [];
  private openWords: TinyAsrWord[] = [];
  private tailWords: TinyAsrWord[] = [];
  private lastEouProbability: number | undefined;

  constructor(options: { eouThreshold?: number } = {}) {
    this.eouThreshold = options.eouThreshold ?? 0.55;
  }

  public reset(): void {
    this.committedWords = [];
    this.openWords = [];
    this.tailWords = [];
    this.lastEouProbability = undefined;
  }

  public getSnapshot(isFinal = false): TinyAsrTranscriptSnapshot {
    const committedText = formatTinyAsrWords(this.committedWords);
    const openText = formatTinyAsrWords(this.openWords);
    const tailText = formatTinyAsrWords(this.tailWords);
    const interimText = joinTranscriptSegments(
      openText,
      tailText,
      Boolean(this.tailWords[0]?.join)
    );
    const fullText = joinTranscriptSegments(
      committedText,
      interimText,
      Boolean((this.openWords[0] ?? this.tailWords[0])?.join)
    );
    return {
      committedText,
      interimText,
      fullText,
      isFinal,
      ...(this.lastEouProbability !== undefined
        ? { eouProbability: this.lastEouProbability }
        : {}),
    };
  }

  public applyEvents(
    events: readonly TinyAsrRawEvent[],
    nowMs: number = Date.now()
  ): TinyAsrAccumulatorResult {
    const sttEvents: TinyAsrBridgeSttEvent[] = [];
    let eouTriggered = false;
    let sawFinalizingEvent = false;

    for (const ev of events) {
      switch (ev.type) {
        case 'commit': {
          this.committedWords.push(...ev.words);
          this.openWords = [];
          this.tailWords = [];
          sawFinalizingEvent = true;
          const committedText = formatTinyAsrWords(this.committedWords);
          if (committedText.trim()) {
            sttEvents.push({
              text: committedText,
              isFinal: true,
              vadSpeechDetected: true,
              timestampMs: nowMs,
            });
          }
          break;
        }
        case 'replace': {
          this.committedWords = [...ev.words];
          this.openWords = [];
          this.tailWords = [];
          sawFinalizingEvent = true;
          const replacedText = formatTinyAsrWords(this.committedWords);
          if (replacedText.trim()) {
            sttEvents.push({
              text: replacedText,
              isFinal: true,
              speechFinal: true,
              vadSpeechDetected: true,
              timestampMs: nowMs,
            });
          }
          break;
        }
        case 'partial': {
          this.openWords = [...ev.open];
          this.tailWords = [...ev.tail];
          const snap = this.getSnapshot(false);
          if (snap.fullText.trim()) {
            sttEvents.push({
              text: snap.fullText,
              isFinal: false,
              vadSpeechDetected: true,
              timestampMs: nowMs,
            });
          }
          break;
        }
        case 'eou': {
          this.lastEouProbability = ev.p;
          const snap = this.getSnapshot(false);
          const hasSpeech = snap.fullText.trim().length > 0;
          if (hasSpeech && ev.p >= this.eouThreshold) {
            eouTriggered = true;
            sawFinalizingEvent = true;
            sttEvents.push({
              text: snap.fullText,
              isFinal: true,
              speechFinal: true,
              confidence: ev.p,
              timestampMs: nowMs,
            });
          }
          break;
        }
      }
    }

    return {
      snapshot: this.getSnapshot(sawFinalizingEvent),
      sttEvents,
      eouTriggered,
    };
  }

  public finalize(nowMs: number = Date.now()): TinyAsrAccumulatorResult {
    const snap = this.getSnapshot(true);
    const sttEvents: TinyAsrBridgeSttEvent[] = snap.fullText.trim()
      ? [
          {
            text: snap.fullText,
            isFinal: true,
            speechFinal: true,
            ...(this.lastEouProbability !== undefined
              ? { confidence: this.lastEouProbability }
              : {}),
            timestampMs: nowMs,
          },
        ]
      : [];
    return {
      snapshot: snap,
      sttEvents,
      eouTriggered: false,
    };
  }
}

/**
 * Push-based async iterable bridge turning TinyASR events into an
 * `AsyncIterable<SttTranscriptEvent>` directly consumable by `runVoiceStreamPipeline()`.
 */
export function createTinyAsrSttStream(
  subscribe?: (
    push: (event: TinyAsrBridgeSttEvent) => void,
    close: () => void
  ) => (() => void) | void
): TinyAsrSttStreamHandle {
  const queue: TinyAsrBridgeSttEvent[] = [];
  let closed = false;
  let wake: (() => void) | null = null;
  let unsubscribe: (() => void) | void;

  const notify = (): void => {
    const fn = wake;
    wake = null;
    fn?.();
  };

  const push = (event: TinyAsrBridgeSttEvent): void => {
    if (closed) return;
    queue.push(event);
    notify();
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    notify();
    if (typeof unsubscribe === 'function') {
      const cleanup = unsubscribe;
      unsubscribe = undefined;
      cleanup();
    }
  };

  if (subscribe) {
    unsubscribe = subscribe(push, close);
  }

  const stream: AsyncIterable<TinyAsrBridgeSttEvent> = {
    [Symbol.asyncIterator](): AsyncIterator<TinyAsrBridgeSttEvent> {
      return {
        async next(): Promise<IteratorResult<TinyAsrBridgeSttEvent>> {
          while (queue.length === 0 && !closed) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          const item = queue.shift();
          if (item !== undefined) {
            return { value: item, done: false };
          }
          return { value: undefined, done: true };
        },
        async return(): Promise<IteratorResult<TinyAsrBridgeSttEvent>> {
          close();
          return { value: undefined, done: true };
        },
      };
    },
  };

  return { stream, push, close };
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function dedupeUrls(urls: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of urls) {
    if (!raw) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

/** Resolves ordered candidate URLs per asset (primary CDN -> configured fallbacks -> pinned upstream). */
export function resolveTinyAsrAssetUrls(
  config: TinyAsrAssetConfig = {}
): TinyAsrResolvedAssetUrls {
  const modelFile = config.modelFile ?? TINYASR_DEFAULT_MODEL_FILE;
  const vadFile = config.vadFile ?? TINYASR_DEFAULT_VAD_FILE;
  const paraFile = config.paraFile ?? null;

  const customBases = [
    ...(config.assetBaseUrl ? [normalizeBaseUrl(config.assetBaseUrl)] : []),
    ...(config.fallbackAssetBaseUrls ?? []).map(normalizeBaseUrl),
  ];

  const wasmBases = dedupeUrls([
    ...customBases,
    ...TINYASR_DEFAULT_WASM_FALLBACK_BASES,
  ]);
  const modelBases = dedupeUrls([
    ...customBases,
    ...TINYASR_DEFAULT_MODEL_FALLBACK_BASES,
  ]);

  return {
    wasmRelaxed: wasmBases.map((b) => `${b}/tinyasr-relaxed.wasm`),
    wasmStandard: wasmBases.map((b) => `${b}/tinyasr.wasm`),
    vad: modelBases.map((b) => `${b}/${vadFile}`),
    model: modelBases.map((b) => `${b}/${modelFile}`),
    para: paraFile ? modelBases.map((b) => `${b}/${paraFile}`) : null,
  };
}

/** Decompresses gzip payloads via `DecompressionStream`, passing through already-unpacked bytes. */
export async function gunzipIfNeeded(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  const header = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
  if (header.length < 2 || header[0] !== 0x1f || header[1] !== 0x8b) {
    return buffer;
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Browser lacks DecompressionStream("gzip") required for TinyASR models.');
  }
  const decompressedStream = new Blob([buffer])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  return new Response(decompressedStream).arrayBuffer();
}
