/**
 * 音乐渲染调度：优先用 Worker，Worker 不可用时退回主线程
 *
 * v5.10.0 起主路径是「合成 + 编码一次做完」：worker 直接回 mp3 字节，
 * 上层拿到的就已经是能落盘、能播放的文件，没有 wav 中间态。
 */
import { renderScore, renderScorePcm } from './musicEngine';
import type { MusicScore, RenderedAudio } from './musicEngine';
import { encodeMp3, type Mp3Bitrate } from './musicEncoder';
import { floatPcmStats } from './musicScoreTools';

interface WorkerReply {
  id: number;
  ok: boolean;
  wav?: ArrayBuffer;
  mp3?: ArrayBuffer;
  duration?: number;
  stats?: { peakDb: number; clipping: number };
  error?: string;
}

interface Payload {
  wav?: Uint8Array;
  mp3?: Uint8Array;
  duration: number;
  stats?: { peakDb: number; clipping: number };
}

interface PendingEntry {
  resolve: (payload: Payload) => void;
  reject: (error: Error) => void;
}

let worker: Worker | null = null;
let workerBroken = false;
let sequence = 0;
const pending = new Map<number, PendingEntry>();

function failAll(message: string): void {
  for (const entry of pending.values()) entry.reject(new Error(message));
  pending.clear();
}

function ensureWorker(): Worker | null {
  if (workerBroken) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL('./musicRenderWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    workerBroken = true;
    return null;
  }
  worker.onmessage = (event: MessageEvent<WorkerReply>) => {
    const msg = event.data;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok && (msg.wav || msg.mp3)) {
      entry.resolve({
        wav: msg.wav ? new Uint8Array(msg.wav) : undefined,
        mp3: msg.mp3 ? new Uint8Array(msg.mp3) : undefined,
        duration: msg.duration ?? 0,
        stats: msg.stats,
      });
    } else {
      entry.reject(new Error(msg.error || '渲染失败'));
    }
  };
  worker.onerror = () => {
    workerBroken = true;
    worker = null;
    failAll('渲染线程异常，请重试');
  };
  return worker;
}

/** 主线程兜底：合成 + 编码都在当前线程跑（Worker 起不来时才走） */
async function renderInline(score: MusicScore, bitrate: Mp3Bitrate): Promise<Payload> {
  const pcm = renderScorePcm(score);
  const stats = floatPcmStats(pcm.left, pcm.right);
  const mp3 = await encodeMp3(pcm.left, pcm.right, pcm.sampleRate, bitrate);
  return { mp3, duration: pcm.duration, stats };
}

async function request(score: MusicScore, bitrate?: Mp3Bitrate): Promise<Payload> {
  const thread = ensureWorker();
  if (!thread) {
    if (bitrate) return renderInline(score, bitrate);
    const audio = renderScore(score);
    return { wav: audio.wav, duration: audio.duration };
  }
  const id = ++sequence;
  return new Promise<Payload>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    thread.postMessage({ id, score, bitrate });
  });
}

/**
 * 渲染成 MP3（主路径）。
 * 压缩是自动的：调用方不用传质量，默认 96k 迭代试听够用；交付传 128。
 */
export async function renderMp3Async(
  score: MusicScore,
  bitrate: Mp3Bitrate = 96,
): Promise<{ mp3: Uint8Array; duration: number; elapsed: number; stats?: { peakDb: number; clipping: number } }> {
  const started = performance.now();
  const payload = await request(score, bitrate);
  if (!payload.mp3) throw new Error('渲染线程没有返回音频数据');
  return {
    mp3: payload.mp3,
    duration: payload.duration,
    elapsed: (performance.now() - started) / 1000,
    stats: payload.stats,
  };
}

/** 渲染成 WAV：只在需要无损/兼容老作品时用 */
export async function renderScoreAsync(score: MusicScore): Promise<{ audio: RenderedAudio; elapsed: number }> {
  const started = performance.now();
  const payload = await request(score);
  if (!payload.wav) throw new Error('渲染线程没有返回音频数据');
  return {
    audio: { wav: payload.wav, duration: payload.duration, sampleRate: 44100 },
    elapsed: (performance.now() - started) / 1000,
  };
}
