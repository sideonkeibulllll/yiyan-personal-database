/**
 * 音乐渲染 Worker
 * 把耗时的合成运算放到后台线程，避免阻塞界面
 */
import { renderScore } from './musicEngine';
import type { MusicScore } from './musicEngine';

interface RenderRequest {
  id: number;
  score: MusicScore;
}

const ctx = self as unknown as {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<RenderRequest>) => void) | null;
};

ctx.onmessage = event => {
  const { id, score } = event.data;
  try {
    const result = renderScore(score);
    const buffer = result.wav.buffer as ArrayBuffer;
    ctx.postMessage(
      { id, ok: true, wav: buffer, duration: result.duration },
      [buffer],
    );
  } catch (err) {
    ctx.postMessage({ id, ok: false, error: err instanceof Error ? err.message : '渲染失败' });
  }
};
