/**
 * 本地音乐合成引擎（从 render-station 移植）
 * 乐谱 JSON → 16bit 立体声 WAV，纯数学运算，零依赖
 * 不依赖 Web Audio / Node API，浏览器与 Worker 均可运行
 */

const SR = 44100;
const TWO_PI = Math.PI * 2;
const MAX_SECONDS = 240;
/** 单音符缓存上限：钢琴计算量大，其余乐器实时计算 */
const VOICE_CACHE_LIMIT = 128;

export interface MusicNote {
  pitch: number;
  start: number;
  dur: number;
  vel?: number;
}

export interface MusicTrack {
  instrument?: 'piano' | 'strings' | 'pad' | 'bass' | 'drums' | string;
  gain?: number;
  pan?: number;
  send?: number;
  notes: MusicNote[];
}

export interface MusicScore {
  title?: string;
  tempo?: number;
  reverb?: number;
  tracks: MusicTrack[];
}

export interface RenderedAudio {
  wav: Uint8Array;
  duration: number;
  sampleRate: number;
}

/**
 * 浮点干声（v5.10.0）
 *
 * 编码成 MP3 时要的是 Float32 而不是 16bit 打包字节：省掉一次
 * int16 往返，也免得编码器再把量化噪声放大一遍。
 * 直线是「合成 → 编码」；WAV 只是 renderScore() 的一个附带出口。
 */
export interface RenderedPcm {
  left: Float32Array;
  right: Float32Array;
  duration: number;
  sampleRate: number;
}

function midiToHz(m: number): number {
  return 440 * Math.pow(2, (m - 69) / 12);
}

/** 确定性伪随机：同一音符每次渲染结果一致，保证可复现 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(midi: number, velBucket: number, salt: number): number {
  return (midi * 73856093) ^ (velBucket * 19349663) ^ (salt * 83492791);
}

/** 抗混叠锯齿波修正项 */
function polyBlep(t: number, dt: number): number {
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

function normalize(buf: Float32Array, gain = 1): Float32Array {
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

/* ---------- 音源 ---------- */

/** 钢琴：加法合成泛音列 + 非谐性 + 击弦噪声 */
function pianoVoice(midi: number, vel: number): Float32Array {
  const f0 = midiToHz(midi);
  const dur = Math.min(3.4, 1.5 + (96 - midi) * 0.03);
  const n = Math.floor(SR * dur);
  const out = new Float32Array(n);
  const rand = mulberry32(hashSeed(midi, Math.round(vel * 8), 7));
  const bright = 0.28 + 0.72 * vel;
  const atk = Math.max(8, Math.floor(0.0035 * SR));

  for (let k = 1; k <= 12; k++) {
    const fk = k * f0 * Math.sqrt(1 + 0.0004 * k * k);
    if (fk > 12000 || fk > SR * 0.45) break;
    const tau = 2.9 / (1 + 0.55 * (k - 1));
    const amp = (1 / Math.pow(k, 1.55)) * Math.pow(bright, 0.75 * k);
    if (amp < 1e-4) break;
    const w = (TWO_PI * fk * (1 + (rand() - 0.5) * 0.0012)) / SR;
    const decay = Math.exp(-1 / (tau * SR));
    const cw = Math.cos(w);
    const sw = Math.sin(w);
    const startPhase = rand() * TWO_PI;
    let s = Math.sin(startPhase);
    let c = Math.cos(startPhase);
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
  const hn = Math.min(n, Math.floor(0.014 * SR));
  const hammer = mulberry32(hashSeed(midi, 3, 11));
  for (let i = 0; i < hn; i++) {
    const t = i / SR;
    out[i] += (hammer() * 2 - 1) * Math.exp(-t / 0.0022) * 0.05 * vel;
  }
  return normalize(out, vel);
}

interface StringOptions {
  attack?: number;
  release?: number;
  cutoff?: number;
  detune?: number;
}

/** 弦乐 / 铺底：三个微失谐锯齿 + 低通 + 慢起音 */
function stringVoice(midi: number, vel: number, durSec: number, opts: StringOptions = {}): Float32Array {
  const attack = opts.attack ?? 0.12;
  const release = opts.release ?? 0.4;
  const cutoff = opts.cutoff ?? 2400 + 1800 * vel;
  const detune = opts.detune ?? 0.0035;
  const f0 = midiToHz(midi);
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(attack * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const a = 1 - Math.exp((-TWO_PI * cutoff) / SR);

  const freqs = [f0, f0 * (1 + detune), f0 * (1 - detune * 0.6)];
  const phases = [0, 0.33, 0.66];
  const dts = freqs.map(f => f / SR);

  let lp1 = 0;
  let lp2 = 0;
  const vibW = (TWO_PI * 5.1) / SR;
  let vibS = 0;
  let vibC = 1;
  const vibCw = Math.cos(vibW);
  const vibSw = Math.sin(vibW);

  for (let i = 0; i < n; i++) {
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;

    const vib = 1 + vibS * 0.0025;
    let x = 0;
    for (let v = 0; v < 3; v++) {
      const dt = dts[v] * vib;
      const p = phases[v];
      x += 2 * p - 1 - polyBlep(p, dt);
      phases[v] = p + dt >= 1 ? p + dt - 1 : p + dt;
    }
    x /= 3;

    lp1 += a * (x - lp1);
    lp2 += a * (lp1 - lp2);
    out[i] = lp2 * env;

    const nv = vibS * vibCw + vibC * vibSw;
    vibC = vibC * vibCw - vibS * vibSw;
    vibS = nv;
  }
  return normalize(out, vel);
}

/** 贝斯：正弦为主，少量锯齿增加存在感 */
function bassVoice(midi: number, vel: number, durSec: number): Float32Array {
  const f0 = midiToHz(midi);
  const release = 0.18;
  const n = Math.floor(SR * (durSec + release));
  const out = new Float32Array(n);
  const atk = Math.max(1, Math.floor(0.008 * SR));
  const rel = Math.max(1, Math.floor(release * SR));
  const dt = f0 / SR;
  const w = (TWO_PI * f0) / SR;
  const a = 1 - Math.exp((-TWO_PI * 320) / SR);
  let phase = 0;
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const tail = n - i;
    let env = i < atk ? i / atk : 1;
    if (tail < rel) env *= tail / rel;
    env *= 0.72 + 0.28 * Math.exp(-i / (0.35 * SR));
    const saw = 2 * phase - 1 - polyBlep(phase, dt);
    phase = phase + dt >= 1 ? phase + dt - 1 : phase + dt;
    lp += a * (saw - lp);
    out[i] = (Math.sin(w * i) * 0.85 + lp * 0.35) * env;
  }
  return normalize(out, vel);
}

/** 鼓组：纯合成，不依赖采样 */
function drumVoice(midi: number, vel: number): Float32Array {
  const isKick = midi === 35 || midi === 36;
  const isSnare = midi === 37 || midi === 38 || midi === 40;
  const isClosedHat = midi === 42 || midi === 44;
  const isOpenHat = midi === 46;
  const isCymbal = midi >= 49 && midi <= 59;

  if (!isKick && !isSnare && !isClosedHat && !isOpenHat && !isCymbal) {
    // 其余键位当作通鼓
    const n = Math.floor(SR * 0.4);
    const out = new Float32Array(n);
    const f0 = 140 + (midi - 41) * 12;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const f = f0 * (1 + 0.6 * Math.exp(-t / 0.05));
      out[i] = Math.sin(TWO_PI * f * t) * Math.exp(-t / 0.18);
    }
    return normalize(out, vel);
  }

  const dur = isKick ? 0.5 : isSnare ? 0.35 : isCymbal ? 1.4 : isOpenHat ? 0.32 : 0.08;
  const n = Math.floor(SR * dur);
  const out = new Float32Array(n);
  const rand = mulberry32(hashSeed(midi, 5, 23));
  let phase = 0;

  if (isKick) {
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const f = 45 + 95 * Math.exp(-t / 0.045);
      phase += (TWO_PI * f) / SR;
      const click = i < 0.004 * SR ? (rand() * 2 - 1) * 0.4 * (1 - i / (0.004 * SR)) : 0;
      out[i] = Math.sin(phase) * Math.exp(-t / 0.3) + click;
    }
    return normalize(out, vel);
  }

  let lp = 0;
  const hpA = 1 - Math.exp((-TWO_PI * (isSnare ? 900 : 6500)) / SR);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const noise = rand() * 2 - 1;
    lp += hpA * (noise - lp);
    const hp = noise - lp;
    if (isSnare) {
      const tone = Math.sin(TWO_PI * 185 * t) * Math.exp(-t / 0.09) * 0.5;
      out[i] = hp * Math.exp(-t / 0.14) + tone;
    } else if (isCymbal) {
      out[i] = hp * Math.exp(-t / 0.9) * 0.7;
    } else if (isOpenHat) {
      out[i] = hp * Math.exp(-t / 0.25) * 0.6;
    } else {
      out[i] = hp * Math.exp(-t / 0.035) * 0.7;
    }
  }
  return normalize(out, vel);
}

/* ---------- 效果：Schroeder 混响 ---------- */

function reverb(input: Float32Array, offset: number): Float32Array {
  const combDelays = [1116, 1188, 1277, 1356].map(d => d + offset);
  const apDelays = [556, 441, 341].map(d => d + Math.floor(offset / 2));
  const combs = combDelays.map(d => ({ buf: new Float32Array(d), idx: 0, damp: 0 }));
  const allpasses = apDelays.map(d => ({ buf: new Float32Array(d), idx: 0 }));
  const out = new Float32Array(input.length);

  for (let i = 0; i < input.length; i++) {
    const x = input[i];
    let y = 0;
    for (const c of combs) {
      const s = c.buf[c.idx];
      c.damp = s * 0.72 + c.damp * 0.28;
      c.buf[c.idx] = x + c.damp * 0.83;
      c.idx = c.idx + 1 === c.buf.length ? 0 : c.idx + 1;
      y += s;
    }
    y /= combs.length;
    for (const a of allpasses) {
      const s = a.buf[a.idx];
      a.buf[a.idx] = y + s * 0.5;
      y -= s * 0.5;
      a.idx = a.idx + 1 === a.buf.length ? 0 : a.idx + 1;
    }
    out[i] = y;
  }
  return out;
}

/* ---------- 渲染主流程 ---------- */

function validate(score: MusicScore): number {
  if (!score || typeof score !== 'object') throw new Error('乐谱必须是一个 JSON 对象');
  if (!Array.isArray(score.tracks) || score.tracks.length === 0) throw new Error('至少需要一个音轨（tracks）');
  if (score.tracks.length > 32) throw new Error('音轨数量不能超过 32');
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

const voiceCache = new Map<string, Float32Array>();

function getPiano(midi: number, vel: number): Float32Array {
  const vb = Math.round(vel * 8);
  const key = `${midi}:${vb}`;
  const hit = voiceCache.get(key);
  if (hit) return hit;
  const buf = pianoVoice(midi, vb / 8);
  if (voiceCache.size >= VOICE_CACHE_LIMIT) {
    const oldest = voiceCache.keys().next().value;
    if (oldest !== undefined) voiceCache.delete(oldest);
  }
  voiceCache.set(key, buf);
  return buf;
}

/** 合成主流程：返回浮点干声（左右声道），不做位深打包 */
export function renderScorePcm(score: MusicScore): RenderedPcm {
  validate(score);
  const tempo = Math.min(300, Math.max(20, Number(score.tempo) || 90));
  const beatSec = 60 / tempo;
  const tracks = score.tracks;

  let endBeat = 0;
  for (const t of tracks) {
    for (const nt of t.notes) {
      const end = nt.start + nt.dur;
      if (end > endBeat) endBeat = end;
    }
  }
  if (endBeat <= 0) throw new Error('乐谱里没有可用的音符');

  const tail = 3.4;
  const totalSec = Math.min(MAX_SECONDS, endBeat * beatSec + tail);
  const N = Math.ceil(totalSec * SR);

  const dryL = new Float32Array(N);
  const dryR = new Float32Array(N);
  const send = new Float32Array(N);

  for (const t of tracks) {
    const inst = String(t.instrument || 'piano').toLowerCase();
    const gain = Math.min(2, Math.max(0, Number(t.gain) || 0.8));
    const pan = Math.min(1, Math.max(-1, Number(t.pan) || 0));
    const sendAmt = Math.min(1, Math.max(0, t.send ?? 0.25));
    const gl = Math.cos(((pan + 1) * Math.PI) / 4) * gain;
    const gr = Math.sin(((pan + 1) * Math.PI) / 4) * gain;

    for (const nt of t.notes) {
      if (nt.pitch < 21 || nt.pitch > 108) continue;
      const vel = Math.min(1, Math.max(0.05, (Number(nt.vel) || 90) / 127));
      const durSec = nt.dur * beatSec;
      let buf: Float32Array;
      if (inst === 'strings') {
        buf = stringVoice(nt.pitch, vel, durSec, { attack: 0.12, release: 0.42, cutoff: 2200 + 2000 * vel });
      } else if (inst === 'pad') {
        buf = stringVoice(nt.pitch, vel, durSec, { attack: 0.55, release: 1.2, cutoff: 1100, detune: 0.006 });
      } else if (inst === 'bass') {
        buf = bassVoice(nt.pitch, vel, durSec);
      } else if (inst === 'drums') {
        buf = drumVoice(nt.pitch, vel);
      } else {
        buf = getPiano(nt.pitch, vel);
      }

      const i0 = Math.floor(nt.start * beatSec * SR);
      const len = Math.min(buf.length, N - i0);
      for (let i = 0; i < len; i++) {
        const v = buf[i];
        dryL[i0 + i] += v * gl;
        dryR[i0 + i] += v * gr;
        send[i0 + i] += v * sendAmt;
      }
    }
  }

  const wetL = reverb(send, 0);
  const wetR = reverb(send, 23);
  const wet = Math.min(0.85, Math.max(0, score.reverb ?? 0.34));

  let peak = 0;
  for (let i = 0; i < N; i++) {
    dryL[i] += wetL[i] * wet;
    dryR[i] += wetR[i] * wet;
    const a = dryL[i] < 0 ? -dryL[i] : dryL[i];
    const b = dryR[i] < 0 ? -dryR[i] : dryR[i];
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }

  // 收尾淡出
  const fadeN = Math.min(N, Math.floor(2.6 * SR));
  for (let i = 0; i < fadeN; i++) {
    const f = Math.pow(i / fadeN, 1.4);
    dryL[N - 1 - i] *= f;
    dryR[N - 1 - i] *= f;
  }

  const gain = peak > 1e-6 ? 0.9 / peak : 1;
  for (let i = 0; i < N; i++) {
    let l = dryL[i] * gain;
    let r = dryR[i] * gain;
    if (l > 0.999) l = 0.999;
    if (l < -0.999) l = -0.999;
    if (r > 0.999) r = 0.999;
    if (r < -0.999) r = -0.999;
    dryL[i] = l;
    dryR[i] = r;
  }

  return { left: dryL, right: dryR, duration: N / SR, sampleRate: SR };
}

/** 浮点干声 → 16bit 立体声 WAV（仅在需要无损/兼容老作品时用） */
export function renderScore(score: MusicScore): RenderedAudio {
  const pcm = renderScorePcm(score);
  const N = pcm.left.length;
  const bytes = new Uint8Array(N * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < N; i++) {
    view.setInt16(i * 4, Math.round(pcm.left[i] * 32767), true);
    view.setInt16(i * 4 + 2, Math.round(pcm.right[i] * 32767), true);
  }
  return { wav: encodeWav(bytes), duration: pcm.duration, sampleRate: pcm.sampleRate };
}

function encodeWav(pcm: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, SR, true);
  view.setUint32(28, SR * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

/** 示例乐谱：Am9 - Fmaj7 - Cmaj7 - G6 循环 */
export function buildExampleScore(): MusicScore {
  const chords = [
    { piano: [57, 60, 64, 69], strings: [60, 64, 69], bass: 45 },
    { piano: [53, 57, 60, 64], strings: [57, 60, 64], bass: 41 },
    { piano: [55, 60, 64, 67], strings: [60, 64, 67], bass: 48 },
    { piano: [55, 59, 62, 67], strings: [59, 62, 67], bass: 43 },
  ];
  const pattern = [0, 1, 2, 3, 2, 1, 0, 1];
  const vels = [78, 62, 70, 58, 74, 60, 68, 56];
  const tracks: MusicTrack[] = [
    { instrument: 'piano', gain: 0.75, pan: -0.12, send: 0.3, notes: [] },
    { instrument: 'strings', gain: 0.42, pan: 0.25, send: 0.5, notes: [] },
    { instrument: 'bass', gain: 0.55, pan: 0, send: 0.12, notes: [] },
  ];
  let bar = 0;
  for (let round = 0; round < 4; round++) {
    for (const ch of chords) {
      const t0 = bar * 4;
      for (let i = 0; i < pattern.length; i++) {
        tracks[0].notes.push({
          pitch: ch.piano[pattern[i]],
          start: t0 + i * 0.5,
          dur: 1.4,
          vel: vels[i],
        });
      }
      for (const p of ch.strings) {
        tracks[1].notes.push({ pitch: p, start: t0, dur: 3.8, vel: 54 });
      }
      tracks[2].notes.push({ pitch: ch.bass, start: t0, dur: 1.7, vel: 70 });
      tracks[2].notes.push({ pitch: ch.bass, start: t0 + 2, dur: 1.7, vel: 58 });
      bar++;
    }
  }
  return { title: '示例：夜航', tempo: 72, reverb: 0.36, tracks };
}

export const RENDER_LIMITS = { maxSeconds: MAX_SECONDS, sampleRate: SR };
