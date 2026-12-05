/**
 * 会话 token 用量记录（v5.6.0）
 *
 * 额度面板要知道「这个对话用了多少上下文」，但服务端只在**每次请求结束时**
 * 给一次 usage（TRAE 的 `token_usage` 事件 / OpenAI 的 `stream_options`）。
 * 所以：
 * - 每次请求拿到 usage 就按会话 id 记下来（localStorage，独立于会话数据库，
 *   和草稿先例一致——高频小数据，不进云备份）；
 * - 界面重进 / 杀进程后仍能显示上次的用量，不用等下一次请求。
 *
 * 注意：这里记的是**最近一次请求**的输入 token（不是累计消耗）。
 * 上下文占用看这个数才对；累计消耗另存 accumulated。
 */
import type { StreamUsage } from '@/features/chat/chatStream';

const USAGE_KEY = 'yiyan_chat_usage_v1';

export interface SessionUsage extends StreamUsage {
  /** 记录时间 */
  at: number;
  /** 本会话累计消耗（每次请求的 input+output 之和） */
  accumulatedInput?: number;
  accumulatedOutput?: number;
  /** 请求轮次 */
  turns?: number;
}

type UsageMap = Record<string, SessionUsage>;

function readAll(): UsageMap {
  try {
    const raw = localStorage.getItem(USAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as UsageMap) : {};
  } catch {
    return {};
  }
}

function writeAll(map: UsageMap): void {
  try {
    localStorage.setItem(USAGE_KEY, JSON.stringify(map));
  } catch {
    /* 配额满就只留内存 */
  }
}

/** 读某个会话的用量记录 */
export function getSessionUsage(sessionId: string): SessionUsage | null {
  if (!sessionId) return null;
  return readAll()[sessionId] ?? null;
}

/**
 * 记录一次请求的用量（合并到该会话）。
 *
 * @param usage 本次请求的 usage（可能只有部分字段）
 */
export function recordSessionUsage(sessionId: string, usage: StreamUsage): SessionUsage | null {
  if (!sessionId) return null;
  const map = readAll();
  const prev = map[sessionId];
  const input = usage.input ?? prev?.input ?? 0;
  const output = usage.output ?? prev?.output ?? 0;
  const next: SessionUsage = {
    input,
    output,
    total: usage.total ?? input + output,
    cacheHit: usage.cacheHit ?? prev?.cacheHit,
    reasoning: usage.reasoning ?? prev?.reasoning,
    at: Date.now(),
    accumulatedInput: (prev?.accumulatedInput ?? 0) + (usage.input ?? 0),
    accumulatedOutput: (prev?.accumulatedOutput ?? 0) + (usage.output ?? 0),
    turns: (prev?.turns ?? 0) + 1,
  };
  map[sessionId] = next;
  writeAll(map);
  return next;
}

/** 清掉某个会话的用量（清空对话时调用，避免显示上一段历史留下的旧数） */
export function clearSessionUsage(sessionId: string): void {
  if (!sessionId) return;
  const map = readAll();
  if (!(sessionId in map)) return;
  delete map[sessionId];
  writeAll(map);
}
