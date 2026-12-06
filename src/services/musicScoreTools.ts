/**
 * 乐谱校验与统计（纯函数，不碰文件系统/浏览器）
 *
 * 从 musicRenderTool 拆出来，方便单独测试，也避免工具文件继续膨胀。
 */
import type { MusicScore } from './musicEngine';

export const MAX_TRACKS = 24;
export const MAX_NOTES = 6000;

export interface SectionStat {
  name: string;
  bars: [number, number];
  notes: number;
  range: [number, number] | [];
  density: number;
}

export interface TrackRmsStat {
  track: number;
  instrument: string;
  rmsDb: number;
}

export interface ValidatedScore {
  score: MusicScore;
  noteCount: number;
  instruments: string[];
}

export class MusicInputError extends Error {
  code: string;
  path: string;
  got: unknown;
  expected: string;

  constructor(code: string, path: string, got: unknown, expected: string) {
    super(`${code} at ${path}: got ${JSON.stringify(got)}, expected ${expected}`);
    this.code = code;
    this.path = path;
    this.got = got;
    this.expected = expected;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 校验并补默认值；失败抛 MusicInputError（带 path） */
export function validateScore(raw: Record<string, unknown>): ValidatedScore {
  const tracks = raw.tracks;
  if (!Array.isArray(tracks) || tracks.length === 0) {
    throw new MusicInputError('BAD_TRACKS', 'tracks', tracks, 'non-empty array');
  }
  if (tracks.length > MAX_TRACKS) {
    throw new MusicInputError('TOO_MANY_TRACKS', 'tracks', tracks.length, `<= ${MAX_TRACKS}`);
  }

  let noteCount = 0;
  const instruments: string[] = [];

  tracks.forEach((track, ti) => {
    if (!isPlainObject(track)) {
      throw new MusicInputError('BAD_TRACK', `tracks[${ti}]`, track, 'object');
    }
    const notes = track.notes;
    if (!Array.isArray(notes)) {
      throw new MusicInputError('BAD_NOTES', `tracks[${ti}].notes`, notes, 'array');
    }
    const instrument = String(track.instrument || 'piano').toLowerCase();
    instruments.push(instrument);

    notes.forEach((note, ni) => {
      const base = `tracks[${ti}].notes[${ni}]`;
      if (!isPlainObject(note)) {
        throw new MusicInputError('BAD_NOTE', base, note, 'object');
      }
      const pitch = note.pitch;
      if (typeof pitch !== 'number' || !Number.isInteger(pitch) || pitch < 21 || pitch > 108) {
        throw new MusicInputError('BAD_PITCH', `${base}.pitch`, pitch, 'int 21..108');
      }
      const start = note.start;
      if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) {
        throw new MusicInputError('BAD_START', `${base}.start`, start, 'number >= 0');
      }
      const dur = note.dur;
      if (typeof dur !== 'number' || !Number.isFinite(dur) || dur <= 0) {
        throw new MusicInputError('BAD_DUR', `${base}.dur`, dur, 'number > 0');
      }
      if (note.vel !== undefined) {
        const vel = note.vel;
        if (typeof vel !== 'number' || !Number.isFinite(vel) || vel < 1 || vel > 127) {
          throw new MusicInputError('BAD_VEL', `${base}.vel`, vel, 'int 1..127');
        }
      } else {
        note.vel = 90;
      }
      noteCount += 1;
    });
  });

  if (noteCount === 0) {
    throw new MusicInputError('NO_NOTES', 'tracks', 0, 'at least one note');
  }
  if (noteCount > MAX_NOTES) {
    throw new MusicInputError('TOO_MANY_NOTES', 'tracks', noteCount, `<= ${MAX_NOTES}`);
  }

  const sections = raw.sections;
  if (sections !== undefined) {
    if (!Array.isArray(sections)) {
      throw new MusicInputError('BAD_SECTIONS', 'sections', sections, 'array');
    }
    sections.forEach((section, si) => {
      if (!isPlainObject(section)) {
        throw new MusicInputError('BAD_SECTION', `sections[${si}]`, section, 'object');
      }
      if (typeof section.name !== 'string' || !section.name.trim()) {
        throw new MusicInputError('BAD_SECTION_NAME', `sections[${si}].name`, section.name, 'non-empty string');
      }
      const startBar = section.startBar;
      const endBar = section.endBar;
      if (typeof startBar !== 'number' || !Number.isInteger(startBar) || startBar < 1) {
        throw new MusicInputError('BAD_SECTION_BAR', `sections[${si}].startBar`, startBar, 'int >= 1');
      }
      if (typeof endBar !== 'number' || !Number.isInteger(endBar) || endBar < 1) {
        throw new MusicInputError('BAD_SECTION_BAR', `sections[${si}].endBar`, endBar, 'int >= 1');
      }
      if (endBar < startBar) {
        throw new MusicInputError('BAD_SECTION_RANGE', `sections[${si}]`, [startBar, endBar], 'endBar >= startBar');
      }
    });
  }

  return { score: raw as unknown as MusicScore, noteCount, instruments };
}

/** 按 score.sections 算每段音符数 / 音域 / 密度（4/4 拍，每小节 4 拍） */
export function analyzeSections(score: MusicScore, declared: unknown): SectionStat[] {
  if (!Array.isArray(declared) || declared.length === 0) return [];
  const notes: Array<{ pitch: number; start: number }> = [];
  for (const track of score.tracks) {
    for (const note of track.notes) notes.push({ pitch: note.pitch, start: note.start });
  }
  const out: SectionStat[] = [];
  for (const raw of declared) {
    const section = raw as { name: string; startBar: number; endBar: number };
    const startBeat = (section.startBar - 1) * 4;
    const endBeat = section.endBar * 4;
    const inSection = notes.filter(n => n.start >= startBeat && n.start < endBeat);
    let min = 127;
    let max = 0;
    for (const note of inSection) {
      if (note.pitch < min) min = note.pitch;
      if (note.pitch > max) max = note.pitch;
    }
    const bars = section.endBar - section.startBar + 1;
    out.push({
      name: section.name,
      bars: [section.startBar, section.endBar],
      notes: inSection.length,
      range: inSection.length > 0 ? [min, max] : [],
      density: Number((inSection.length / Math.max(1, bars)).toFixed(1)),
    });
  }
  return out;
}

/** 估算每条轨道的 RMS（dB）：用力度与时长做能量近似，够比较「谁盖过谁」 */
export function estimateTrackRms(score: MusicScore): TrackRmsStat[] {
  let totalBeats = 1;
  for (const track of score.tracks) {
    for (const note of track.notes) totalBeats = Math.max(totalBeats, note.start + note.dur);
  }
  return score.tracks.map((track, index) => {
    let energy = 0;
    for (const note of track.notes) {
      const vel = Math.min(1, Math.max(0.05, (Number(note.vel) || 90) / 127));
      energy += vel * vel * Math.max(0.03, note.dur);
    }
    const rms = Math.sqrt(energy / totalBeats);
    const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -120;
    return {
      track: index,
      instrument: String(track.instrument || 'piano'),
      rmsDb: Number(Math.max(-120, rmsDb).toFixed(1)),
    };
  });
}

/**
 * 16bit PCM WAV → 左右声道浮点（v5.10.0）
 *
 * 只服务于「云端渲染站还是老版本、只回 WAV」这一条兜底路径：
 * 拿到 WAV 后本地再压一遍 MP3，避免 40MB 的中间产物落进作品目录。
 */
export function decodeWavToFloat(wav: Uint8Array): { left: Float32Array; right: Float32Array; sampleRate: number } | null {
  if (wav.length < 44) return null;
  let offset = 12;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataStart = 44;
  let dataLen = Math.max(0, wav.length - 44);
  while (offset + 8 <= wav.length) {
    const id = String.fromCharCode(wav[offset], wav[offset + 1], wav[offset + 2], wav[offset + 3]);
    const size = new DataView(wav.buffer, wav.byteOffset + offset + 4, 4).getUint32(0, true);
    if (id === 'fmt ') {
      channels = new DataView(wav.buffer, wav.byteOffset + offset + 10, 2).getUint16(0, true);
      sampleRate = new DataView(wav.buffer, wav.byteOffset + offset + 12, 4).getUint32(0, true);
      bits = new DataView(wav.buffer, wav.byteOffset + offset + 22, 2).getUint16(0, true);
    } else if (id === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(size, Math.max(0, wav.length - dataStart));
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (bits !== 16 || (channels !== 1 && channels !== 2)) return null;

  const frames = Math.floor(dataLen / (2 * channels));
  if (frames <= 0) return null;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const src = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  for (let i = 0; i < frames; i++) {
    const base = dataStart + i * 2 * channels;
    left[i] = src.getInt16(base, true) / 32768;
    right[i] = channels === 2 ? src.getInt16(base + 2, true) / 32768 : left[i];
  }
  return { left, right, sampleRate };
}

/** 从 16bit PCM WAV 里读峰值/削波数 */
export function pcmStats(wav: Uint8Array): { peakDb: number; clipping: number } {
  if (wav.length < 44) return { peakDb: -120, clipping: 0 };
  let offset = 12;
  let dataStart = 44;
  let dataLen = Math.max(0, wav.length - 44);
  while (offset + 8 <= wav.length) {
    const id = String.fromCharCode(wav[offset], wav[offset + 1], wav[offset + 2], wav[offset + 3]);
    const size = new DataView(wav.buffer, wav.byteOffset + offset + 4, 4).getUint32(0, true);
    if (id === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(size, Math.max(0, wav.length - dataStart));
      break;
    }
    offset += 8 + size + (size % 2);
  }
  let peak = 0;
  let clipping = 0;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  for (let i = dataStart; i + 1 < dataStart + dataLen; i += 2) {
    const v = view.getInt16(i, true);
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
    if (a >= 32767) clipping += 1;
  }
  return {
    peakDb: peak > 0 ? Number((20 * Math.log10(peak / 32768)).toFixed(1)) : -120,
    clipping,
  };
}

/**
 * 浮点干声的峰值/削波统计（v5.10.0）
 *
 * 编码成 mp3 之后没法再从字节里量 peak（是有损压缩后的包络），
 * 所以在合成完、进编码器之前就量掉，字段名和 WAV 时代保持一致，
 * 免得下游 AI 的自检逻辑要改。
 */
export function floatPcmStats(left: Float32Array, right: Float32Array): { peakDb: number; clipping: number } {
  let peak = 0;
  let clipping = 0;
  const scan = (buf: Float32Array) => {
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i];
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      if (a >= 0.999) clipping += 1;
    }
  };
  scan(left);
  scan(right);
  return {
    peakDb: peak > 0 ? Number((20 * Math.log10(peak)).toFixed(1)) : -120,
    clipping,
  };
}
