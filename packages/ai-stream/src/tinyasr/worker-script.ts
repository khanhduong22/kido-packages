/**
 * @kido/ai-stream/tinyasr - Embedded Single-Threaded WASM Worker & AudioWorklet Sources
 *
 * Self-contained Blob-URL scripts so downstream Next.js / Vite apps require zero bundler
 * worker configuration and zero COOP/COEP headers.
 */

export const TINYASR_WORKER_SOURCE = `
"use strict";
let wasmExports = null;
let wasmMemory = null;
let modelPtr = 0;
let sessionPtr = 0;
let encoder = new TextEncoder();
let decoder = new TextDecoder();

function memBytes() {
  return new Uint8Array(wasmMemory.buffer);
}

function readCStr(ptr) {
  if (!ptr) return "";
  const m = memBytes();
  let end = ptr;
  while (end < m.length && m[end] !== 0) end++;
  return decoder.decode(m.subarray(ptr, end));
}

function allocBytes(bytes) {
  const ptr = wasmExports.tinyasr_alloc(bytes.length || 1);
  if (bytes.length > 0) memBytes().set(bytes, ptr);
  return [ptr, bytes.length];
}

function allocCStr(str) {
  if (!str) return [0, 0];
  return allocBytes(encoder.encode(str + "\\0"));
}

function freePair(pair) {
  if (pair && pair[0]) {
    wasmExports.tinyasr_dealloc(pair[0], pair[1] || 1);
  }
}

function withFloat32(samples, fn) {
  const byteLen = samples.length * 4;
  const ptr = wasmExports.tinyasr_alloc(byteLen || 4);
  new Float32Array(wasmMemory.buffer, ptr, samples.length).set(samples);
  try {
    return fn(ptr);
  } finally {
    wasmExports.tinyasr_dealloc(ptr, byteLen || 4);
  }
}

function freeSession() {
  if (sessionPtr && wasmExports) {
    wasmExports.tinyasr_session_free(sessionPtr);
    sessionPtr = 0;
  }
}

function freeModel() {
  freeSession();
  if (modelPtr && wasmExports) {
    wasmExports.tinyasr_free(modelPtr);
    modelPtr = 0;
  }
}

function parseEvents(ptr) {
  if (!ptr) return [];
  const raw = readCStr(ptr);
  if (!raw) return [];
  return JSON.parse(raw);
}

self.onmessage = async function (ev) {
  const m = ev.data || {};
  try {
    if (m.type === "init") {
      const now = function () { return performance.now() / 1000; };
      const compiled = await WebAssembly.compile(m.wasm);
      const instance = await WebAssembly.instantiate(compiled, { env: { now: now } });
      wasmExports = instance.exports;
      wasmMemory = wasmExports.memory;

      const asrPair = allocBytes(new Uint8Array(m.model));
      const vadPair = allocBytes(new Uint8Array(m.vad));
      const errPtr = wasmExports.tinyasr_alloc(512);
      memBytes()[errPtr] = 0;
      const loaded = wasmExports.tinyasr_load(asrPair[0], asrPair[1], vadPair[0], vadPair[1], errPtr, 512);
      freePair(asrPair);
      freePair(vadPair);
      const errMsg = readCStr(errPtr);
      wasmExports.tinyasr_dealloc(errPtr, 512);
      if (!loaded) {
        throw new Error(errMsg || "tinyasr_load failed");
      }
      modelPtr = loaded;

      if (m.para) {
        const paraPair = allocBytes(new Uint8Array(m.para));
        const pErrPtr = wasmExports.tinyasr_alloc(256);
        memBytes()[pErrPtr] = 0;
        const ok = wasmExports.tinyasr_set_para(modelPtr, paraPair[0], paraPair[1], pErrPtr, 256);
        freePair(paraPair);
        const pErrMsg = readCStr(pErrPtr);
        wasmExports.tinyasr_dealloc(pErrPtr, 256);
        if (!ok && pErrMsg) {
          self.postMessage({ type: "warn", message: "tinypar skipped: " + pErrMsg });
        }
      }
      self.postMessage({ type: "ready" });
    } else if (m.type === "start") {
      if (!modelPtr) throw new Error("TinyASR model is not loaded");
      freeSession();
      const langPair = allocCStr(m.lang || "vi");
      const errPtr = wasmExports.tinyasr_alloc(512);
      memBytes()[errPtr] = 0;
      const beam = typeof m.beam === "number" ? m.beam : 1;
      const created = wasmExports.tinyasr_session_new(
        modelPtr,
        langPair[0],
        wasmExports.tinyasr_clock(),
        beam,
        0,
        errPtr,
        512
      );
      freePair(langPair);
      const errMsg = readCStr(errPtr);
      wasmExports.tinyasr_dealloc(errPtr, 512);
      if (!created) {
        throw new Error(errMsg || "tinyasr_session_new failed");
      }
      sessionPtr = created;

      if (m.contextBias && typeof wasmExports.tinyasr_session_set_context === "function") {
        const tPair = allocCStr(m.contextBias.title || "");
        const dPair = allocCStr(m.contextBias.description || "");
        const cPair = allocCStr(m.contextBias.caption || "");
        const score = typeof m.contextBias.score === "number" ? m.contextBias.score : 0;
        wasmExports.tinyasr_session_set_context(sessionPtr, tPair[0], dPair[0], cPair[0], score);
        freePair(tPair);
        freePair(dPair);
        freePair(cPair);
      }
      self.postMessage({ type: "started" });
    } else if (m.type === "audio") {
      if (!sessionPtr || !m.pcm || m.pcm.length === 0) return;
      const events = withFloat32(m.pcm, function (ptr) {
        return parseEvents(wasmExports.tinyasr_session_push(sessionPtr, ptr, m.pcm.length));
      });
      if (events.length > 0) {
        self.postMessage({ type: "events", events: events });
      }
    } else if (m.type === "finish") {
      let events = [];
      if (sessionPtr) {
        events = parseEvents(wasmExports.tinyasr_session_finish(sessionPtr));
        freeSession();
      }
      self.postMessage({ type: "stopped", events: events });
    } else if (m.type === "abort") {
      freeSession();
      self.postMessage({ type: "aborted" });
    } else if (m.type === "dispose") {
      freeModel();
      self.close();
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
`;

/**
 * Resamples native AudioContext input (e.g. 48 kHz / 44.1 kHz) down to 16 kHz mono float32
 * using a 3-tap low-pass average + linear interpolation, emitting 640-sample (40 ms) chunks.
 */
export const TINYASR_AUDIOWORKLET_SOURCE = `
class TinyAsrResamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.t = 0;
    this.prevRaw = 0;
    this.prevFiltered = 0;
    this.buffer = [];
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    const ratio = this.ratio;
    const len = channel.length;
    const filtered = new Float32Array(len);
    for (let j = 0; j < len; j++) {
      const a = j > 0 ? channel[j - 1] : this.prevRaw;
      const b = channel[j];
      const d = j + 1 < len ? channel[j + 1] : channel[j];
      filtered[j] = ratio >= 2 ? (a + b + d) / 3 : b;
    }
    let t = this.t;
    while (t < len - 1) {
      const idx = Math.floor(t);
      const frac = t - idx;
      const left = idx < 0 ? this.prevFiltered : filtered[idx];
      this.buffer.push(left + (filtered[idx + 1] - left) * frac);
      t += ratio;
    }
    this.t = t - len;
    this.prevRaw = channel[len - 1];
    this.prevFiltered = filtered[len - 1];
    if (this.buffer.length >= 640) {
      const out = Float32Array.from(this.buffer);
      this.buffer = [];
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor("tinyasr-resampler", TinyAsrResamplerProcessor);
`;
