/**
 * @kido/ai-stream/tinyasr - Browser Client (Single-Threaded WASM + Cache Storage)
 *
 * Lazy-loads TinyASR WASM + Silero VAD + quantized INT4 Vietnamese model on first use,
 * caches raw downloads in Cache Storage, streams mic audio at 16 kHz mono float32 via
 * AudioWorklet (with ScriptProcessorNode fallback), and requires zero COOP/COEP headers.
 */

import {
  createTinyAsrSttStream,
  gunzipIfNeeded,
  resolveTinyAsrAssetUrls,
  TinyAsrTranscriptAccumulator,
} from './event-adapter.js';
import {
  TINYASR_DEFAULT_CACHE_NAME,
  TINYASR_DEFAULT_LANG,
  type TinyAsrAssetConfig,
  type TinyAsrBridgeSttEvent,
  type TinyAsrCapabilities,
  type TinyAsrClientOptions,
  type TinyAsrDownloadProgress,
  type TinyAsrDownloadStage,
  type TinyAsrRawEvent,
  type TinyAsrStartOverrides,
  type TinyAsrStatus,
  type TinyAsrSttStreamHandle,
  type TinyAsrTranscriptSnapshot,
} from './types.js';
import {
  TINYASR_AUDIOWORKLET_SOURCE,
  TINYASR_WORKER_SOURCE,
} from './worker-script.js';

interface WorkerInboundMessage {
  type: 'ready' | 'started' | 'events' | 'stopped' | 'aborted' | 'warn' | 'error';
  events?: TinyAsrRawEvent[];
  message?: string;
}

interface BrowserAudioWindow extends Window {
  webkitAudioContext?: typeof AudioContext;
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const w = window as BrowserAudioWindow;
  return window.AudioContext ?? w.webkitAudioContext ?? null;
}

/** SSR-safe browser capability detection for TinyASR on-device WASM recognition. */
export function detectTinyAsrCapabilities(): TinyAsrCapabilities {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      supported: false,
      hasWasm: false,
      hasWorker: false,
      hasMediaDevices: false,
      hasAudioWorklet: false,
      hasCacheStorage: false,
      hasDecompressionStream: false,
      reason: 'Not running in a browser environment.',
    };
  }
  const hasWasm = typeof WebAssembly === 'object' && typeof WebAssembly.compile === 'function';
  const hasWorker = typeof Worker === 'function';
  const hasMediaDevices = typeof navigator.mediaDevices?.getUserMedia === 'function';
  const audioCtor = getAudioContextCtor();
  const hasAudioWorklet =
    audioCtor !== null && typeof AudioWorkletNode === 'function';
  const hasCacheStorage = typeof caches === 'object' && typeof caches.open === 'function';
  const hasDecompressionStream = typeof DecompressionStream === 'function';

  const supported =
    hasWasm &&
    hasWorker &&
    hasMediaDevices &&
    audioCtor !== null &&
    hasDecompressionStream;

  let reason: string | undefined;
  if (!hasWasm) reason = 'WebAssembly is unavailable in this browser.';
  else if (!hasWorker) reason = 'Web Workers are unavailable in this browser.';
  else if (!hasMediaDevices) reason = 'Microphone access (getUserMedia) requires HTTPS or localhost.';
  else if (audioCtor === null) reason = 'Web Audio API is unavailable in this browser.';
  else if (!hasDecompressionStream) reason = 'DecompressionStream("gzip") is unavailable in this browser.';

  return {
    supported,
    hasWasm,
    hasWorker,
    hasMediaDevices,
    hasAudioWorklet,
    hasCacheStorage,
    hasDecompressionStream,
    ...(reason ? { reason } : {}),
  };
}

/** Checks Cache Storage to indicate whether the primary model is already cached offline. */
export async function isTinyAsrModelCached(
  config: TinyAsrAssetConfig = {}
): Promise<boolean> {
  if (typeof window === 'undefined' || typeof caches !== 'object') return false;
  try {
    const cache = await caches.open(config.cacheName ?? TINYASR_DEFAULT_CACHE_NAME);
    const urls = resolveTinyAsrAssetUrls(config);
    for (const candidate of urls.model) {
      const hit = await cache.match(candidate);
      if (hit) return true;
    }
    return false;
  } catch (err) {
    console.warn('[TinyASR] Cache Storage check failed:', err instanceof Error ? err.message : err);
    return false;
  }
}

async function readResponseWithProgress(
  response: Response,
  stage: TinyAsrDownloadStage,
  file: string,
  fromCache: boolean,
  onProgress?: (progress: TinyAsrDownloadProgress) => void
): Promise<ArrayBuffer> {
  const headerLen = Number(response.headers.get('content-length') || '0');
  if (fromCache || !response.body || typeof response.body.getReader !== 'function') {
    const buf = await response.arrayBuffer();
    onProgress?.({
      stage,
      file,
      loadedBytes: buf.byteLength,
      totalBytes: buf.byteLength,
      percent: 100,
      fromCache,
    });
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    loaded += value.byteLength;
    const total = headerLen > 0 ? Math.max(headerLen, loaded) : 0;
    const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 50;
    onProgress?.({
      stage,
      file,
      loadedBytes: loaded,
      totalBytes: total,
      percent,
      fromCache: false,
    });
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress?.({
    stage,
    file,
    loadedBytes: loaded,
    totalBytes: loaded,
    percent: 100,
    fromCache: false,
  });
  return merged.buffer;
}

async function fetchAssetWithFallback(
  urls: readonly string[],
  cacheName: string,
  stage: TinyAsrDownloadStage,
  onProgress?: (progress: TinyAsrDownloadProgress) => void
): Promise<ArrayBuffer> {
  let cache: Cache | null = null;
  if (typeof caches === 'object' && typeof caches.open === 'function') {
    try {
      cache = await caches.open(cacheName);
    } catch (err) {
      console.warn('[TinyASR] Cache Storage unavailable:', err instanceof Error ? err.message : err);
    }
  }

  // Check cache first across all candidate URLs so offline sessions stay instant.
  if (cache) {
    for (const url of urls) {
      try {
        const hit = await cache.match(url);
        if (hit && hit.ok) {
          const file = url.split('/').pop() || url;
          return await readResponseWithProgress(hit, stage, file, true, onProgress);
        }
      } catch (err) {
        console.warn('[TinyASR] Cache read failed for', url, err instanceof Error ? err.message : err);
      }
    }
  }

  let lastError: Error | null = null;
  for (const url of urls) {
    const file = url.split('/').pop() || url;
    try {
      const response = await fetch(url);
      if (!response.ok) {
        lastError = new Error(`Failed to fetch ${url} (HTTP ${response.status})`);
        continue;
      }
      if (cache && response.status === 200) {
        try {
          await cache.put(url, response.clone());
        } catch (cacheErr) {
          console.warn(
            '[TinyASR] Cache write skipped for',
            file,
            cacheErr instanceof Error ? cacheErr.message : cacheErr
          );
        }
      }
      return await readResponseWithProgress(response, stage, file, false, onProgress);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError ?? new Error(`All candidate URLs failed for TinyASR asset (${stage}).`);
}

function downsampleBuffer(
  input: Float32Array,
  inputRate: number,
  targetRate: number
): Float32Array {
  if (inputRate === targetRate) return new Float32Array(input);
  const ratio = inputRate / targetRate;
  const outLength = Math.floor(input.length / ratio);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export class TinyAsrBrowserClient {
  private readonly options: TinyAsrClientOptions;
  private readonly accumulator: TinyAsrTranscriptAccumulator;
  private readonly sttListeners = new Set<(event: TinyAsrBridgeSttEvent) => void>();

  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private workletUrl: string | null = null;
  private mediaStream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private activeNode: AudioNode | null = null;
  private initPromise: Promise<void> | null = null;
  private status: TinyAsrStatus = 'idle';
  private activeContinuous = false;
  private stopping = false;
  private pendingStopResolve: ((snapshot: TinyAsrTranscriptSnapshot) => void) | null = null;

  constructor(options: TinyAsrClientOptions = {}) {
    this.options = options;
    this.accumulator = new TinyAsrTranscriptAccumulator({
      eouThreshold: options.eouThreshold,
    });
  }

  public getStatus(): TinyAsrStatus {
    return this.status;
  }

  public getSnapshot(): TinyAsrTranscriptSnapshot {
    return this.accumulator.getSnapshot(this.status === 'idle');
  }

  private setStatus(next: TinyAsrStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.options.onStatusChange?.(next);
  }

  private emitSttEvents(events: readonly TinyAsrBridgeSttEvent[]): void {
    for (const ev of events) {
      this.options.onSttEvent?.(ev);
      for (const listener of this.sttListeners) {
        listener(ev);
      }
    }
  }

  private handleWorkerMessage(msg: WorkerInboundMessage): void {
    if (msg.type === 'warn' && msg.message) {
      console.warn('[TinyASR]', msg.message);
      return;
    }
    if (msg.type === 'error') {
      const error = new Error(msg.message || 'TinyASR worker error');
      this.setStatus('error');
      this.options.onError?.(error);
      this.releaseMic();
      if (this.pendingStopResolve) {
        const resolve = this.pendingStopResolve;
        this.pendingStopResolve = null;
        this.stopping = false;
        resolve(this.accumulator.getSnapshot(true));
      }
      return;
    }
    if (msg.type === 'events' && msg.events) {
      const res = this.accumulator.applyEvents(msg.events);
      this.options.onTranscript?.(res.snapshot);
      this.emitSttEvents(res.sttEvents);
      if (res.eouTriggered && !this.activeContinuous && !this.stopping && this.status === 'listening') {
        void this.stop();
      }
      return;
    }
    if (msg.type === 'stopped') {
      if (msg.events && msg.events.length > 0) {
        const res = this.accumulator.applyEvents(msg.events);
        this.options.onTranscript?.(res.snapshot);
        this.emitSttEvents(res.sttEvents);
      }
      const finalized = this.accumulator.finalize();
      this.options.onTranscript?.(finalized.snapshot);
      this.emitSttEvents(finalized.sttEvents);
      this.stopping = false;
      this.setStatus('idle');
      if (this.pendingStopResolve) {
        const resolve = this.pendingStopResolve;
        this.pendingStopResolve = null;
        resolve(finalized.snapshot);
      }
    }
  }

  private async pickWasmBytes(
    cacheName: string,
    urls: ReturnType<typeof resolveTinyAsrAssetUrls>
  ): Promise<ArrayBuffer> {
    try {
      const relaxed = await fetchAssetWithFallback(
        urls.wasmRelaxed,
        cacheName,
        'wasm',
        this.options.onProgress
      );
      if (WebAssembly.validate(relaxed)) {
        return relaxed;
      }
    } catch (err) {
      console.warn(
        '[TinyASR] Relaxed SIMD WASM unavailable, falling back to standard SIMD:',
        err instanceof Error ? err.message : err
      );
    }
    return fetchAssetWithFallback(
      urls.wasmStandard,
      cacheName,
      'wasm',
      this.options.onProgress
    );
  }

  public async warmup(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    const caps = detectTinyAsrCapabilities();
    if (!caps.supported) {
      throw new Error(caps.reason || 'TinyASR is not supported in this browser.');
    }

    this.initPromise = (async () => {
      this.setStatus('downloading');
      const cacheName = this.options.cacheName ?? TINYASR_DEFAULT_CACHE_NAME;
      const urls = resolveTinyAsrAssetUrls(this.options);

      const [wasm, vadGz, modelGz, paraGz] = await Promise.all([
        this.pickWasmBytes(cacheName, urls),
        fetchAssetWithFallback(urls.vad, cacheName, 'vad', this.options.onProgress),
        fetchAssetWithFallback(urls.model, cacheName, 'model', this.options.onProgress),
        urls.para
          ? fetchAssetWithFallback(urls.para, cacheName, 'para', this.options.onProgress).catch((err) => {
              console.warn(
                '[TinyASR] Optional tinypar download failed, continuing without paragrapher:',
                err instanceof Error ? err.message : err
              );
              return null;
            })
          : Promise.resolve(null),
      ]);

      this.setStatus('loading');
      this.options.onProgress?.({
        stage: 'init',
        file: this.options.modelFile ?? 'vi.tzf.gz',
        loadedBytes: 1,
        totalBytes: 1,
        percent: 100,
        fromCache: true,
      });

      const [vad, model, para] = await Promise.all([
        gunzipIfNeeded(vadGz),
        gunzipIfNeeded(modelGz),
        paraGz ? gunzipIfNeeded(paraGz) : Promise.resolve(null),
      ]);

      const workerBlob = new Blob([TINYASR_WORKER_SOURCE], {
        type: 'text/javascript',
      });
      this.workerUrl = URL.createObjectURL(workerBlob);
      const worker = new Worker(this.workerUrl);
      this.worker = worker;

      await new Promise<void>((resolve, reject) => {
        const onInitMessage = (ev: MessageEvent<WorkerInboundMessage>) => {
          if (ev.data?.type === 'ready') {
            worker.removeEventListener('message', onInitMessage);
            worker.removeEventListener('error', onInitError);
            resolve();
          } else if (ev.data?.type === 'error') {
            worker.removeEventListener('message', onInitMessage);
            worker.removeEventListener('error', onInitError);
            reject(new Error(ev.data.message || 'TinyASR init failed'));
          } else if (ev.data?.type === 'warn' && ev.data.message) {
            console.warn('[TinyASR]', ev.data.message);
          }
        };
        const onInitError = (ev: ErrorEvent) => {
          worker.removeEventListener('message', onInitMessage);
          worker.removeEventListener('error', onInitError);
          reject(new Error(ev.message || 'TinyASR worker failed to start'));
        };
        worker.addEventListener('message', onInitMessage);
        worker.addEventListener('error', onInitError);

        const transfer: Transferable[] = [wasm, vad, model];
        if (para) transfer.push(para);
        worker.postMessage({ type: 'init', wasm, vad, model, para }, transfer);
      });

      worker.onmessage = (ev: MessageEvent<WorkerInboundMessage>) => {
        this.handleWorkerMessage(ev.data);
      };
      worker.onerror = (ev: ErrorEvent) => {
        this.handleWorkerMessage({
          type: 'error',
          message: ev.message || 'TinyASR worker runtime error',
        });
      };
      this.setStatus('idle');
    })().catch((err) => {
      this.initPromise = null;
      this.terminateWorker();
      this.setStatus('error');
      const error = err instanceof Error ? err : new Error(String(err));
      this.options.onError?.(error);
      throw error;
    });

    return this.initPromise;
  }

  public async start(overrides: TinyAsrStartOverrides = {}): Promise<void> {
    await this.warmup();
    if (!this.worker) throw new Error('TinyASR worker is not ready.');

    this.releaseMic();
    this.accumulator.reset();
    this.stopping = false;
    this.activeContinuous = overrides.continuous ?? this.options.continuous ?? false;

    const lang = overrides.lang ?? this.options.lang ?? TINYASR_DEFAULT_LANG;
    const beam = this.options.beam ?? 1;
    const contextBias = overrides.contextBias ?? this.options.contextBias;

    await new Promise<void>((resolve, reject) => {
      const worker = this.worker;
      if (!worker) {
        reject(new Error('TinyASR worker missing'));
        return;
      }
      const onStart = (ev: MessageEvent<WorkerInboundMessage>) => {
        if (ev.data?.type === 'started') {
          worker.removeEventListener('message', onStart);
          resolve();
        } else if (ev.data?.type === 'error') {
          worker.removeEventListener('message', onStart);
          reject(new Error(ev.data.message || 'Failed to start TinyASR session'));
        }
      };
      worker.addEventListener('message', onStart);
      worker.postMessage({ type: 'start', lang, beam, contextBias });
    });

    const audioConstraints: MediaTrackConstraints | boolean = this.options.rawMicAudio
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : true;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    this.mediaStream = stream;

    const AudioCtx = getAudioContextCtor();
    if (!AudioCtx) {
      this.releaseMic();
      throw new Error('Web Audio API unavailable.');
    }
    const ctx = new AudioCtx();
    this.audioContext = ctx;
    const source = ctx.createMediaStreamSource(stream);

    if (typeof AudioWorkletNode === 'function' && ctx.audioWorklet) {
      if (!this.workletUrl) {
        this.workletUrl = URL.createObjectURL(
          new Blob([TINYASR_AUDIOWORKLET_SOURCE], { type: 'text/javascript' })
        );
      }
      await ctx.audioWorklet.addModule(this.workletUrl);
      const workletNode = new AudioWorkletNode(ctx, 'tinyasr-resampler');
      workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (!this.worker || this.stopping) return;
        const pcm = ev.data;
        this.worker.postMessage({ type: 'audio', pcm }, [pcm.buffer]);
      };
      source.connect(workletNode);
      this.activeNode = workletNode;
    } else {
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (ev: AudioProcessingEvent) => {
        if (!this.worker || this.stopping) return;
        const mono = ev.inputBuffer.getChannelData(0);
        const resampled = downsampleBuffer(mono, ctx.sampleRate, 16000);
        this.worker.postMessage({ type: 'audio', pcm: resampled }, [resampled.buffer]);
      };
      source.connect(proc);
      proc.connect(ctx.destination);
      this.activeNode = proc;
    }

    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    this.setStatus('listening');
  }

  public async stop(): Promise<TinyAsrTranscriptSnapshot> {
    if (this.stopping && this.pendingStopResolve) {
      return new Promise<TinyAsrTranscriptSnapshot>((resolve) => {
        const prev = this.pendingStopResolve;
        this.pendingStopResolve = (snap) => {
          prev?.(snap);
          resolve(snap);
        };
      });
    }

    this.releaseMic();
    if (!this.worker) {
      this.setStatus('idle');
      return this.accumulator.getSnapshot(true);
    }

    this.stopping = true;
    this.setStatus('finalizing');
    return new Promise<TinyAsrTranscriptSnapshot>((resolve) => {
      this.pendingStopResolve = resolve;
      this.worker?.postMessage({ type: 'finish' });
    });
  }

  public abort(): void {
    this.releaseMic();
    this.stopping = false;
    if (this.pendingStopResolve) {
      const resolve = this.pendingStopResolve;
      this.pendingStopResolve = null;
      resolve(this.accumulator.getSnapshot(true));
    }
    this.worker?.postMessage({ type: 'abort' });
    if (this.status !== 'idle') {
      this.setStatus('idle');
    }
  }

  /** Returns an `AsyncIterable` compatible with `runVoiceStreamPipeline({ sttStream })`. */
  public asSttStream(): TinyAsrSttStreamHandle {
    return createTinyAsrSttStream((push) => {
      this.sttListeners.add(push);
      return () => {
        this.sttListeners.delete(push);
      };
    });
  }

  private releaseMic(): void {
    if (this.activeNode) {
      try {
        this.activeNode.disconnect();
      } catch (err) {
        console.warn('[TinyASR] Audio node disconnect warning:', err instanceof Error ? err.message : err);
      }
      this.activeNode = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }
    if (this.audioContext) {
      const ctx = this.audioContext;
      this.audioContext = null;
      void ctx.close().catch((err) => {
        console.warn('[TinyASR] AudioContext close warning:', err instanceof Error ? err.message : err);
      });
    }
  }

  private terminateWorker(): void {
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'dispose' });
      } catch (err) {
        console.warn('[TinyASR] Worker dispose warning:', err instanceof Error ? err.message : err);
      }
      this.worker.terminate();
      this.worker = null;
    }
    if (this.workerUrl) {
      URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = null;
    }
  }

  public dispose(): void {
    this.abort();
    this.terminateWorker();
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
    this.sttListeners.clear();
    this.initPromise = null;
  }
}
