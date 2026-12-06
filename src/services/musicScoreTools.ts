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

/** 16bit PCM WAV → 22.05kHz 单声道（迭代预览用，体积约为原来的 1/4） */
export function toPreviewWav(wav: Uint8Array): Uint8Array {
  if (wav.length < 44) return wav;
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
      // fmt 块内：+8 audioFormat, +10 channels, +12 sampleRate, +22 bits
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
  if (channels !== 2 || sampleRate !== 44100 || bits !== 16) return wav;

  const frames = Math.floor(dataLen / 4);
  const outFrames = Math.floor(frames / 2);
  if (outFrames <= 0) return wav;
  const out = new Uint8Array(44 + outFrames * 2);
  const outView = new DataView(out.buffer);
  const src = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  outView.setUint32(4, 36 + outFrames * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  outView.setUint32(16, 16, true);
  outView.setUint16(20, 1, true);
  outView.setUint16(22, 1, true);
  outView.setUint32(24, 22050, true);
  outView.setUint32(28, 44100, true);
  outView.setUint16(32, 2, true);
  outView.setUint16(34, 16, true);
  ascii(36, 'data');
  outView.setUint32(40, outFrames * 2, true);

  for (let i = 0; i < outFrames; i++) {
    let sum = 0;
    for (let k = 0; k < 2; k++) {
      const base = dataStart + (i * 2 + k) * 4;
      const l = src.getInt16(base, true);
      const r = src.getInt16(base + 2, true);
      sum += (l + r) * 0.5;
    }
    const v = Math.max(-32768, Math.min(32767, Math.round(sum / 2)));
    outView.setInt16(44 + i * 2, v, true);
  }
  return out;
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
