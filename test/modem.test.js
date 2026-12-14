"use strict";

const {
  encodeByte,
  encodeBytes,
  frameLength,
  StreamingDecoder,
  selfTest,
} = require("../js/modem.js");

let failed = 0;

function check(name, cond, detail) {
  if (cond) {
    console.log("  ok  " + name);
    return;
  }
  failed += 1;
  console.log(" FAIL " + name + (detail ? " — " + detail : ""));
}

function preview(bytes) {
  return bytes
    .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : "\\x" + b.toString(16).padStart(2, "0")))
    .join("");
}

function same(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function feed(samples, inRate) {
  const dec = new StreamingDecoder(inRate);
  const chunk = Math.max(1, Math.round(inRate * 0.02));
  const lead = new Float32Array(Math.round(inRate * 0.15));
  const tail = new Float32Array(Math.round(inRate * 0.25));
  const parts = [lead, samples, tail];
  const bytes = [];
  let errors = 0;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    for (let i = 0; i < part.length; i += chunk) {
      const result = dec.push(part.subarray(i, Math.min(part.length, i + chunk)));
      for (let b = 0; b < result.bytes.length; b++) bytes.push(result.bytes[b]);
      errors += result.errors;
    }
  }
  return { bytes, errors, maxPeak: dec.maxPeak };
}

function expectBytes(name, samples, inRate, expected) {
  const got = feed(samples, inRate);
  const ok = same(got.bytes, expected);
  check(
    name,
    ok,
    "expected '" + preview(expected) + "' got '" + preview(got.bytes) + "' errors=" + got.errors + " peak=" + got.maxPeak.toFixed(3)
  );
  return got;
}

function applyEchoes(input, sampleRate, echoes, gain) {
  let maxDelay = 0;
  for (let i = 0; i < echoes.length; i++) {
    maxDelay = Math.max(maxDelay, Math.round((sampleRate * echoes[i][0]) / 1000));
  }
  const out = new Float32Array(input.length + maxDelay);
  const add = (delayMs, amp) => {
    const d = Math.round((sampleRate * delayMs) / 1000);
    for (let i = 0; i < input.length; i++) out[i + d] += input[i] * amp;
  };
  add(0, 1);
  for (let i = 0; i < echoes.length; i++) add(echoes[i][0], echoes[i][1]);
  if (gain !== 1) {
    for (let i = 0; i < out.length; i++) out[i] *= gain;
  }
  return out;
}

function addNoise(input, amp, seed) {
  const rnd = mulberry32(seed);
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) out[i] = input[i] + (rnd() * 2 - 1) * amp;
  return out;
}

function biquadHighpass(x, sampleRate, freq) {
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * 0.707);
  const b0 = (1 + cos) / 2;
  const b1 = -(1 + cos);
  const b2 = (1 + cos) / 2;
  const a0 = 1 + alpha;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  return applyBiquad(x, b0 / a0, b1 / a0, b2 / a0, a1, a2);
}

function biquadLowpass(x, sampleRate, freq) {
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * 0.707);
  const b0 = (1 - cos) / 2;
  const b1 = 1 - cos;
  const b2 = (1 - cos) / 2;
  const a0 = 1 + alpha;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  return applyBiquad(x, b0 / a0, b1 / a0, b2 / a0, a1, a2);
}

function applyBiquad(x, b0, b1, b2, a1, a2) {
  const y = new Float32Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const x0 = x[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    y[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return y;
}

function cascade(x, sampleRate, freq, times, kind) {
  let y = x;
  for (let i = 0; i < times; i++) {
    y = kind === "hp" ? biquadHighpass(y, sampleRate, freq) : biquadLowpass(y, sampleRate, freq);
  }
  return y;
}

function resampleLinear(input, inRate, outRate) {
  if (inRate === outRate) return input;
  const step = inRate / outRate;
  const outLen = Math.max(0, Math.floor((input.length - 1) / step));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * step;
    const j = Math.floor(pos);
    const frac = pos - j;
    out[i] = input[j] * (1 - frac) + input[j + 1] * frac;
  }
  return out;
}

function bytesOf(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i));
  return out;
}

console.log("Airtype modem");

const hello = bytesOf("Hello, Airtype!\n");
const audio48 = encodeBytes(hello, 48000);
check("frame matches encoder", encodeByte(65, 48000).length === frameLength(48000));

expectBytes("clean 48 kHz", audio48, 48000, hello);
expectBytes("clean 44.1 kHz", encodeBytes(hello, 44100), 44100, hello);

const ascii = [];
for (let i = 32; i <= 126; i++) ascii.push(i);
ascii.push(8, 9, 10, 13, 0, 127, 200, 255);
expectBytes("ascii and extra bytes", encodeBytes(ascii, 48000), 48000, ascii);

const quiet = audio48.map((s) => s * 0.05);
expectBytes("quiet signal", quiet, 48000, hello);

const inverted = audio48.map((s) => -s);
expectBytes("inverted polarity", inverted, 48000, hello);

const desk = addNoise(
  applyEchoes(audio48, 48000, [[5, 0.42], [9, 0.28], [17, 0.16], [28, 0.09]], 0.22),
  0.004,
  7
);
expectBytes("desk echo and noise", desk, 48000, hello);

const room = addNoise(
  applyEchoes(audio48, 48000, [[4, 0.5], [8, 0.34], [15, 0.22], [27, 0.14], [41, 0.08]], 0.18),
  0.008,
  11
);
expectBytes("longer room echo", room, 48000, hello);

const highs = cascade(audio48, 48000, 2300, 4, "hp");
expectBytes("low band removed", highs, 48000, hello);

const lows = cascade(audio48, 48000, 2300, 4, "lp");
expectBytes("high band removed", lows, 48000, hello);

const rnd = mulberry32(99);
const randomBytes = [];
for (let i = 0; i < 48; i++) randomBytes.push(Math.floor(rnd() * 256));
const randomAudio = encodeBytes(randomBytes, 48000);
const harsh = addNoise(
  applyEchoes(randomAudio, 48000, [[6, 0.4], [12, 0.25], [22, 0.12]], 0.2),
  0.006,
  21
);
expectBytes("random bytes in a room", harsh, 48000, randomBytes);

const heard441 = resampleLinear(audio48, 48000, 44100);
expectBytes("played at 48 kHz, heard at 44.1 kHz", heard441, 44100, hello);

const noise = new Float32Array(48000 * 4);
const noiseRnd = mulberry32(1234);
for (let i = 0; i < noise.length; i++) noise[i] = (noiseRnd() * 2 - 1) * 0.02;
const falseLock = feed(noise, 48000);
check(
  "noise does not invent characters",
  falseLock.bytes.length === 0,
  "got '" + preview(falseLock.bytes) + "' peak=" + falseLock.maxPeak.toFixed(3)
);
check("noise peak stays under the lock threshold", falseLock.maxPeak < 0.45, "peak=" + falseLock.maxPeak.toFixed(3));

const builtIn = selfTest();
check("built-in self test", builtIn.ok, "got '" + preview(builtIn.got) + "'");

console.log(failed === 0 ? "\nAll tests passed." : "\n" + failed + " failed.");
process.exit(failed === 0 ? 0 : 1);
