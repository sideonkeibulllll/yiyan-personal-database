/**
 * 上下文压缩（v5.6.0）
 *
 * 对标 AI IDE 的 auto-compact：**只有聊到接近上限才动手**，而且是用模型自己
 * 把较早的对话总结成一段摘要，而不是粗暴地按条数/字符数砍掉。
 *
 * 为什么不按字符砍：砍掉的是「前缀」，而 prompt cache 靠的正是前缀稳定。
 * 每轮都改前缀 = 每轮都缓存未命中，反而更贵，模型还会莫名失忆。
 *
 * 这套的取舍（照 Claude Code 的经验）：
 * - 触发点 = prompt 上限的 90%，平时一次都不压；
 * - 摘要是一次额外的模型请求（走当前模型）；
 * - 摘要是有损的：早期细节会只剩摘要里留下的部分 —— 所以提示词里强制保留
 *   「文件路径 / 已完成 / 未完成 / 关键决定」这些后面还要用的东西。
 */
import type { ChatMessage } from './chatTypes';
import { estimateTokens } from '@/utils/modelContext';
import { liteRequestText, resolveLiteEndpoint } from '@/services/liteAiCall';

export interface CompactionResult {
  summary: string;
  /** 被摘要掉的消息条数 */
  coveredCount: number;
  /** 分界消息 id（含这条在内都已进摘要） */
  upToMsgId: string;
}

/** 压缩后保留最近多少比例的预算给「原文」 */
const KEEP_RATIO = 0.35;

const SUMMARY_SYSTEM = `你是一个对话压缩器。把用户提供的「较早对话」压成一份可以直接接着干活的摘要。

必须保留：
1. 用户的核心目标与硬性约束（尽量保留原话里的关键词）
2. 已经完成的事：改过/写过哪些文件、做到哪一步、用过哪些工具
3. 重要决定与原因，以及已经被排除的方案
4. 未完成的事项与下一步
5. 关键标识：作品名、文件路径、ID、日期、数字、配置项

不要保留：寒暄、重复表述、工具返回的原始 JSON、思考过程细节、与目标无关的闲聊。

直接输出摘要正文，不要任何前言或标题，长度不超过 1200 字。`;

/** 单条消息折算成 token（正文 + 思考，粗略） */
function messageTokens(m: ChatMessage): number {
  return estimateTokens((m.content || '') + (m.reasoningContent || ''));
}

/** 把消息渲染成给摘要模型看的文本（工具结果截断，避免摘要请求本身爆） */
function renderForSummary(messages: ChatMessage[]): string {
  return messages.map(m => {
    const who = m.role === 'user'
      ? '用户'
      : m.role === 'assistant'
        ? '助手'
        : `工具(${m.toolName ?? 'unknown'})`;
    const body = m.role === 'tool'
      ? (m.content || '').slice(0, 500)
      : (m.content || '');
    return `【${who}】${body}`.trim();
  }).join('\n\n');
}

/**
 * 判断是否该压缩，并在需要时执行一次。
 *
 * @param messages 当前会话全部消息
 * @param modelValue 模型选择值（`providerId::model` 或空 = 全局默认）
 * @param budgetTokens 当前通道的 prompt 上限
 * @returns 需要压缩时返回结果；不需要 / 没得压 / 失败都返回 null
 */
export async function maybeCompact(params: {
  messages: ChatMessage[];
  modelValue: string;
  budgetTokens: number;
  signal?: AbortSignal;
  /** 触发比例（默认 0.9） */
  thresholdRatio?: number;
}): Promise<CompactionResult | null> {
  const { messages, modelValue, budgetTokens, signal } = params;
  const threshold = params.thresholdRatio ?? 0.9;
  if (messages.length < 6) return null;

  const used = messages.reduce((sum, m) => sum + messageTokens(m), 0);
  if (used < budgetTokens * threshold) return null;

  // 从后往前保留最近 KEEP_RATIO 的预算，切点落在 user 边界（不拆一问一答）
  const keepBudget = budgetTokens * KEEP_RATIO;
  let keepFrom = messages.length;
  let acc = 0;
  while (keepFrom > 0 && acc < keepBudget) {
    keepFrom -= 1;
    acc += messageTokens(messages[keepFrom]);
  }
  while (keepFrom > 0 && messages[keepFrom].role !== 'user') keepFrom -= 1;
  if (keepFrom <= 1) return null; // 没有可压缩的早期内容

  const covered = messages.slice(0, keepFrom);
  const upToMsgId = covered[covered.length - 1]?.id;
  if (!upToMsgId) return null;

  const endpoint = resolveLiteEndpoint(modelValue);
  const summary = await liteRequestText(endpoint, {
    systemPrompt: SUMMARY_SYSTEM,
    userMessage: renderForSummary(covered),
    temperature: 0.3,
    maxTokens: 2000,
    // 摘要不需要思考，省一轮 token 和时间
    thinking: { enabled: false },
    timeoutMs: 120_000,
    stream: false,
    signal,
  });

  const text = (summary || '').trim();
  if (text.length < 50) return null; // 明显失败，别把空摘要写进会话

  return { summary: text, coveredCount: covered.length, upToMsgId };
}

/**
 * 按压缩记录裁剪历史：只发「摘要 + 分界点之后的消息」。
 *
 * 分界消息如果已经不在（用户删了那段），返回原样，避免把整个上下文发丢。
 */
export function applyCompaction(
  messages: ChatMessage[],
  compaction: { upToMsgId: string; summary: string } | undefined,
): { messages: ChatMessage[]; summary: string | null } {
  if (!compaction) return { messages, summary: null };
  const idx = messages.findIndex(m => m.id === compaction.upToMsgId);
  if (idx < 0) return { messages, summary: null };
  return { messages: messages.slice(idx + 1), summary: compaction.summary };
}
