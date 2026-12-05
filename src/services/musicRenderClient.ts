/**
 * 音乐渲染调度：优先用 Worker，Worker 不可用时退回主线程
 */
import { renderScore } from './musicEngine';
import type { MusicScore, RenderedAudio } from './musicEngine';

interface WorkerReply {
  id: number;
  ok: boolean;
  wav?: ArrayBuffer;
  duration?: number;
  error?: string;
}

interface PendingEntry {
  resolve: (audio: RenderedAudio) => void;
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
    if (msg.ok && msg.wav) {
      entry.resolve({
        wav: new Uint8Array(msg.wav),
        duration: msg.duration ?? 0,
        sampleRate: 44100,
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

/** 渲染乐谱，返回 WAV 数据与耗时（秒） */
export async function renderScoreAsync(score: MusicScore): Promise<{ audio: RenderedAudio; elapsed: number }> {
  const started = performance.now();
  const thread = ensureWorker();
  if (!thread) {
    const audio = renderScore(score);
    return { audio, elapsed: (performance.now() - started) / 1000 };
  }
  const id = ++sequence;
  const audio = await new Promise<RenderedAudio>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    thread.postMessage({ id, score });
  });
  return { audio, elapsed: (performance.now() - started) / 1000 };
}
