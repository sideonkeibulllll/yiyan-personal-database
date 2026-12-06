/**
 * 音乐渲染 Worker
 * 把耗时的合成 + MP3 编码放到后台线程，避免阻塞界面
 */
import { renderScore, renderScorePcm } from './musicEngine';
import type { MusicScore } from './musicEngine';
import { encodeMp3, type Mp3Bitrate } from './musicEncoder';
import { floatPcmStats } from './musicScoreTools';

interface RenderRequest {
  id: number;
  score: MusicScore;
  /** 传了就顺带编 MP3；不传只回 WAV */
  bitrate?: Mp3Bitrate;
}

const ctx = self as unknown as {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<RenderRequest>) => void) | null;
};

ctx.onmessage = async event => {
  const { id, score, bitrate } = event.data;
  try {
    if (bitrate) {
      const pcm = renderScorePcm(score);
      // 有损压缩之后量不出峰值，所以在进编码器之前先量
      const stats = floatPcmStats(pcm.left, pcm.right);
      const mp3 = await encodeMp3(pcm.left, pcm.right, pcm.sampleRate, bitrate);
      const buffer = mp3.buffer as ArrayBuffer;
      ctx.postMessage({ id, ok: true, mp3: buffer, duration: pcm.duration, stats }, [buffer]);
      return;
    }
    const result = renderScore(score);
    const buffer = result.wav.buffer as ArrayBuffer;
    ctx.postMessage({ id, ok: true, wav: buffer, duration: result.duration }, [buffer]);
  } catch (err) {
    ctx.postMessage({ id, ok: false, error: err instanceof Error ? err.message : '渲染失败' });
  }
};
