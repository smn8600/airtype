// Airtype modem — audible ASCII between two computers.
//
// Each byte is one frame:
//   1. An up-chirp, so the listener can find the start even if the
//      clocks and volumes don't match.
//   2. Five dual-tone symbols. The first four carry the byte, two bits
//      at a time. The fifth is an even parity bit.
//   Each symbol is played in a low band and a high band at once, so a
//      notch or a weak speaker in one band can still be read from the other.
//
// Timing is defined in milliseconds and hertz. Playback uses the sender's
// sample rate; the listener resamples to 16 kHz and matches the same tones.

(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.AirtypeModem = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DECODE_RATE = 16000;

  const PROTO = {
    chirpMs: 48,
    chirpF0: 1700,
    chirpF1: 3900,
    leadGuardMs: 14,
    toneMs: 32,
    guardMs: 14,
    gapMs: 26,
    fadeMs: 3,
    lowHz: [1020, 1340, 1660, 1980],
    highHz: [2680, 3000, 3320, 3640],
    nccThreshold: 0.45,
    minMargin: 1.18,
  };

  function timeline(sampleRate) {
    const chirp = Math.round((sampleRate * PROTO.chirpMs) / 1000);
    const lead = Math.round((sampleRate * PROTO.leadGuardMs) / 1000);
    const tone = Math.round((sampleRate * PROTO.toneMs) / 1000);
    const guard = Math.round((sampleRate * PROTO.guardMs) / 1000);
    const gap = Math.round((sampleRate * PROTO.gapMs) / 1000);
    const sym = tone + guard;
    const symbols = [];
    for (let i = 0; i < 5; i++) symbols.push({ start: chirp + lead + i * sym });
    const total = chirp + lead + 5 * sym + gap;
    return { chirp, lead, tone, guard, gap, sym, symbols, total };
  }

  function evenParity(byte) {
    let p = 0;
    for (let i = 0; i < 8; i++) p ^= (byte >>> i) & 1;
    return p;
  }

  function symbolsFor(byte) {
    return [
      (byte >>> 6) & 3,
      (byte >>> 4) & 3,
      (byte >>> 2) & 3,
      byte & 3,
      evenParity(byte & 0xff),
    ];
  }

  function envelope(i, n, fade) {
    if (i < fade) return 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
    if (i > n - 1 - fade) return 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / fade);
    return 1;
  }

  function renderChirp(sampleRate) {
    const n = Math.round((sampleRate * PROTO.chirpMs) / 1000);
    const out = new Float32Array(n);
    const fade = Math.max(1, Math.round((sampleRate * PROTO.fadeMs) / 1000));
    const f0 = PROTO.chirpF0;
    const f1 = PROTO.chirpF1;
    const T = n / sampleRate;
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      const phase = 2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * T));
      out[i] = Math.sin(phase) * envelope(i, n, fade) * 0.82;
    }
    return out;
  }

  function renderSymbol(sampleRate, symbol) {
    const tone = Math.round((sampleRate * PROTO.toneMs) / 1000);
    const guard = Math.round((sampleRate * PROTO.guardMs) / 1000);
    const out = new Float32Array(tone + guard);
    const fade = Math.max(1, Math.round((sampleRate * PROTO.fadeMs) / 1000));
    const fL = PROTO.lowHz[symbol];
    const fH = PROTO.highHz[symbol];
    const amp = 0.42;
    for (let i = 0; i < tone; i++) {
      const t = i / sampleRate;
      const env = envelope(i, tone, fade);
      out[i] =
        amp * env * (Math.sin(2 * Math.PI * fL * t) + Math.sin(2 * Math.PI * fH * t));
    }
    return out;
  }

  function encodeByte(byte, sampleRate) {
    const value = byte & 0xff;
    const tl = timeline(sampleRate);
    const out = new Float32Array(tl.total);
    out.set(renderChirp(sampleRate), 0);
    const symbols = symbolsFor(value);
    for (let i = 0; i < symbols.length; i++) {
      out.set(renderSymbol(sampleRate, symbols[i]), tl.symbols[i].start);
    }
    return out;
  }

  function encodeBytes(bytes, sampleRate) {
    const frames = [];
    let total = 0;
    for (let i = 0; i < bytes.length; i++) {
      const frame = encodeByte(bytes[i], sampleRate);
      frames.push(frame);
      total += frame.length;
    }
    const out = new Float32Array(total);
    let offset = 0;
    for (let i = 0; i < frames.length; i++) {
      out.set(frames[i], offset);
      offset += frames[i].length;
    }
    return out;
  }

  function frameLength(sampleRate) {
    return timeline(sampleRate).total;
  }

  function describe() {
    const samples = frameLength(DECODE_RATE);
    const frameMs = Math.round((samples / DECODE_RATE) * 1000);
    return {
      frameMs,
      charsPerSec: DECODE_RATE / samples,
      lowHz: PROTO.lowHz.slice(),
      highHz: PROTO.highHz.slice(),
    };
  }

  function nccAbs(signal, offset, template) {
    const n = template.length;
    let meanS = 0;
    let meanT = 0;
    for (let i = 0; i < n; i++) {
      meanS += signal[offset + i];
      meanT += template[i];
    }
    meanS /= n;
    meanT /= n;
    let dot = 0;
    let energyS = 0;
    let energyT = 0;
    for (let i = 0; i < n; i++) {
      const s = signal[offset + i] - meanS;
      const t = template[i] - meanT;
      dot += s * t;
      energyS += s * s;
      energyT += t * t;
    }
    if (energyS < 1e-8 || energyT < 1e-8) return 0;
    return Math.abs(dot) / Math.sqrt(energyS * energyT);
  }

  function magnitude(signal, offset, length, freq, sampleRate) {
    let re = 0;
    let im = 0;
    const w = (2 * Math.PI * freq) / sampleRate;
    for (let i = 0; i < length; i++) {
      const x = signal[offset + i];
      re += x * Math.cos(w * i);
      im += x * Math.sin(w * i);
    }
    return Math.sqrt(re * re + im * im) / length;
  }

  function pickSymbol(signal, offset, length, sampleRate) {
    let best = 0;
    let second = 0;
    let index = 0;
    for (let i = 0; i < 4; i++) {
      const score =
        magnitude(signal, offset, length, PROTO.lowHz[i], sampleRate) +
        magnitude(signal, offset, length, PROTO.highHz[i], sampleRate);
      if (score > best) {
        second = best;
        best = score;
        index = i;
      } else if (score > second) {
        second = score;
      }
    }
    return { index, margin: best / (second + 1e-12), best };
  }

  function Resampler(inRate, outRate) {
    this.step = inRate / outRate;
    this.pos = 0;
    this.pending = new Float32Array(0);
  }

  Resampler.prototype.push = function (chunk) {
    if (!chunk || chunk.length === 0) return new Float32Array(0);
    const pending = new Float32Array(this.pending.length + chunk.length);
    pending.set(this.pending, 0);
    pending.set(chunk, this.pending.length);
    this.pending = pending;

    const out = [];
    while (this.pos + 1 < this.pending.length) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      out.push(this.pending[i] * (1 - frac) + this.pending[i + 1] * frac);
      this.pos += this.step;
    }
    const drop = Math.floor(this.pos);
    if (drop > 0) {
      this.pending = this.pending.subarray(drop);
      this.pos -= drop;
      // Copy so later chunks can't alias a view into an old buffer.
      this.pending = new Float32Array(this.pending);
    }
    return Float32Array.from(out);
  };

  function StreamingDecoder(inputSampleRate) {
    this.inputRate = inputSampleRate;
    this.sr = DECODE_RATE;
    this.resampler = new Resampler(inputSampleRate, DECODE_RATE);
    this.tl = timeline(DECODE_RATE);
    this.frameLen = this.tl.total;
    this.preamble = renderChirp(DECODE_RATE);
    this.hop = Math.max(1, Math.round(DECODE_RATE * 0.00025));
    this.lookahead = Math.round(DECODE_RATE * 0.012);
    this.buf = new Float32Array(0);
    this.at = 0;
    this.maxPeak = 0;
    this.errors = 0;
    const margin = Math.round(this.tl.tone * 0.18);
    this.analysisOffset = margin;
    this.analysisLen = this.tl.tone - margin * 2;
  }

  StreamingDecoder.prototype.push = function (chunk) {
    const samples = this.resampler.push(chunk);
    const bytes = [];
    let peak = 0;
    let errors = 0;
    if (samples.length) {
      const next = new Float32Array(this.buf.length + samples.length);
      next.set(this.buf, 0);
      next.set(samples, this.buf.length);
      this.buf = next;
    }

    const hop = this.hop;
    const need = this.frameLen;
    const preamble = this.preamble;
    let i = this.at;

    while (i + need <= this.buf.length) {
      if (i + this.lookahead + need > this.buf.length) break;
      const score = nccAbs(this.buf, i, preamble);
      if (score > peak) peak = score;
      if (score > this.maxPeak) this.maxPeak = score;
      if (score < PROTO.nccThreshold) {
        i += hop;
        continue;
      }

      let bestI = i;
      let bestS = score;
      const limit = i + this.lookahead;
      for (let j = i + hop; j <= limit && j + need <= this.buf.length; j += hop) {
        const s2 = nccAbs(this.buf, j, preamble);
        if (s2 > peak) peak = s2;
        if (s2 > this.maxPeak) this.maxPeak = s2;
        if (s2 > bestS) {
          bestS = s2;
          bestI = j;
        }
      }

      const decoded = this.decodeAt(bestI);
      if (decoded === null) {
        errors += 1;
        this.errors += 1;
      } else {
        bytes.push(decoded);
      }
      i = bestI + need - hop;
    }

    this.at = i;
    if (peak > this.maxPeak) this.maxPeak = peak;

    if (this.at > this.sr) {
      const drop = this.at;
      const rest = new Float32Array(this.buf.length - drop);
      rest.set(this.buf.subarray(drop));
      this.buf = rest;
      this.at = 0;
    }

    return { bytes, peak, errors };
  };

  StreamingDecoder.prototype.decodeAt = function (frameStart) {
    const tl = this.tl;
    let value = 0;
    for (let s = 0; s < 4; s++) {
      const start = frameStart + tl.symbols[s].start + this.analysisOffset;
      const picked = pickSymbol(this.buf, start, this.analysisLen, this.sr);
      if (picked.margin < PROTO.minMargin || picked.best < 1e-5) return null;
      value = (value << 2) | picked.index;
    }
    const parityStart = frameStart + tl.symbols[4].start + this.analysisOffset;
    const parity = pickSymbol(this.buf, parityStart, this.analysisLen, this.sr);
    if (parity.margin < PROTO.minMargin || parity.best < 1e-5) return null;
    if (parity.index > 1) return null;
    if (parity.index !== evenParity(value)) return null;
    return value;
  };

  StreamingDecoder.prototype.reset = function () {
    this.resampler = new Resampler(this.inputRate, DECODE_RATE);
    this.buf = new Float32Array(0);
    this.at = 0;
    this.maxPeak = 0;
    this.errors = 0;
  };

  function selfTest() {
    const text = "Hello, Airtype!";
    const bytes = [];
    for (let i = 0; i < text.length; i++) bytes.push(text.charCodeAt(i));
    const sampleRate = 48000;
    const audio = encodeBytes(bytes, sampleRate);
    const decoder = new StreamingDecoder(sampleRate);
    const got = [];
    const chunk = 960;
    const lead = new Float32Array(Math.round(sampleRate * 0.12));
    const tail = new Float32Array(Math.round(sampleRate * 0.2));
    const feed = (part) => {
      for (let i = 0; i < part.length; i += chunk) {
        const slice = part.subarray(i, Math.min(part.length, i + chunk));
        const result = decoder.push(slice);
        for (let b = 0; b < result.bytes.length; b++) got.push(result.bytes[b]);
      }
    };
    feed(lead);
    feed(audio);
    feed(tail);
    let ok = got.length === bytes.length;
    for (let i = 0; ok && i < bytes.length; i++) if (got[i] !== bytes[i]) ok = false;
    return { ok, expected: bytes, got };
  }

  return {
    PROTO,
    DECODE_RATE,
    encodeByte,
    encodeBytes,
    frameLength,
    describe,
    StreamingDecoder,
    selfTest,
  };
});
