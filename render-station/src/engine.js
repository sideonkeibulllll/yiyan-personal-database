// -*- coding: utf-8 -*-
// 音乐渲染引擎 v2：乐器合成 + 奏法 + 效果链 + 总线母带
// 纯 JS，无第三方依赖，Node 20 可直接运行

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SR = 44100;
const TAU = Math.PI * 2;
const MAX_SECONDS = 240;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const hz = m => 440 * Math.pow(2, (m - 69) / 12);

/** 确定性伪随机（同一工程每次渲染结果一致） */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalize(buf, gain = 1) {
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i] < 0 ? -buf[i] : buf[i];
    if (v > peak) peak = v;
  }
  if (peak < 1e-9) return buf;
  const k = gain / peak;
  for (let i = 0; i < buf.length; i++) buf[i] *= k;
  return buf;
}

function polyBlep(t, dt) {
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

/* ---------- 滤波器 ---------- */

/** 状态变量滤波器（每 32 采样更新一次系数，兼顾音色与性能） */
function makeSVF() {
  let ic1 = 0;
  let ic2 = 0;
  return (x, g, k) => {
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v3 = x - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    return v2;
  };
}

function svfCoeffs(cutoff, q) {
  const g = Math.tan((Math.PI * clamp(cutoff, 20, SR * 0.45)) / SR);
  return [g, 1 / Math.max(0.35, q)];
}

/** RBJ 双二阶滤波器（EQ 用，系数固定） */
function makeBiquad(type, freq, q, gainDb) {
  const w0 = (TAU * clamp(freq, 20, SR * 0.45)) / SR;
  const cs = Math.cos(w0);
  const sn = Math.sin(w0);
  const alpha = sn / (2 * q);
  let b0;
  let b1;
  let b2;
  let a0;
  let a1;
  let a2;
  if (type === 'peak') {
    const A = Math.pow(10, gainDb / 40);
    b0 = 1 + alpha * A;
    b1 = -2 * cs;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cs;
    a2 = 1 - alpha / A;
  } else if (type === 'highshelf') {
    const A = Math.pow(10, gainDb / 40);
    const s = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cs + s);
    b1 = -2 * A * (A - 1 + (A + 1) * cs);
    b2 = A * (A + 1 + (A - 1) * cs - s);
    a0 = A + 1 - (A - 1) * cs + s;
    a1 = 2 * (A - 1 - (A + 1) * cs);
    a2 = A + 1 - (A - 1) * cs - s;
  } else {
    const A = Math.pow(10, gainDb / 40);
    const s = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cs + s);
    b1 = 2 * A * (A - 1 - (A + 1) * cs);
    b2 = A * (A + 1 - (A - 1) * cs - s);
    a0 = A + 1 + (A - 1) * cs + s;
    a1 = -2 * (A - 1 + (A + 1) * cs);
    a2 = A + 1 + (A - 1) * cs - s;
  }
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0,
  };
}

function biquadProcess(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1;
  f.x1 = x;
  f.y2 = f.y1;
  f.y1 = y;
  return y;
}

/* ---------- 音源 ---------- */

function pianoVoice(midi, vel, seed) {
  const f0 = hz(midi);
  const dur = Math.min(3.8, 1.7 + (96 - midi) * 0.032);
  const n = Math.floor(SR * dur);
  const out = new Float32Array(n);
  const rand = mulberry32(seed);
  const bright = 0.24 + 0.76 * vel;
  const atk = Math.max(8, Math.floor(0.003 * SR));

  for (let k = 1; k <= 14; k++) {
    const fk = k * f0 * Math.sqrt(1 + 0.0004 * k * k);
    if (fk > 12500 || fk > SR * 0.45) break;
    const tau = 3.0 / (1 + 0.5 * (k - 1));
    const amp = (1 / Math.pow(k, 1.5)) * Math.pow(bright, 0.7 * k);
    if (amp < 8e-5) break;
    const w = (TAU * fk * (1 + (rand() - 0.5) * 0.0011)) / SR;
    const decay = Math.exp(-1 / (tau * SR));
    const cw = Math.cos(w);
    const sw = Math.sin(w);
    const ph = rand() * TAU;
    let s = Math.sin(ph);
    let c = Math.cos(ph);
    let env = 1;
    for (let i = 0; i < n; i++) {
      const att = i < atk ? i / atk : 1;
      out[i] += amp * env * att * s;
      const ns = s * cw + c * sw;
      c = c * cw - s * sw;
      s = ns;
      env *= decay;
    }
  }

  // 击弦瞬态
  const hn = Math.min(n, Math.floor(0.013 * SR));
  const hammer = mulberry32(seed ^ 0x9e37);
  for (let i = 0; i < hn; i++) {
    const t = i / SR;
    out[i] += (hammer() * 2 - 1) * Math.exp(-t / 0.002) * 0.055 * vel;
  }
  return normalize(out, vel);
}

function epianoVoice(midi, vel, durSec, seed) {
  const f = hz(midi);
  const n = Math.floor(SR * Math.min(6, durSec + 1.1));
  const out = new Float32Array(n);
  const rand = mulberry32(seed);
  const index0 = 0.45 + 2.4 * vel;
  let cPhase = rand() * TAU;
  let mPhase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const idx = index0 * Math.exp(-t / 0.24);
    const mod = Math.sin(mPhase);
    const s = Math.sin(cPhase + idx * mod);
    const env = Math.exp(-t / 1.45) * (1 - Math.exp(-t / 0.0035));
    const trem = 1 + 0.06 * Math.sin(TAU * 5.1 * t);
    out[i] = s * env * trem;
    cPhase += (TAU * f) / SR;
    mPhase += (TAU * f * 14) / SR;
  }
  const hn = Math.min(n, Math.floor(0.008 * SR));
  for (let i = 0; i < hn; i++) {
    out[i] += (rand() * 2 - 1) * Math.exp(-i / (0.0015 * SR)) * 0.06 * vel;
  }
  return normalize(out, vel);
}

function pluckVoice(midi, vel, decaySec, damp, seed) {
  const f = hz(midi);
  const d = Math.max(2, Math.round(SR / f));
  const buf = new Float32Array(d);
  const rand = mulberry32(seed);
  for (let i = 0; i < d; i++) buf[i] = (rand() * 2 - 1) * 0.9;
  const n = Math.floor(SR * (decaySec + 0.25));
  const out = new Float32Array(n);
  let idx = 0;
  let prev = 0;
  const lp = makeSVF();
  const [g, k] = svfCoeffs(4200, 0.8);
  for (let i = 0; i < n; i++) {
    const cur = buf[idx];
    const filtered = (cur + prev) * 0.5 * damp;
    prev = cur;
    buf[idx] = filtered;
    idx = idx + 1 === d ? 0 : idx + 1;
    out[i] = lp(cur, g, k);
  }
  // 拨弦瞬态
  const hn = Math.min(n, Math.floor(0.01 * SR));
  for (let i = 0; i < hn; i++) {
    out[i] += (rand() * 2 - 1) * Math.exp(-i / (0.0018 * SR)) * 0.12;
  }
  return normalize(out, vel);
}

function stringsVoice(midi, vel, durSec, art, seed) {
  if (art === 'pizz') return pluckVoice(midi, vel, 0.9, 0.9972, seed);
  if (art === 'staccato') return pluckVoice(midi, vel, 0.32, 0.995, seed);

  const tremolo = art === 'tremolo';
  const f0 = hz(midi);
  const attack = 0.13;
  const release = 0.48;
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(attack * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const rand = mulberry32(seed);
  const detunes = [0.9965, 0.999, 1.001, 1.0035];
  const phases = detunes.map(() => rand());
  const dts = detunes.map(dt => (f0 * dt) / SR);
  const lp = makeSVF();
  let [g, k] = svfCoeffs(3200, 0.7);
  let count = 0;
  let vibPhase = 0;
  const vibInc = (TAU * 5.4) / SR;
  const breathe = mulberry32(seed ^ 0x51ab);
  let noiseLp = 0;

  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;

    const vib = 1 + Math.sin(vibPhase) * 0.0026 * Math.min(1, Math.max(0, (t - 0.18) / 0.5));
    vibPhase += vibInc;

    let x = 0;
    for (let v = 0; v < 4; v++) {
      const dt = dts[v] * vib;
      const p = phases[v];
      x += 2 * p - 1 - polyBlep(p, dt);
      phases[v] = p + dt >= 1 ? p + dt - 1 : p + dt;
    }
    x *= 0.25;
    if (tremolo) x *= 1 - 0.55 * (0.5 + 0.5 * Math.sin(TAU * 9 * t));
    noiseLp += 0.08 * (breathe() * 2 - 1 - noiseLp);
    x += noiseLp * 0.018 * (i < atk ? 1 : 0.5);

    if ((count++ & 31) === 0) {
      const cutoff = 2600 + 1400 * vel;
      [g, k] = svfCoeffs(cutoff, 0.75);
    }
    out[i] = lp(x, g, k) * env;
  }
  return normalize(out, vel);
}

function choirVoice(midi, vel, durSec, seed) {
  const f0 = hz(midi);
  const attack = 0.42;
  const release = 0.85;
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(attack * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const rand = mulberry32(seed);
  const dts = [f0 / SR, (f0 * 1.0025) / SR];
  const phases = [rand(), rand()];
  const formants = [
    { f: 720, q: 5.5, a: 1 },
    { f: 1180, q: 6, a: 0.62 },
    { f: 2650, q: 7, a: 0.32 },
  ].map(fm => ({ ...fm, filt: makeBiquad('peak', fm.f, fm.q, 12) }));
  let breath = 0;
  const noise = mulberry32(seed ^ 0x77c1);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;
    const vib = 1 + Math.sin(TAU * 5 * t) * 0.0035;
    let saw = 0;
    for (let v = 0; v < 2; v++) {
      const dt = dts[v] * vib;
      const p = phases[v];
      saw += 2 * p - 1 - polyBlep(p, dt);
      phases[v] = p + dt >= 1 ? p + dt - 1 : p + dt;
    }
    saw *= 0.5;
    breath += 0.12 * (noise() * 2 - 1 - breath);
    let y = 0;
    for (const fm of formants) {
      y += biquadProcess(fm.filt, saw + breath * 0.15) * fm.a;
    }
    out[i] = y * env;
  }
  return normalize(out, vel);
}

function brassVoice(midi, vel, durSec, seed) {
  const f0 = hz(midi);
  const release = 0.28;
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(0.04 * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const rand = mulberry32(seed);
  const dts = [f0 / SR, (f0 * 1.002) / SR, (f0 * 0.998) / SR];
  const phases = dts.map(() => rand());
  const lp = makeSVF();
  let g = 0;
  let k = 1;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;
    const vib = 1 + Math.sin(TAU * 4.8 * t) * 0.0022 * Math.min(1, t / 0.4);
    let saw = 0;
    for (let v = 0; v < 3; v++) {
      const dt = dts[v] * vib;
      const p = phases[v];
      saw += 2 * p - 1 - polyBlep(p, dt);
      phases[v] = p + dt >= 1 ? p + dt - 1 : p + dt;
    }
    saw /= 3;
    if ((i & 31) === 0) {
      const cutoff = 420 + (900 + 2600 * vel) * Math.exp(-t / 0.16) + 500;
      [g, k] = svfCoeffs(cutoff, 1.1);
    }
    const y = lp(saw, g, k);
    out[i] = Math.tanh(y * 1.6) * env * 0.8;
  }
  return normalize(out, vel);
}

function fluteVoice(midi, vel, durSec, seed) {
  const f0 = hz(midi);
  const release = 0.3;
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(0.06 * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const rand = mulberry32(seed);
  let ph1 = rand() * TAU;
  let ph2 = rand() * TAU;
  let ph3 = rand() * TAU;
  let breath = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;
    const vib = 1 + Math.sin(TAU * 5.2 * t) * 0.004;
    const s = Math.sin(ph1) + 0.28 * Math.sin(ph2) + 0.12 * Math.sin(ph3);
    ph1 += (TAU * f0 * vib) / SR;
    ph2 += (TAU * f0 * 2 * vib) / SR;
    ph3 += (TAU * f0 * 3 * vib) / SR;
    breath += 0.25 * (rand() * 2 - 1 - breath);
    out[i] = (s * 0.7 + breath * 0.09 * (0.4 + vel)) * env;
  }
  return normalize(out, vel);
}

function organVoice(midi, vel, durSec, seed) {
  const f0 = hz(midi);
  const release = 0.12;
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(0.012 * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const rand = mulberry32(seed);
  const bars = [1, 2, 3, 4, 6, 8];
  const amps = [1, 0.62, 0.42, 0.3, 0.2, 0.14];
  const phases = bars.map(() => rand() * TAU);
  for (let i = 0; i < n; i++) {
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;
    let s = 0;
    for (let b = 0; b < bars.length; b++) {
      s += Math.sin(phases[b]) * amps[b];
      phases[b] += (TAU * f0 * bars[b] * 1.0005) / SR;
    }
    out[i] = s * env * 0.5;
  }
  const hn = Math.min(n, Math.floor(0.006 * SR));
  for (let i = 0; i < hn; i++) out[i] += (rand() * 2 - 1) * Math.exp(-i / (0.0012 * SR)) * 0.05;
  return normalize(out, vel);
}

function bellVoice(midi, vel, seed) {
  const f = hz(midi);
  const n = Math.floor(SR * 2.8);
  const out = new Float32Array(n);
  const rand = mulberry32(seed);
  let c = rand() * TAU;
  let m = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const idx = (1.6 + 2.6 * vel) * Math.exp(-t / 0.35);
    const s = Math.sin(c + idx * Math.sin(m));
    out[i] = s * Math.exp(-t / 1.05) * (1 - Math.exp(-t / 0.003));
    c += (TAU * f) / SR;
    m += (TAU * f * 3.51) / SR;
  }
  return normalize(out, vel);
}

function marimbaVoice(midi, vel, seed) {
  const f = hz(midi);
  const n = Math.floor(SR * 1.1);
  const out = new Float32Array(n);
  const rand = mulberry32(seed);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const s =
      Math.sin(TAU * f * t) * Math.exp(-t / 0.42) +
      0.35 * Math.sin(TAU * f * 3.9 * t) * Math.exp(-t / 0.13);
    out[i] = s;
  }
  const hn = Math.min(n, Math.floor(0.008 * SR));
  for (let i = 0; i < hn; i++) out[i] += (rand() * 2 - 1) * Math.exp(-i / (0.0015 * SR)) * 0.1;
  return normalize(out, vel);
}

function bassVoice(midi, vel, durSec, seed) {
  const f0 = hz(midi);
  const release = 0.16;
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(0.006 * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const rand = mulberry32(seed);
  const dt = f0 / SR;
  let phase = 0;
  const lp = makeSVF();
  let [g, k] = svfCoeffs(340, 0.8);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;
    env *= 0.7 + 0.3 * Math.exp(-t / 0.4);
    const saw = 2 * phase - 1 - polyBlep(phase, dt);
    phase = phase + dt >= 1 ? phase + dt - 1 : phase + dt;
    if ((i & 31) === 0) [g, k] = svfCoeffs(320 + 260 * vel, 0.9);
    const low = lp(saw, g, k);
    out[i] = (Math.sin(TAU * f0 * t) * 0.9 + low * 0.5) * env;
  }
  const hn = Math.min(n, Math.floor(0.005 * SR));
  for (let i = 0; i < hn; i++) out[i] += (rand() * 2 - 1) * Math.exp(-i / (0.001 * SR)) * 0.05;
  return normalize(out, vel);
}

function drumVoice(midi, vel, seed) {
  const rand = mulberry32(seed);
  const isKick = midi === 35 || midi === 36;
  const isSnare = midi === 38 || midi === 40;
  const isRim = midi === 37;
  const isClap = midi === 39;
  const isClosedHat = midi === 42 || midi === 44;
  const isOpenHat = midi === 46;
  const isCrash = midi === 49 || midi === 57;
  const isRide = midi === 51 || midi === 59;
  const isTom = midi >= 41 && midi <= 50;

  if (isKick) {
    const n = Math.floor(SR * 0.55);
    const out = new Float32Array(n);
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const f = 44 + 96 * Math.exp(-t / 0.042);
      ph += (TAU * f) / SR;
      const click = i < 0.004 * SR ? (rand() * 2 - 1) * 0.45 * (1 - i / (0.004 * SR)) : 0;
      out[i] = Math.sin(ph) * Math.exp(-t / 0.28) + click;
    }
    return normalize(out, vel);
  }

  if (isSnare || isRim || isClap) {
    const dur = isClap ? 0.22 : isRim ? 0.06 : 0.32;
    const n = Math.floor(SR * dur);
    const out = new Float32Array(n);
    let hp = 0;
    let prev = 0;
    const hpA = 1 - Math.exp((-TAU * 1100) / SR);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const noise = rand() * 2 - 1;
      hp += hpA * (noise - hp);
      const high = noise - hp;
      if (isSnare) {
        const tone = Math.sin(TAU * 186 * t) * Math.exp(-t / 0.07) * 0.55;
        const body = Math.sin(TAU * 330 * t) * Math.exp(-t / 0.05) * 0.2;
        out[i] = high * Math.exp(-t / 0.13) + tone + body;
      } else if (isRim) {
        out[i] = high * Math.exp(-t / 0.02) * 0.8 + Math.sin(TAU * 780 * t) * Math.exp(-t / 0.015) * 0.5;
      } else {
        const env = Math.exp(-t / 0.05) + 0.5 * Math.exp(-Math.max(0, t - 0.012) / 0.05);
        out[i] = high * env;
      }
    }
    return normalize(out, vel);
  }

  if (isClosedHat || isOpenHat) {
    const dur = isOpenHat ? 0.3 : 0.07;
    const n = Math.floor(SR * dur);
    const out = new Float32Array(n);
    let lp = 0;
    const a = 1 - Math.exp((-TAU * 7200) / SR);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const noise = rand() * 2 - 1;
      lp += a * (noise - lp);
      out[i] = (noise - lp) * Math.exp(-t / (isOpenHat ? 0.22 : 0.03));
    }
    return normalize(out, vel);
  }

  if (isCrash || isRide) {
    const dur = isCrash ? 1.5 : 0.9;
    const n = Math.floor(SR * dur);
    const out = new Float32Array(n);
    let lp = 0;
    const a = 1 - Math.exp((-TAU * 5200) / SR);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const noise = rand() * 2 - 1;
      lp += a * (noise - lp);
      out[i] = (noise - lp) * Math.exp(-t / (isCrash ? 0.85 : 0.55)) * 0.65;
    }
    return normalize(out, vel);
  }

  // 通鼓
  const n = Math.floor(SR * 0.45);
  const out = new Float32Array(n);
  const f0 = isTom ? 120 + (midi - 41) * 14 : 180;
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = f0 * (1 + 0.5 * Math.exp(-t / 0.05));
    ph += (TAU * f) / SR;
    out[i] = Math.sin(ph) * Math.exp(-t / 0.19);
  }
  return normalize(out, vel);
}

function synthVoice(midi, vel, durSec, seed) {
  const f0 = hz(midi);
  const release = 0.25;
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(0.01 * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const rand = mulberry32(seed);
  const dts = [f0 / SR, (f0 * 1.006) / SR];
  const phases = [rand(), rand()];
  const lp = makeSVF();
  let g = 0;
  let k = 1;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;
    env *= 0.6 + 0.4 * Math.exp(-t / 0.5);
    let s = 0;
    for (let v = 0; v < 2; v++) {
      const dt = dts[v];
      const p = phases[v];
      s += 2 * p - 1 - polyBlep(p, dt);
      phases[v] = p + dt >= 1 ? p + dt - 1 : p + dt;
    }
    s *= 0.5;
    const sq = Math.sign(Math.sin(TAU * f0 * t)) * 0.25;
    if ((i & 31) === 0) {
      const cutoff = 600 + (2600 + 2200 * vel) * Math.exp(-t / 0.35) + 700;
      [g, k] = svfCoeffs(cutoff, 2.2);
    }
    out[i] = (lp(s + sq, g, k)) * env;
  }
  return normalize(out, vel);
}

/* ---------- 音色表 ---------- */

const INSTRUMENTS = [
  { id: 'piano', name: '钢琴', desc: '加法合成 14 层泛音，带击弦瞬态' },
  { id: 'epiano', name: '电钢琴', desc: 'FM 音叉合成，带颤音' },
  { id: 'strings', name: '弦乐', desc: '四声部微失谐，支持连奏/断奏/颤弓/拨弦' },
  { id: 'choir', name: '人声合唱', desc: '共振峰合成，宽声场' },
  { id: 'pad', name: '氛围铺底', desc: '慢起音多振荡器' },
  { id: 'brass', name: '铜管', desc: '滤波包络 + 轻微过载' },
  { id: 'flute', name: '长笛', desc: '正弦叠加 + 气声噪声' },
  { id: 'pluck', name: '拨弦', desc: 'Karplus-Strong 物理建模' },
  { id: 'organ', name: '管风琴', desc: '六组拉杆音栓' },
  { id: 'bell', name: '钟琴', desc: '非谐 FM' },
  { id: 'marimba', name: '马林巴', desc: '木琴敲击' },
  { id: 'bass', name: '贝斯', desc: 'Finger Bass 采样，正弦兜底' },
  { id: 'bass-picked', name: '拨弦贝斯', desc: 'Picked Bass 采样，颗粒感更强' },
  { id: 'drums', name: '鼓组', desc: '底鼓/军鼓/踩镲/通鼓/镲片' },
  { id: 'synth', name: '合成主音', desc: '锯齿 + 方波 + 滤波包络' },
];

const ENSEMBLE = new Set(['strings', 'choir', 'pad']);

/* ---------- 效果 ---------- */

function compressStereo(l, r, thresholdDb, ratio) {
  const th = Math.pow(10, thresholdDb / 20);
  const atk = Math.exp(-1 / (SR * 0.008));
  const rel = Math.exp(-1 / (SR * 0.12));
  let env = 0;
  for (let i = 0; i < l.length; i++) {
    const a = Math.max(l[i] < 0 ? -l[i] : l[i], r[i] < 0 ? -r[i] : r[i]);
    env = a > env ? atk * env + (1 - atk) * a : rel * env + (1 - rel) * a;
    if (env <= th) continue;
    const g = Math.pow(env / th, 1 / ratio - 1);
    l[i] *= g;
    r[i] *= g;
  }
}

function applyTrackEQ(l, r, eq) {
  if (!eq) return;
  const bands = [];
  if (eq.low) bands.push(['lowshelf', 180, 0.7, Number(eq.low)]);
  if (eq.mid) bands.push(['peak', 1200, 0.9, Number(eq.mid)]);
  if (eq.high) bands.push(['highshelf', 6000, 0.7, Number(eq.high)]);
  for (const [type, freq, q, gain] of bands) {
    // 左右声道各用独立的滤波器状态，避免共用系数缓存导致串音
    const fl = makeBiquad(type, freq, q, gain);
    const fr = makeBiquad(type, freq, q, gain);
    for (let i = 0; i < l.length; i++) {
      l[i] = biquadProcess(fl, l[i]);
      r[i] = biquadProcess(fr, r[i]);
    }
  }
}

/** FDN 混响：4 条互质延迟 + Hadamard 反馈 */
function reverbStereo(send) {
  const lens = [1687, 2087, 2371, 2633];
  const bufs = lens.map(len => new Float32Array(len));
  const idx = lens.map(() => 0);
  const damp = lens.map(() => 0);
  const n = send.length;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const fb = 0.82;
  const dc = 0.32;
  for (let i = 0; i < n; i++) {
    const s0 = bufs[0][idx[0]];
    const s1 = bufs[1][idx[1]];
    const s2 = bufs[2][idx[2]];
    const s3 = bufs[3][idx[3]];
    L[i] = (s0 + s2) * 0.42;
    R[i] = (s1 + s3) * 0.42;
    const x = send[i] * 0.35;
    const h0 = (s0 + s1 + s2 + s3) * 0.5;
    const h1 = (s0 - s1 + s2 - s3) * 0.5;
    const h2 = (s0 + s1 - s2 - s3) * 0.5;
    const h3 = (s0 - s1 - s2 + s3) * 0.5;
    damp[0] = h0 * (1 - dc) + damp[0] * dc;
    damp[1] = h1 * (1 - dc) + damp[1] * dc;
    damp[2] = h2 * (1 - dc) + damp[2] * dc;
    damp[3] = h3 * (1 - dc) + damp[3] * dc;
    bufs[0][idx[0]] = x + damp[0] * fb;
    bufs[1][idx[1]] = x + damp[1] * fb;
    bufs[2][idx[2]] = x + damp[2] * fb;
    bufs[3][idx[3]] = x + damp[3] * fb;
    for (let k = 0; k < 4; k++) idx[k] = idx[k] + 1 === lens[k] ? 0 : idx[k] + 1;
  }
  return { L, R };
}

/** 乒乓延迟 */
function delayStereo(send, delaySamples, feedback) {
  const d1 = Math.max(1, Math.floor(delaySamples));
  const d2 = Math.max(1, Math.floor(delaySamples * 1.5));
  const b1 = new Float32Array(d1);
  const b2 = new Float32Array(d2);
  let i1 = 0;
  let i2 = 0;
  const n = send.length;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const s1 = b1[i1];
    const s2 = b2[i2];
    L[i] = s1;
    R[i] = s2;
    b1[i1] = send[i] + s2 * feedback;
    b2[i2] = s1 * feedback;
    i1 = i1 + 1 === d1 ? 0 : i1 + 1;
    i2 = i2 + 1 === d2 ? 0 : i2 + 1;
  }
  return { L, R };
}

/* ---------- 速度与拍号 ---------- */

function buildTempo(score) {
  const base = clamp(Number(score.tempo) || 90, 20, 300);
  const raw = [{ beat: 0, bpm: base }];
  if (Array.isArray(score.tempoMap)) {
    for (const p of score.tempoMap) {
      if (Number.isFinite(p && p.beat) && Number.isFinite(p && p.bpm)) {
        raw.push({ beat: Math.max(0, p.beat), bpm: clamp(p.bpm, 20, 300) });
      }
    }
  }
  raw.sort((a, b) => a.beat - b.beat);
  const points = [];
  for (const p of raw) {
    if (points.length && Math.abs(points[points.length - 1].beat - p.beat) < 1e-6) {
      points[points.length - 1] = p;
    } else {
      points.push({ ...p });
    }
  }
  if (points[0].beat !== 0) points.unshift({ beat: 0, bpm: base });
  points[0].sec = 0;
  for (let i = 1; i < points.length; i++) {
    points[i].sec = points[i - 1].sec + ((points[i].beat - points[i - 1].beat) * 60) / points[i - 1].bpm;
  }
  return {
    toSec(beat) {
      if (beat <= 0) return 0;
      for (let i = 1; i < points.length; i++) {
        if (beat < points[i].beat) {
          const p = points[i - 1];
          return p.sec + ((beat - p.beat) * 60) / p.bpm;
        }
      }
      const p = points[points.length - 1];
      return p.sec + ((beat - p.beat) * 60) / p.bpm;
    },
  };
}

/* ---------- 渲染主流程 ---------- */

function validate(score) {
  if (!score || typeof score !== 'object') throw new Error('乐谱必须是一个 JSON 对象');
  if (!Array.isArray(score.tracks) || score.tracks.length === 0) throw new Error('至少需要一个音轨（tracks）');
  if (score.tracks.length > 24) throw new Error('音轨数量不能超过 24');
  let count = 0;
  for (const t of score.tracks) {
    if (!Array.isArray(t.notes)) throw new Error('每个音轨都需要 notes 数组');
    count += t.notes.length;
    for (const nt of t.notes) {
      if (!Number.isFinite(nt.pitch)) throw new Error('音符缺少合法的 pitch');
      if (!Number.isFinite(nt.start)) throw new Error('音符缺少合法的 start');
      if (!Number.isFinite(nt.dur) || nt.dur <= 0) throw new Error('音符 dur 必须大于 0');
    }
  }
  if (count > 6000) throw new Error('音符总数不能超过 6000');
  return count;
}

/* ---------- 采样弦乐（个人学习用途，素材来自本机 Sonar 安装） ---------- */

const ASSET_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'strings');
const DRUM_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'drums');
const BASS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'bass');
const EPIANO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'epiano');
const FORTE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'violins-forte');
const PICKED_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'bass-picked');

function readManifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

const sampleManifest = readManifest(ASSET_DIR);
const drumManifest = readManifest(DRUM_DIR);
const bassManifest = readManifest(BASS_DIR);
const epianoManifest = readManifest(EPIANO_DIR);
const forteManifest = readManifest(FORTE_DIR);
const pickedManifest = readManifest(PICKED_DIR);

const sampleCache = new Map();
const SAMPLE_CACHE_LIMIT = 48;

/** 解析 16bit PCM WAV，混合成立体声平均的单声道 */
function decodeWav(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
  let pos = 12;
  let channels = 0;
  let rate = 0;
  let bits = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(body + 2);
      rate = buf.readUInt32LE(body + 4);
      bits = buf.readUInt16LE(body + 14);
    } else if (id === 'data') {
      if (!channels || bits !== 16) return null;
      const bytesPerFrame = channels * 2;
      const frames = Math.floor(size / bytesPerFrame);
      const mono = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        const base = body + i * bytesPerFrame;
        for (let c = 0; c < channels; c++) sum += buf.readInt16LE(base + c * 2);
        mono[i] = sum / (channels * 32768);
      }
      return { data: mono, length: frames / rate, rate };
    }
    pos = body + size + (size & 1);
  }
  return null;
}

function loadSample(dir, name) {
  const key = dir + '/' + name;
  const hit = sampleCache.get(key);
  if (hit) {
    sampleCache.delete(key);
    sampleCache.set(key, hit);
    return hit;
  }
  try {
    const decoded = decodeWav(readFileSync(join(dir, name)));
    if (!decoded) return null;
    sampleCache.set(key, decoded);
    if (sampleCache.size > SAMPLE_CACHE_LIMIT) {
      const oldest = sampleCache.keys().next().value;
      if (oldest !== undefined) sampleCache.delete(oldest);
    }
    return decoded;
  } catch {
    return null;
  }
}

function readSample(sample, pos) {
  const i = Math.floor(pos);
  if (i < 0 || i >= sample.data.length) return 0;
  const j = Math.min(sample.data.length - 1, i + 1);
  const f = pos - i;
  return sample.data[i] * (1 - f) + sample.data[j] * f;
}

/** 按音高 / 力度挑一个采样，同音高多采样做轮换 */
function pickRegion(manifest, midi, vel, seed) {
  if (!manifest || !Array.isArray(manifest.regions) || manifest.regions.length === 0) return null;
  const v = Math.round(vel * 127);
  let cands = manifest.regions.filter(
    r => midi >= r.lokey && midi <= r.hikey && v >= (r.lovel || 0) && v <= (r.hivel || 127),
  );
  if (cands.length === 0) cands = manifest.regions.filter(r => midi >= r.lokey && midi <= r.hikey);
  if (cands.length === 0) return null;
  const keyPitch = cands[0].key;
  const sameKey = cands.filter(r => r.key === keyPitch);
  const pool = sameKey.length > 1 ? sameKey : cands;
  return pool[Math.abs(seed) % pool.length];
}

/** 采样弦乐：legato / detache 两套奏法，长音自动做延音循环 */
function sampledStringVoice(midi, vel, durSec, art, seed) {
  if (!sampleManifest || art === 'tremolo' || art === 'pizz') return null;
  const set = art === 'staccato' || art === 'detache' ? 'detache' : 'legato';
  const sets = sampleManifest.sets && sampleManifest.sets.strings;
  const regions = sets && sets[set];
  if (!Array.isArray(regions) || regions.length === 0) return null;

  let region = pickRegion({ regions }, midi, vel, seed);
  if (!region) return null;
  let sample = loadSample(ASSET_DIR, region.file);
  // 强奏时切到第一小提琴力度层（如果该音高有对应采样）
  if (vel >= 0.78 && forteManifest) {
    const forte = pickRegion(forteManifest, midi, vel, seed + 3);
    if (forte) {
      const fs = loadSample(FORTE_DIR, forte.file);
      if (fs) {
        region = forte;
        sample = fs;
      }
    }
  }
  if (!sample) return null;

  const target = hz(midi);
  const source = hz(region.key + (region.tune || 0) / 100);
  const rate = (target / source) * (sample.rate / SR);

  const detache = set === 'detache';
  const hold = detache ? Math.min(durSec, 0.3) : durSec;
  const release = detache ? 0.14 : 0.3;
  const outLen = Math.max(16, Math.floor(SR * (hold + release)));
  const out = new Float32Array(outLen);

  const len = sample.data.length;
  const loopable = len > SR * 0.8 && durSec > 0.55;
  const loopStart = Math.floor(len * 0.42);
  const loopEnd = Math.floor(len * 0.8);
  const xf = Math.floor(0.025 * SR);
  const atk = Math.floor(0.006 * SR);
  const rel = Math.max(1, Math.floor(release * SR));
  let pos = 0;

  for (let i = 0; i < outLen; i++) {
    if (loopable && pos >= loopEnd) pos -= loopEnd - loopStart;
    let s;
    if (loopable && pos > loopEnd - xf) {
      const t = (pos - (loopEnd - xf)) / xf;
      s = readSample(sample, pos) * (1 - t) + readSample(sample, pos - (loopEnd - loopStart)) * t;
    } else {
      s = readSample(sample, pos);
    }
    let env = 1;
    if (i < atk) env = i / atk;
    const tail = outLen - i;
    if (tail < rel) env *= tail / rel;
    out[i] = s * env;
    pos += rate;
  }
  return normalize(out, Math.pow(vel, 1.1) * 0.95);
}

const SAMPLE_INFO = {
  ...(sampleManifest
    ? Object.fromEntries(
        Object.entries(sampleManifest.sets.strings).map(([k, v]) => [k, v.length]),
      )
    : {}),
  drums: drumManifest && Array.isArray(drumManifest.regions) ? drumManifest.regions.length : 0,
  bass: bassManifest && Array.isArray(bassManifest.regions) ? bassManifest.regions.length : 0,
  epiano: epianoManifest && Array.isArray(epianoManifest.regions) ? epianoManifest.regions.length : 0,
  violinsForte: forteManifest && Array.isArray(forteManifest.regions) ? forteManifest.regions.length : 0,
  bassPicked: pickedManifest && Array.isArray(pickedManifest.regions) ? pickedManifest.regions.length : 0,
};

/** 通用音高采样音源（贝斯 / 电钢）：按音区选采样、按音高变速 */
function sampledPitchedVoice(manifest, dir, midi, vel, durSec, seed, releaseSec, loopable) {
  if (!manifest || !Array.isArray(manifest.regions) || manifest.regions.length === 0) return null;
  const v = Math.round(vel * 127);
  let cands = manifest.regions.filter(
    r => midi >= r.lokey && midi <= r.hikey && v >= (r.lovel || 0) && v <= (r.hivel || 127),
  );
  if (cands.length === 0) {
    cands = manifest.regions.filter(r => midi >= r.lokey && midi <= r.hikey);
  }
  if (cands.length === 0) return null;

  const region = cands[Math.abs(seed) % cands.length];
  const sample = loadSample(dir, region.file);
  if (!sample) return null;

  const rate = (hz(midi) / hz(region.key + (region.tune || 0) / 100)) * (sample.rate / SR);
  const outLen = Math.max(16, Math.floor(SR * (durSec + releaseSec)));
  const out = new Float32Array(outLen);
  const len = sample.data.length;
  const canLoop = loopable && len > SR * 0.7 && durSec > 0.6;
  const loopStart = Math.floor(len * 0.5);
  const loopEnd = Math.floor(len * 0.85);
  const xf = Math.floor(0.02 * SR);
  const atk = Math.floor(0.005 * SR);
  const rel = Math.max(1, Math.floor(releaseSec * SR));
  let pos = 0;

  for (let i = 0; i < outLen; i++) {
    if (canLoop && pos >= loopEnd) pos -= loopEnd - loopStart;
    let s;
    if (canLoop && pos > loopEnd - xf) {
      const t = (pos - (loopEnd - xf)) / xf;
      s = readSample(sample, pos) * (1 - t) + readSample(sample, pos - (loopEnd - loopStart)) * t;
    } else {
      s = readSample(sample, pos);
    }
    let env = i < atk ? i / atk : 1;
    const tail = outLen - i;
    if (tail < rel) env *= tail / rel;
    out[i] = s * env;
    pos += rate;
    if (!canLoop && Math.floor(pos) >= len) break;
  }
  return normalize(out, Math.pow(vel, 1.05) * 0.95);
}

/** 采样鼓组：按力度层选采样，多采样轮换 */
function sampledDrumVoice(midi, vel, seed) {
  if (!drumManifest || !Array.isArray(drumManifest.regions)) return null;
  const v = Math.round(vel * 127);
  const all = drumManifest.regions.filter(r => r.key === midi);
  if (all.length === 0) return null;
  let layer = all.filter(r => v >= r.lovel && v <= r.hivel);
  if (layer.length === 0) layer = all;
  const region = layer[Math.abs(seed) % layer.length];
  const sample = loadSample(DRUM_DIR, region.file);
  if (!sample) return null;

  const n = sample.data.length;
  const out = new Float32Array(n);
  const gain = 0.92 * Math.pow(vel, 0.55);
  for (let i = 0; i < n; i++) out[i] = sample.data[i] * gain;
  const fade = Math.min(n, Math.floor(0.008 * SR));
  for (let i = 0; i < fade; i++) out[n - 1 - i] *= i / fade;
  return out;
}

const pianoCache = new Map();

function renderVoice(inst, midi, vel, durSec, art, seed) {
  switch (inst) {
    case 'epiano': {
      const sampled = sampledPitchedVoice(epianoManifest, EPIANO_DIR, midi, vel, durSec, seed, 0.35, false);
      return sampled || epianoVoice(midi, vel, durSec, seed);
    }
    case 'strings': {
      const sampled = sampledStringVoice(midi, vel, durSec, art, seed);
      return sampled || stringsVoice(midi, vel, durSec, art, seed);
    }
    case 'choir':
      return choirVoice(midi, vel, durSec, seed);
    case 'pad':
      return stringsVoice(midi, vel, durSec, 'legato', seed);
    case 'brass':
      return brassVoice(midi, vel, durSec, seed);
    case 'flute':
      return fluteVoice(midi, vel, durSec, seed);
    case 'pluck':
      return pluckVoice(midi, vel, Math.max(0.4, durSec * 0.9), 0.9965, seed);
    case 'organ':
      return organVoice(midi, vel, durSec, seed);
    case 'bell':
      return bellVoice(midi, vel, seed);
    case 'marimba':
      return marimbaVoice(midi, vel, seed);
    case 'bass': {
      const sampled = sampledPitchedVoice(bassManifest, BASS_DIR, midi, vel, durSec, seed, 0.18, true);
      return sampled || bassVoice(midi, vel, durSec, seed);
    }
    case 'bass-picked': {
      const sampled = sampledPitchedVoice(pickedManifest, PICKED_DIR, midi, vel, durSec, seed, 0.2, true);
      return sampled || bassVoice(midi, vel, durSec, seed);
    }
    case 'drums': {
      const sampled = sampledDrumVoice(midi, vel, seed);
      return sampled || drumVoice(midi, vel, seed);
    }
    case 'synth':
      return synthVoice(midi, vel, durSec, seed);
    default: {
      const key = `${midi}:${Math.round(vel * 8)}`;
      const hit = pianoCache.get(key);
      if (hit) return hit;
      const buf = pianoVoice(midi, vel, midi * 7919 + 13);
      if (pianoCache.size >= 128) {
        const oldest = pianoCache.keys().next().value;
        if (oldest !== undefined) pianoCache.delete(oldest);
      }
      pianoCache.set(key, buf);
      return buf;
    }
  }
}

export function renderScore(score) {
  validate(score);
  const tempo = buildTempo(score);
  const swing = clamp(Number(score.swing) || 0, 0, 1);
  const humanize = clamp(Number(score.humanize) || 0, 0, 1);
  const tracks = score.tracks;

  let endBeat = 0;
  for (const t of tracks) {
    for (const nt of t.notes) {
      const end = nt.start + nt.dur;
      if (end > endBeat) endBeat = end;
    }
  }
  if (endBeat <= 0) throw new Error('乐谱里没有可用的音符');

  const totalSec = Math.min(MAX_SECONDS, tempo.toSec(endBeat) + 3.8);
  const N = Math.ceil(totalSec * SR);
  const mixL = new Float32Array(N);
  const mixR = new Float32Array(N);
  const revSend = new Float32Array(N);
  const delSend = new Float32Array(N);

  const trackL = new Float32Array(N);
  const trackR = new Float32Array(N);

  for (let ti = 0; ti < tracks.length; ti++) {
    const track = tracks[ti];
    const inst = String(track.instrument || 'piano').toLowerCase();
    const art = String(track.articulation || 'legato').toLowerCase();
    const gain = clamp(Number(track.gain) || 0.8, 0, 2);
    const pan = clamp(Number(track.pan) || 0, -1, 1);
    const send = clamp(track.send == null ? 0.25 : Number(track.send), 0, 1);
    const delaySend = clamp(Number(track.delay) || 0, 0, 1);
    const spread = clamp(Number(track.width) || (ENSEMBLE.has(inst) ? 0.6 : 0), 0, 1);

    trackL.fill(0);
    trackR.fill(0);

    for (let ni = 0; ni < track.notes.length; ni++) {
      const nt = track.notes[ni];
      if (nt.pitch < 21 || nt.pitch > 108) continue;
      const vel = clamp((Number(nt.vel) || 90) / 127, 0.05, 1);
      const noteArt = String(nt.art || art).toLowerCase();

      // 摇摆：落在反拍上的八分音符往后推
      let startBeat = nt.start;
      if (swing > 0 && Math.abs(startBeat * 2 - Math.round(startBeat * 2)) < 0.001) {
        if (Math.round(startBeat * 2) % 2 === 1) startBeat += swing * 0.16;
      }

      const humanSeed = ti * 10007 + ni * 131 + 7;
      if (humanize > 0) {
        const r = mulberry32(humanSeed);
        startBeat += (r() * 2 - 1) * humanize * 0.03;
      }

      const startSec = Math.max(0, tempo.toSec(startBeat));
      const durSec = Math.max(0.03, tempo.toSec(startBeat + nt.dur) - tempo.toSec(startBeat));
      const i0 = Math.floor(startSec * SR);
      if (i0 >= N) continue;

      const seed = (ni + 1) * 2654435761 ^ (ti + 1) * 40503;
      const humanVel = humanize > 0
        ? clamp(vel + (mulberry32(humanSeed ^ 0xabc)() * 2 - 1) * humanize * 0.08, 0.05, 1)
        : vel;

      const renderOne = (v, panOffset, ampScale) => {
        const buf = renderVoice(inst, nt.pitch, v, durSec, noteArt, seed);
        const p = clamp(pan + panOffset, -1, 1);
        const gl = Math.cos(((p + 1) * Math.PI) / 4) * ampScale;
        const gr = Math.sin(((p + 1) * Math.PI) / 4) * ampScale;
        const len = Math.min(buf.length, N - i0);
        for (let i = 0; i < len; i++) {
          const s = buf[i];
          trackL[i0 + i] += s * gl;
          trackR[i0 + i] += s * gr;
        }
      };

      if (spread > 0) {
        renderOne(humanVel, -spread * 0.7, 0.55);
        renderOne(clamp(humanVel + 0.02, 0.05, 1), spread * 0.7, 0.55);
      } else {
        renderOne(humanVel, 0, 1);
      }
    }

    // 轨道插入效果
    applyTrackEQ(trackL, trackR, track.eq);
    if (track.comp && Number.isFinite(track.comp.threshold)) {
      compressStereo(trackL, trackR, clamp(track.comp.threshold, -60, 0), clamp(track.comp.ratio || 3, 1, 20));
    }

    for (let i = 0; i < N; i++) {
      const l = trackL[i] * gain;
      const r = trackR[i] * gain;
      mixL[i] += l;
      mixR[i] += r;
      const mono = (l + r) * 0.5;
      if (send > 0) revSend[i] += mono * send;
      if (delaySend > 0) delSend[i] += mono * delaySend;
    }
  }

  // 混响
  const wet = clamp(score.reverb == null ? 0.34 : Number(score.reverb), 0, 0.9);
  if (wet > 0) {
    const { L: rvL, R: rvR } = reverbStereo(revSend);
    for (let i = 0; i < N; i++) {
      mixL[i] += rvL[i] * wet * 1.6;
      mixR[i] += rvR[i] * wet * 1.6;
    }
  }

  // 延迟
  if (score.delay && Number(score.delay.time)) {
    const beatSec = (60 / (Number(score.tempo) || 90)) * clamp(Number(score.delay.time), 0.05, 4);
    const fb = clamp(score.delay.feedback == null ? 0.35 : Number(score.delay.feedback), 0, 0.8);
    const { L: dL, R: dR } = delayStereo(delSend, beatSec * SR, fb);
    for (let i = 0; i < N; i++) {
      mixL[i] += dL[i] * 0.8;
      mixR[i] += dR[i] * 0.8;
    }
  }

  // 总线压缩 + 母带
  compressStereo(mixL, mixR, -18, 2.2);

  const fadeN = Math.min(N, Math.floor(3.2 * SR));
  for (let i = 0; i < fadeN; i++) {
    const f = Math.pow(i / fadeN, 1.4);
    mixL[N - 1 - i] *= f;
    mixR[N - 1 - i] *= f;
  }

  let peak = 0;
  for (let i = 0; i < N; i++) {
    const a = mixL[i] < 0 ? -mixL[i] : mixL[i];
    const b = mixR[i] < 0 ? -mixR[i] : mixR[i];
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }
  const gain = peak > 1e-6 ? 0.89 / peak : 1;

  const pcm = Buffer.alloc(N * 4);
  for (let i = 0; i < N; i++) {
    const l = clamp(mixL[i] * gain, -0.999, 0.999);
    const r = clamp(mixR[i] * gain, -0.999, 0.999);
    pcm.writeInt16LE(Math.round(l * 32767), i * 4);
    pcm.writeInt16LE(Math.round(r * 32767), i * 4 + 2);
  }

  return { wav: encodeWav(pcm), duration: N / SR, sampleRate: SR };
}

function encodeWav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(SR, 24);
  header.writeUInt32LE(SR * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/* ---------- 示例与模板 ---------- */

function chordProgressionTemplate(id, name, desc, build) {
  return { id, name, desc, score: build() };
}

function makeScore(title, tempo, opts = {}) {
  return { title, tempo, reverb: 0.36, ...opts, tracks: [] };
}

function nightFlight() {
  const chords = [
    { piano: [57, 60, 64, 69], strings: [60, 64, 69], bass: 45 },
    { piano: [53, 57, 60, 64], strings: [57, 60, 64], bass: 41 },
    { piano: [55, 60, 64, 67], strings: [60, 64, 67], bass: 48 },
    { piano: [55, 59, 62, 67], strings: [59, 62, 67], bass: 43 },
  ];
  const pattern = [0, 1, 2, 3, 2, 1, 0, 1];
  const vels = [78, 62, 70, 58, 74, 60, 68, 56];
  const score = makeScore('夜航', 72, { humanize: 0.25, swing: 0 });
  const piano = { instrument: 'piano', gain: 0.75, pan: -0.12, send: 0.3, eq: { high: 1 }, notes: [] };
  const strings = { instrument: 'strings', articulation: 'legato', gain: 0.42, pan: 0.25, send: 0.5, width: 0.7, notes: [] };
  const bass = { instrument: 'bass', gain: 0.55, pan: 0, send: 0.12, notes: [] };
  let bar = 0;
  for (let round = 0; round < 4; round++) {
    for (const ch of chords) {
      const t0 = bar * 4;
      for (let i = 0; i < pattern.length; i++) {
        piano.notes.push({ pitch: ch.piano[pattern[i]], start: t0 + i * 0.5, dur: 1.4, vel: vels[i] });
      }
      for (const p of ch.strings) strings.notes.push({ pitch: p, start: t0, dur: 3.8, vel: 54 });
      bass.notes.push({ pitch: ch.bass, start: t0, dur: 1.7, vel: 70 });
      bass.notes.push({ pitch: ch.bass, start: t0 + 2, dur: 1.7, vel: 58 });
      bar++;
    }
  }
  score.tracks = [piano, strings, bass];
  return score;
}

function stringQuartet() {
  const score = makeScore('弦乐四重奏', 66, { reverb: 0.44, humanize: 0.3 });
  const parts = [
    { inst: 'strings', pan: -0.45, pitch: 67, notes: [0, 0, 0, 0], root: 67 },
    { inst: 'strings', pan: -0.15, pitch: 60, notes: [0, 0, 0, 0], root: 60 },
    { inst: 'strings', pan: 0.2, pitch: 55, notes: [0, 0, 0, 0], root: 55 },
    { inst: 'strings', pan: 0.45, pitch: 48, notes: [0, 0, 0, 0], root: 48 },
  ];
  const chords = [
    [67, 60, 55, 48],
    [65, 60, 57, 50],
    [64, 59, 55, 48],
    [62, 59, 57, 50],
  ];
  const tracks = parts.map((p, i) => ({
    instrument: 'strings',
    articulation: i === 0 ? 'legato' : 'legato',
    gain: 0.4,
    pan: p.pan,
    send: 0.55,
    width: 0.5,
    notes: [],
  }));
  let bar = 0;
  for (let round = 0; round < 4; round++) {
    const ch = chords[round % chords.length];
    for (let i = 0; i < 4; i++) {
      tracks[i].notes.push({ pitch: ch[i], start: bar * 4, dur: 3.7, vel: 52 + i * 4 });
    }
    // 第二小提琴加一条对位
    tracks[1].notes.push({ pitch: ch[0] + 2, start: bar * 4 + 2, dur: 1.8, vel: 44 });
    bar++;
  }
  score.tracks = tracks;
  return score;
}

function lofiBeat() {
  const score = makeScore('Lo-fi 夜行', 84, { reverb: 0.3, swing: 0.55, humanize: 0.6, delay: { time: 0.75, feedback: 0.28 } });
  const ep = { instrument: 'epiano', gain: 0.6, pan: -0.18, send: 0.42, eq: { low: 1.5, high: -1 }, notes: [] };
  const bass = { instrument: 'bass', gain: 0.6, pan: 0, send: 0.08, notes: [] };
  const drums = { instrument: 'drums', gain: 0.55, pan: 0, send: 0.16, notes: [] };
  const pad = { instrument: 'pad', gain: 0.22, pan: 0.3, send: 0.5, width: 0.8, notes: [] };
  const chords = [
    [60, 64, 67, 71],
    [57, 60, 64, 67],
    [53, 57, 60, 64],
    [55, 59, 62, 65],
  ];
  let bar = 0;
  for (let round = 0; round < 4; round++) {
    const ch = chords[round % chords.length];
    const t0 = bar * 4;
    for (let i = 0; i < 4; i++) {
      ep.notes.push({ pitch: ch[i], start: t0 + 0.5, dur: 1.3, vel: 52 + i * 3 });
      ep.notes.push({ pitch: ch[i], start: t0 + 2.5, dur: 1.1, vel: 44 + i * 2 });
      pad.notes.push({ pitch: ch[i], start: t0, dur: 3.8, vel: 40 });
    }
    bass.notes.push({ pitch: ch[0] - 24, start: t0, dur: 1.6, vel: 68 });
    bass.notes.push({ pitch: ch[0] - 24, start: t0 + 2.5, dur: 1.2, vel: 60 });
    drums.notes.push({ pitch: 36, start: t0, dur: 0.25, vel: 96 });
    drums.notes.push({ pitch: 36, start: t0 + 2.5, dur: 0.25, vel: 82 });
    drums.notes.push({ pitch: 38, start: t0 + 1, dur: 0.25, vel: 78 });
    drums.notes.push({ pitch: 38, start: t0 + 3, dur: 0.25, vel: 72 });
    for (let h = 0; h < 8; h++) {
      drums.notes.push({ pitch: 42, start: t0 + h * 0.5, dur: 0.12, vel: 46 + (h % 2) * 8 });
    }
    bar++;
  }
  score.tracks = [ep, pad, bass, drums];
  return score;
}

function cinematic() {
  const score = makeScore('远方', 58, { reverb: 0.55, humanize: 0.2, tempoMap: [{ beat: 0, bpm: 58 }, { beat: 16, bpm: 64 }] });
  const choir = { instrument: 'choir', gain: 0.42, pan: 0, send: 0.65, width: 0.9, notes: [] };
  const strings = { instrument: 'strings', articulation: 'tremolo', gain: 0.34, pan: -0.3, send: 0.6, width: 0.7, notes: [] };
  const brass = { instrument: 'brass', gain: 0.4, pan: 0.3, send: 0.4, notes: [] };
  const bass = { instrument: 'bass', gain: 0.55, pan: 0, send: 0.1, notes: [] };
  const perc = { instrument: 'drums', gain: 0.5, pan: 0, send: 0.35, notes: [] };
  const chords = [
    [57, 60, 64, 69],
    [53, 57, 60, 65],
    [48, 55, 60, 64],
    [55, 59, 62, 67],
  ];
  let bar = 0;
  for (let round = 0; round < 4; round++) {
    const ch = chords[round % chords.length];
    const t0 = bar * 4;
    for (const p of ch) {
      choir.notes.push({ pitch: p + 12, start: t0, dur: 3.9, vel: 46 });
      strings.notes.push({ pitch: p, start: t0, dur: 3.9, vel: 50 });
    }
    brass.notes.push({ pitch: ch[0], start: t0 + 2, dur: 1.9, vel: 62 });
    bass.notes.push({ pitch: ch[0] - 24, start: t0, dur: 3.8, vel: 66 });
    if (round % 2 === 0) perc.notes.push({ pitch: 36, start: t0, dur: 0.3, vel: 92 });
    if (round === 3) perc.notes.push({ pitch: 49, start: t0 + 2, dur: 1, vel: 60 });
    bar++;
  }
  score.tracks = [choir, strings, brass, bass, perc];
  return score;
}

function electronic() {
  const score = makeScore('脉冲', 112, { reverb: 0.24, swing: 0, humanize: 0.15 });
  const lead = { instrument: 'synth', gain: 0.38, pan: 0.12, send: 0.28, notes: [] };
  const pad = { instrument: 'pad', gain: 0.32, pan: -0.2, send: 0.5, width: 0.9, notes: [] };
  const bass = { instrument: 'bass', gain: 0.62, pan: 0, send: 0.06, notes: [] };
  const drums = { instrument: 'drums', gain: 0.6, pan: 0, send: 0.12, notes: [] };
  const roots = [45, 41, 48, 43];
  const leads = [69, 65, 72, 67];
  for (let bar = 0; bar < 8; bar++) {
    const t0 = bar * 4;
    const i = bar % 4;
    for (let s = 0; s < 4; s++) {
      lead.notes.push({ pitch: leads[i] + (s === 2 ? 3 : 0), start: t0 + s * 0.5, dur: 0.4, vel: 72 });
      bass.notes.push({ pitch: roots[i], start: t0 + s, dur: 0.45, vel: 78 });
    }
    pad.notes.push({ pitch: roots[i] + 12, start: t0, dur: 3.9, vel: 44 });
    pad.notes.push({ pitch: roots[i] + 19, start: t0, dur: 3.9, vel: 40 });
    drums.notes.push({ pitch: 36, start: t0, dur: 0.25, vel: 100 });
    drums.notes.push({ pitch: 36, start: t0 + 2, dur: 0.25, vel: 92 });
    drums.notes.push({ pitch: 38, start: t0 + 1, dur: 0.25, vel: 80 });
    drums.notes.push({ pitch: 38, start: t0 + 3, dur: 0.25, vel: 82 });
    for (let h = 0; h < 16; h++) {
      drums.notes.push({ pitch: h % 2 ? 46 : 42, start: t0 + h * 0.25, dur: 0.1, vel: h % 4 === 0 ? 58 : 40 });
    }
  }
  score.tracks = [lead, pad, bass, drums];
  return score;
}

export const TEMPLATES = [
  chordProgressionTemplate('night-flight', '夜航', '钢琴 + 弦乐 + 贝斯，慢速氛围', nightFlight),
  chordProgressionTemplate('string-quartet', '弦乐四重奏', '四个声部，连奏与对位', stringQuartet),
  chordProgressionTemplate('lofi', 'Lo-fi 夜行', '电钢 + 摇摆鼓组 + 延迟', lofiBeat),
  chordProgressionTemplate('cinematic', '远方', '人声合唱 + 颤弓弦乐 + 铜管', cinematic),
  chordProgressionTemplate('electronic', '脉冲', '合成主音 + 铺底 + 四四拍', electronic),
];

export function buildExampleScore() {
  return nightFlight();
}

export { INSTRUMENTS, SAMPLE_INFO };
export const RENDER_LIMITS = { maxSeconds: MAX_SECONDS, sampleRate: SR };
