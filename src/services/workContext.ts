/**
 * 「当前作品」上下文（v5.8.0）
 *
 * 目标：AI 不用每个作品工具都写 `work`。
 * - 请求里带了 work → 当前作品更新成它（后一个覆盖前一个）；
 * - 请求里没带 work → 用当前作品补上；
 * - 两边都没有 → 返回明确错误，让 AI 先问用户或传 work。
 *
 * 存在 localStorage 里，跨会话、跨重启都保留；删/改名作品时由 chatBridge 维护。
 */

const KEY = 'yiyan_current_work_v1';

let cached = '';

export function getCurrentWork(): string {
  if (cached) return cached;
  try {
    cached = (localStorage.getItem(KEY) || '').trim();
  } catch {
    cached = '';
  }
  return cached;
}

export function setCurrentWork(name: string): void {
  const next = (name || '').trim();
  if (!next) return;
  cached = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* 存不进去本次仍生效 */
  }
}

export function clearCurrentWork(): void {
  cached = '';
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
