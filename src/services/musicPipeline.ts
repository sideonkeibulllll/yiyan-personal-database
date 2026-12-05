/**
 * 音乐渲染管线
 *
 * 触发条件：作品里写入 score.json（或 *.score.json）。
 * 行为：补 guide.md → 调云端渲染 → 写回 render.wav / render.json。
 * 防抖 + 单作品串行，避免 AI 连续写多个文件时渲染多次。
 */
import { onWorkFileWritten } from './workEvents';
import { ensureMusicGuide } from './musicGuide';
import { loadMusicRenderConfig, renderWorkScore } from './musicRenderService';

const DEBOUNCE_MS = 800;

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const running = new Set<string>();
let initialized = false;

function isScoreFile(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith('render.wav') || lower.endsWith('render.json') || lower.endsWith('guide.md')) return false;
  return lower === 'score.json' || lower.endsWith('.score.json');
}

async function run(work: string, scorePath: string): Promise<void> {
  if (running.has(work)) return;
  running.add(work);
  try {
    await ensureMusicGuide(work);
    const result = await renderWorkScore(work, scorePath);
    if (result.ok) {
      console.info(`[音乐] ${work}/${scorePath} 渲染完成：${((result.bytes ?? 0) / 1024 / 1024).toFixed(1)}MB`);
    } else {
      console.warn(`[音乐] ${work}/${scorePath} 渲染失败：${result.error}`);
    }
  } catch (err) {
    console.warn('[音乐] 渲染管线异常:', err);
  } finally {
    running.delete(work);
  }
}

function schedule(work: string, scorePath: string): void {
  const key = `${work}::${scorePath}`;
  const prev = timers.get(key);
  if (prev) clearTimeout(prev);
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      void run(work, scorePath);
    }, DEBOUNCE_MS),
  );
}

/** 应用启动后调用一次（幂等） */
export function initMusicPipeline(): void {
  if (initialized) return;
  initialized = true;
  onWorkFileWritten((work, path) => {
    if (!isScoreFile(path)) return;
    const cfg = loadMusicRenderConfig();
    if (!cfg.auto) return;
    schedule(work, path);
  });
}
