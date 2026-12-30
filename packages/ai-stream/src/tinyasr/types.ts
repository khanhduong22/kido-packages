/**
 * @kido/ai-stream/tinyasr - Types & Contracts
 *
 * Zero-dependency browser types for quantized INT4 on-device speech recognition
 * powered by dkaraush/tinyasr (Apache-2.0, TelegramMessenger/TinyASR).
 * Single-threaded WASM build requires zero COOP/COEP headers.
 */

export interface TinyAsrWord {
  text: string;
  start: number;
  end: number;
  join?: boolean;
}

export type TinyAsrRawEvent =
  | { type: 'commit'; words: TinyAsrWord[] }
  | { type: 'replace'; words: TinyAsrWord[] }
  | { type: 'partial'; open: TinyAsrWord[]; tail: TinyAsrWord[] }
  | { type: 'eou'; at: number; p: number };

export interface TinyAsrContextBias {
  title?: string;
  description?: string;
  caption?: string;
  score?: number;
}

export type TinyAsrDownloadStage = 'wasm' | 'vad' | 'model' | 'para' | 'init';

export interface TinyAsrDownloadProgress {
  stage: TinyAsrDownloadStage;
  file: string;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  fromCache: boolean;
}

export type TinyAsrStatus =
  | 'idle'
  | 'downloading'
  | 'loading'
  | 'listening'
  | 'finalizing'
  | 'error';

export interface TinyAsrTranscriptSnapshot {
  committedText: string;
  interimText: string;
  fullText: string;
  isFinal: boolean;
  eouProbability?: number;
}

/**
 * Structural match for `SttTranscriptEvent` in `@kido/ai-stream/voice-pipeline`,
 * declared locally so this slice has zero sibling runtime imports.
 */
export interface TinyAsrBridgeSttEvent {
  text: string;
  isFinal: boolean;
  speechFinal?: boolean;
  vadSpeechDetected?: boolean;
  confidence?: number;
  timestampMs?: number;
}

export interface TinyAsrAssetConfig {
  /** Primary self-hosted CDN base URL (e.g. `https://kido-limart.b-cdn.net/asr/v1`). */
  assetBaseUrl?: string;
  /** Ordered fallback base URLs tried if primary fails or is not yet deployed. */
  fallbackAssetBaseUrls?: string[];
  /** Single ISO language code recognized per session (default: `'vi'`). */
  lang?: string;
  /** Quantized INT4 model filename (default: `'vi.tzf.gz'`). */
  modelFile?: string;
  /** Silero VAD filename (default: `'silero_vad.onnx.gz'`). */
  vadFile?: string;
  /** Optional paragraph formatter model (`'tinypar.tpar.gz'`). Default: `null`. */
  paraFile?: string | null;
  /** Full-context beam width (`1` greedy fastest in WASM, `0` library default 4). */
  beam?: number;
  /** Browser Cache Storage bucket name (default: `'kido-tinyasr-v1'`). */
  cacheName?: string;
}

export interface TinyAsrResolvedAssetUrls {
  wasmRelaxed: string[];
  wasmStandard: string[];
  vad: string[];
  model: string[];
  para: string[] | null;
}

export interface TinyAsrClientOptions extends TinyAsrAssetConfig {
  /** Keep streaming across pauses until `stop()` is called (default: `false`). */
  continuous?: boolean;
  /** End-of-turn probability threshold for auto-stop in non-continuous mode (default: `0.55`). */
  eouThreshold?: number;
  /** Domain vocabulary biasing passed to `tinyasr_session_set_context`. */
  contextBias?: TinyAsrContextBias;
  /** Disable browser echoCancellation/noiseSuppression/autoGainControl (default: `false`). */
  rawMicAudio?: boolean;
  onProgress?: (progress: TinyAsrDownloadProgress) => void;
  onStatusChange?: (status: TinyAsrStatus) => void;
  onTranscript?: (snapshot: TinyAsrTranscriptSnapshot) => void;
  onSttEvent?: (event: TinyAsrBridgeSttEvent) => void;
  onError?: (error: Error) => void;
}

export interface TinyAsrCapabilities {
  supported: boolean;
  hasWasm: boolean;
  hasWorker: boolean;
  hasMediaDevices: boolean;
  hasAudioWorklet: boolean;
  hasCacheStorage: boolean;
  hasDecompressionStream: boolean;
  reason?: string;
}

export interface TinyAsrStartOverrides {
  lang?: string;
  continuous?: boolean;
  contextBias?: TinyAsrContextBias;
}

export interface TinyAsrAccumulatorResult {
  snapshot: TinyAsrTranscriptSnapshot;
  sttEvents: TinyAsrBridgeSttEvent[];
  eouTriggered: boolean;
}

export interface TinyAsrSttStreamHandle {
  stream: AsyncIterable<TinyAsrBridgeSttEvent>;
  push: (event: TinyAsrBridgeSttEvent) => void;
  close: () => void;
}

export const TINYASR_PINNED_COMMIT = 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84';
export const TINYASR_DEFAULT_LANG = 'vi';
export const TINYASR_DEFAULT_MODEL_FILE = 'vi.tzf.gz';
export const TINYASR_DEFAULT_VAD_FILE = 'silero_vad.onnx.gz';
export const TINYASR_DEFAULT_PARA_FILE = 'tinypar.tpar.gz';
export const TINYASR_DEFAULT_CACHE_NAME = 'kido-tinyasr-v1';
export const TINYASR_DEFAULT_WASM_FALLBACK_BASES = [
  `https://raw.githubusercontent.com/dkaraush/tinyasr/${TINYASR_PINNED_COMMIT}/web`,
  'https://dkaraush.github.io/tinyasr/web',
] as const;
export const TINYASR_DEFAULT_MODEL_FALLBACK_BASES = [
  'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models',
  'https://dkaraush.github.io/tinyasr/models',
] as const;
