/**
 * render_music 工具实现（v5.8.0）
 *
 * 一次调用完成：读乐谱（内联或文件）→ 校验 → 本地/云端渲染 → 写 WAV →
 * 写单文件备份 {meta, score} → 生成钢琴卷帘 → 返回统计。
 *
 * 不再靠「写 score.json 触发文件监听 + 轮询 render.json」：
 * AI 拿到返回值就知道有没有成功，失败时带 path 直接 edit_file 改那一行。
 */
import { readWorkTextFull, writeWorkBinary, writeWorkText } from './workLibrary';
import { bytesToBase64 } from './traeImage';
import { renderMp3Async, renderScoreAsync } from './musicRenderClient';
import { renderOnStation, renderOnStationMp3 } from './musicRenderService';
import { encodeMp3, looksLikeMp3, type Mp3Bitrate } from './musicEncoder';
import type { MusicScore } from './musicEngine';
import {
  MusicInputError,
  analyzeSections,
  decodeWavToFloat,
  estimateTrackRms,
  floatPcmStats,
  isPlainObject,
  pcmStats,
  validateScore,
  type SectionStat,
  type TrackRmsStat,
} from './musicScoreTools';

const LOCAL_INSTRUMENTS = new Set(['piano', 'strings', 'pad', 'bass', 'drums']);

export interface RenderMusicArgs {
  work: string;
  engine?: unknown;
  quality?: unknown;
  score?: unknown;
  scorePath?: unknown;
  output?: unknown;
  pianoroll?: unknown;
}

export interface RenderMusicData {
  work: string;
  engine: 'local' | 'cloud';
  quality: 'preview' | 'full';
  /** v5.10.0：默认就是 mp3；只有 output 显式写 .wav 才会是 wav */
  format: 'mp3' | 'wav';
  bitrate?: number;
  audio: string;
  backup: string;
  pianoroll?: string;
  bytes: number;
  duration: number;
  tracks: number;
  notes: number;
  /** 云端 mp3 由渲染站编码，拿不到原始峰值 → 此时不给这个字段 */
  peakDb?: number;
  clipping?: number;
  range: [number, number] | [];
  sections: SectionStat[];
  trackRms: TrackRmsStat[];
  /** trackRms 是估算值，不是采样级 RMS */
  trackRmsNote?: string;
  warnings?: string[];
  elapsed?: number;
}

export type RenderMusicResult =
  | { ok: true; data: RenderMusicData }
  | { ok: false; error: string; data?: Record<string, unknown> };

function slugify(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const safe = (text || 'render').replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim().slice(0, 40);
  return safe || 'render';
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function shortRand(): string {
  return Math.random().toString(36).slice(2, 6);
}

/** 给老作品补一条新用法说明（只补一次；旧的「写文件自动渲染」说明不再生效） */
async function ensureMusicGuideNote(work: string): Promise<void> {
  try {
    const text = (await readWorkTextFull(work, 'guide.md')) || '';
    if (text.includes('render_music')) return;
    const note = [
      '',
      '---',
      '',
      '## 音乐渲染（v5.8.0）',
      '',
      '- 旧用法「写 score.json 自动渲染 / 读 render.json 轮询」已废弃。',
      '- 现在用 `render_music` 工具显式渲染：`engine` 选 local/cloud，`score` 传乐谱对象或 `scorePath` 指文件。',
      '- 每次调用会在 `music/backups/` 留一份 `{meta, score}` 备份；备份文件回传给 render_music 时会自动忽略 meta。',
      '- 失败返回带 `path` 的错误（如 `tracks[2].notes[17].pitch`），直接 edit_file 改那一行再调一次。',
      '',
    ].join('\n');
    await writeWorkText(work, 'guide.md', text ? `${text.trimEnd()}\n${note}` : note, { reason: 'system' });
  } catch {
    /* guide 写不进去不影响渲染 */
  }
}

/** 读乐谱：内联对象 / 作品文件；如果文件是 {meta, score} 备份，自动只取 score */
async function loadScore(work: string, args: RenderMusicArgs): Promise<{ score: Record<string, unknown>; sourcePath: string }> {
  const sourcePath = typeof args.scorePath === 'string' ? args.scorePath.trim() : '';
  const inline = args.score;

  if (inline !== undefined && sourcePath) {
    throw new MusicInputError('SCORE_CONFLICT', 'score', 'both', 'one of score / scorePath');
  }

  let raw: unknown;
  if (inline !== undefined) {
    if (typeof inline === 'string') {
      try {
        raw = JSON.parse(inline);
      } catch {
        throw new MusicInputError('BAD_JSON', 'score', inline.slice(0, 60), 'valid JSON');
      }
    } else {
      raw = inline;
    }
  } else if (sourcePath) {
    const text = await readWorkTextFull(work, sourcePath);
    if (text === null) {
      throw new MusicInputError('SCORE_NOT_FOUND', 'scorePath', sourcePath, 'existing file');
    }
    try {
      raw = JSON.parse(text);
    } catch {
      throw new MusicInputError('BAD_JSON', 'scorePath', sourcePath, 'valid JSON');
    }
  } else {
    throw new MusicInputError('SCORE_REQUIRED', 'score', undefined, 'score or scorePath');
  }

  // 备份文件是 {meta, score}：无论从文件读还是内联传，都只取 score
  if (isPlainObject(raw) && isPlainObject(raw.score) && isPlainObject(raw.meta)) {
    raw = raw.score;
  }

  if (!isPlainObject(raw)) {
    throw new MusicInputError('BAD_SCORE', 'score', raw, 'object with tracks[]');
  }
  return { score: raw, sourcePath };
}

/** 生成钢琴卷帘 PNG（base64，不带 data: 前缀）；浏览器外返回 null */
function drawPianoRoll(score: MusicScore): string | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  const W = 1600;
  const H = 600;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  let minPitch = 127;
  let maxPitch = 0;
  let endBeat = 0;
  for (const track of score.tracks) {
    for (const note of track.notes) {
      if (note.pitch < minPitch) minPitch = note.pitch;
      if (note.pitch > maxPitch) maxPitch = note.pitch;
      endBeat = Math.max(endBeat, note.start + note.dur);
    }
  }
  if (endBeat <= 0) return null;
  const pitchSpan = Math.max(12, maxPitch - minPitch + 1);
  const left = 64;
  const right = W - 24;
  const top = 42;
  const bottom = H - 42;
  const barCount = Math.ceil(endBeat / 4);
  const xOf = (beat: number) => left + (beat / endBeat) * (right - left);
  const yOf = (pitch: number) => bottom - ((pitch - minPitch) / pitchSpan) * (bottom - top);

  ctx.fillStyle = '#111318';
  ctx.fillRect(0, 0, W, H);

  // 小节线
  ctx.strokeStyle = 'rgba(255,255,255,0.10)';
  ctx.lineWidth = 1;
  for (let bar = 0; bar <= barCount; bar++) {
    const x = xOf(bar * 4);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
  }

  // 音高线
  ctx.strokeStyle = 'rgba(255,255,255,0.05)';
  for (let pitch = Math.ceil(minPitch / 12) * 12; pitch <= maxPitch; pitch += 12) {
    const y = yOf(pitch);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
  }

  // section 标记
  const sections = Array.isArray((score as unknown as { sections?: unknown }).sections)
    ? (score as unknown as { sections: Array<{ name: string; startBar: number }> }).sections
    : [];
  ctx.font = '13px system-ui, sans-serif';
  for (const section of sections) {
    const x = xOf((section.startBar - 1) * 4);
    ctx.fillStyle = 'rgba(247,103,7,0.9)';
    ctx.fillRect(x, top - 18, 2, bottom - top + 18);
    ctx.fillText(section.name, x + 5, top - 6);
  }

  // 音符
  const colors = ['#f76707', '#7d9bff', '#48c78e', '#f6c343', '#c084fc', '#f472b6'];
  score.tracks.forEach((track, ti) => {
    ctx.fillStyle = colors[ti % colors.length];
    for (const note of track.notes) {
      const x = xOf(note.start);
      const w = Math.max(2, xOf(note.start + note.dur) - x);
      const y = yOf(note.pitch);
      const h = Math.max(2, (bottom - top) / pitchSpan - 1);
      ctx.fillRect(x, y - h / 2, w, h);
    }
  });

  // 标题与音域
  ctx.fillStyle = 'rgba(255,255,255,0.78)';
  ctx.font = '15px system-ui, sans-serif';
  ctx.fillText(`${score.title || '未命名'} · ${score.tempo || 90} BPM · ${score.tracks.length} 轨`, left, 24);
  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.font = '12px system-ui, sans-serif';
  ctx.fillText(`${minPitch}–${maxPitch}`, 12, top + 4);

  return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
}

/** 工具入口 */
export async function renderMusicInWork(args: RenderMusicArgs): Promise<RenderMusicResult> {
  const work = (args.work || '').trim();
  if (!work) {
    return { ok: false, error: '还没有当前作品，无法保存音频。请先传 work，或先调用一次带 work 的工具。' };
  }

  await ensureMusicGuideNote(work);

  let score: MusicScore;
  let noteCount = 0;
  let instruments: string[] = [];
  let sourcePath = '';
  try {
    const loaded = await loadScore(work, args);
    sourcePath = loaded.sourcePath;
    const validated = validateScore(loaded.score);
    score = validated.score;
    noteCount = validated.noteCount;
    instruments = validated.instruments;
  } catch (err) {
    if (err instanceof MusicInputError) {
      return {
        ok: false,
        error: err.message,
        data: { code: err.code, path: err.path, got: err.got, expected: err.expected },
      };
    }
    return { ok: false, error: err instanceof Error ? err.message : '乐谱读取失败' };
  }

  const engineRaw = typeof args.engine === 'string' ? args.engine.trim().toLowerCase() : '';
  const engine: 'local' | 'cloud' = engineRaw === 'cloud' ? 'cloud' : 'local';

  const title = slugify(score.title);
  const ts = stamp();
  // 压缩是自动的（v5.10.0）：默认出 mp3，调用方和下游 AI 都不用关心；
  // 只有 output 显式写 .wav 才走无损——留给「要再编辑/再压」的极少数场景。
  const outputArg = typeof args.output === 'string' ? args.output.trim() : '';
  const wantsWav = /\.wav$/i.test(outputArg);
  const format: 'mp3' | 'wav' = wantsWav ? 'wav' : 'mp3';
  const output = (() => {
    const base = outputArg || `music/${title}-${ts}.${format}`;
    if (/\.(mp3|wav)$/i.test(base)) return base;
    return `${base}.${format}`;
  })();
  const backup = `music/backups/${ts}-${title}-${shortRand()}.json`;
  const wantPianoroll = args.pianoroll !== false;
  const pngPath = wantPianoroll ? output.replace(/\.(mp3|wav)$/i, '.png') : '';

  const qualityRaw = typeof args.quality === 'string' ? args.quality.trim().toLowerCase() : '';
  // 96k 试听足够分辨音色/力度/平衡，128k 给交付；再往上对合成音色没有可闻收益
  const quality: 'preview' | 'full' = qualityRaw === 'full' ? 'full' : 'preview';
  const bitrate: Mp3Bitrate = quality === 'full' ? 128 : 96;

  let audioBytes: Uint8Array;
  let duration = 0;
  let elapsed: number | undefined;
  let stats: { peakDb: number; clipping: number } | undefined;
  const warnings: string[] = [];

  try {
    if (engine === 'cloud') {
      const cloudMp3 = wantsWav ? null : await renderOnStationMp3(score, bitrate);
      if (cloudMp3 && looksLikeMp3(cloudMp3.mp3)) {
        audioBytes = cloudMp3.mp3;
        duration = cloudMp3.duration;
        if (cloudMp3.peakDb !== undefined && cloudMp3.clipping !== undefined) {
          stats = { peakDb: cloudMp3.peakDb, clipping: cloudMp3.clipping };
        }
      } else {
        // 老渲染站只会回 WAV：本地再压一遍，别让 40MB 中间产物落进作品目录
        const result = await renderOnStation(score);
        duration = result.duration;
        if (wantsWav) {
          audioBytes = result.wav;
          stats = pcmStats(result.wav);
        } else {
          const pcm = decodeWavToFloat(result.wav);
          if (!pcm) throw new Error('渲染站返回的 WAV 解析失败');
          stats = floatPcmStats(pcm.left, pcm.right);
          audioBytes = await encodeMp3(pcm.left, pcm.right, pcm.sampleRate, bitrate);
          warnings.push('渲染站未支持 MP3 直出，已在本机压缩；渲染站更新后会直接传压缩流。');
        }
      }
    } else {
      const unsupported = Array.from(new Set(instruments.filter(name => !LOCAL_INSTRUMENTS.has(name))));
      if (unsupported.length > 0) {
        warnings.push(`local 引擎不支持 ${unsupported.join('、')}，这些轨道会回落成钢琴；最终请用 engine: "cloud"。`);
      }
      if (wantsWav) {
        const result = await renderScoreAsync(score);
        audioBytes = result.audio.wav;
        duration = result.audio.duration;
        elapsed = Number(result.elapsed.toFixed(2));
        stats = pcmStats(result.audio.wav);
      } else {
        const result = await renderMp3Async(score, bitrate);
        audioBytes = result.mp3;
        duration = result.duration;
        elapsed = Number(result.elapsed.toFixed(2));
        stats = result.stats;
      }
    }

    if (format === 'mp3' && !looksLikeMp3(audioBytes)) {
      throw new Error('编码结果异常：拿到的不是合法 MP3（帧头缺失）');
    }
  } catch (err) {
    return { ok: false, error: `渲染失败：${err instanceof Error ? err.message : '未知错误'}` };
  }

  if (!duration) {
    const tempo = Math.min(300, Math.max(20, Number((score as unknown as { tempo?: number }).tempo) || 90));
    let endBeat = 0;
    for (const track of score.tracks) {
      for (const note of track.notes) endBeat = Math.max(endBeat, note.start + note.dur);
    }
    duration = (endBeat * 60) / tempo;
  }

  const sections = analyzeSections(score, (score as unknown as { sections?: unknown }).sections);
  const trackRms = estimateTrackRms(score);

  const meta = {
    createdAt: new Date().toISOString(),
    engine,
    quality,
    format,
    bitrate: format === 'mp3' ? bitrate : undefined,
    work,
    output,
    scorePath: sourcePath || null,
    title: score.title || '',
    bytes: audioBytes.length,
    duration: Number(duration.toFixed(2)),
    tracks: score.tracks.length,
    notes: noteCount,
    peakDb: stats?.peakDb,
    clipping: stats?.clipping,
    warnings: warnings.length > 0 ? warnings : undefined,
  };

  // 每次调用一份独立备份；文件名带时间 + 随机，不覆盖
  try {
    await writeWorkText(
      work,
      backup,
      `${JSON.stringify({ meta, score }, null, 2)}\n`,
      { reason: 'system' },
    );
  } catch (err) {
    return { ok: false, error: `备份写入失败：${err instanceof Error ? err.message : '未知错误'}` };
  }

  try {
    await writeWorkBinary(work, output, bytesToBase64(audioBytes));
    if (pngPath) {
      const png = drawPianoRoll(score);
      if (png) await writeWorkBinary(work, pngPath, png);
    }
  } catch (err) {
    return { ok: false, error: `音频写入失败：${err instanceof Error ? err.message : '未知错误'}` };
  }

  let minPitch = 127;
  let maxPitch = 0;
  for (const track of score.tracks) {
    for (const note of track.notes) {
      if (note.pitch < minPitch) minPitch = note.pitch;
      if (note.pitch > maxPitch) maxPitch = note.pitch;
    }
  }

  return {
    ok: true,
    data: {
      work,
      engine,
      quality,
      format,
      bitrate: format === 'mp3' ? bitrate : undefined,
      audio: output,
      backup,
      pianoroll: pngPath || undefined,
      bytes: audioBytes.length,
      duration: Number(duration.toFixed(2)),
      tracks: score.tracks.length,
      notes: noteCount,
      peakDb: stats?.peakDb,
      clipping: stats?.clipping,
      range: minPitch <= maxPitch ? [minPitch, maxPitch] : [],
      sections,
      trackRms,
      trackRmsNote: '按音符力度与时长估算，用于比较轨道相对大小；不是采样级 RMS',
      warnings: warnings.length > 0 ? warnings : undefined,
      elapsed,
    },
  };
}
