/**
 * Chat 流式请求（SSE）封装
 */
import type { ToolCallDelta } from '@/services/chatBridge';
import type { ThinkingEffort } from './chatTypes';
import type { ApiContentPart } from './chatUtils';
import { credentialId, pickCredential, replaceCredential, streamTraeChat } from '@/services/aiProviders/trae';
import { notifyTraeCredentialRotated } from '@/services/ai';

/** 判断本轮是否该走 TRAE 通道（凭据格式与 OpenAI 不兼容，需要独立实现）。 */
export function isTraeEndpoint(baseURL: string): boolean {
  return baseURL.includes('trae-api-cn.mchost.guru');
}

/**
 * 单次请求的输出上限（v7.3.0 提到 64000）。
 * TRAE agent_lite 通道单次输出上限是 64K；思考 token 也算在这份额度里，
 * 所以思考模式同样必须传 —— 否则长思考会把默认额度烧完、正文被截断。
 */
const MAX_OUTPUT_TOKENS = 64000;

export interface StreamCallbacks {
  onReasoning: (chunk: string) => void;
  onContent: (chunk: string) => void;
  /** 收到 tool_calls 增量时触发，由调用方累积并执行 */
  onToolCall?: (deltas: ToolCallDelta[]) => void;
  /**
   * v5.6.0：单次请求的 token 用量（额度面板用）。
   * OpenAI 兼容端要 `stream_options.include_usage`，TRAE 由 `token_usage` 事件给。
   */
  onUsage?: (usage: StreamUsage) => void;
}

/** 统一后的用量形状（各家字段名不同，这里抹平） */
export interface StreamUsage {
  input?: number;
  output?: number;
  total?: number;
  /** 命中 prompt 缓存的输入 token */
  cacheHit?: number;
  /** 思考消耗的 token */
  reasoning?: number;
}

/**
 * 流式调用 chat/completions。
 * - messages: 完整对话历史（包含 system/user/assistant/tool 各角色）
 * - toolsPayload: 启用工具的 OpenAI schema 数组；为空数组则不传 tools 字段
 * - finishReason: 输出参数，返回 choices[0].finish_reason（'stop' | 'tool_calls' | 'length' | ...）
 *   调用方据此判断是否需要进入 agent loop
 */
export async function streamChatCompletion(
  baseURL: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: string; content?: string | ApiContentPart[]; tool_calls?: unknown[]; tool_call_id?: string; name?: string }>,
  thinkingEnabled: boolean,
  reasoningEffort: ThinkingEffort | null,
  toolsPayload: Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }>,
  callbacks: StreamCallbacks,
  signal: AbortSignal,
  /** TRAE 多账号时手动指定的账号 uid（其它提供商忽略）。 */
  traeCredentialUid?: string,
): Promise<{ finishReason: string | null }> {
  // TRAE 的请求体与 SSE 事件都不是 OpenAI 形状，交给独立实现；
  // 这里用 baseURL 识别，调用方无需感知 provider 差异。
  if (isTraeEndpoint(baseURL)) {
    return streamTraeCompletion(
      apiKey,
      model,
      messages,
      thinkingEnabled,
      reasoningEffort,
      toolsPayload,
      callbacks,
      signal,
      traeCredentialUid,
    );
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    stream: true,
    // v5.6.0：流式也要 usage（额度面板的输入 token 就靠它，否则只能靠本地估算）
    stream_options: { include_usage: true },
  };

  // 工具 schema（仅在有启用工具时传）
  if (toolsPayload.length > 0) {
    body.tools = toolsPayload;
    // 让模型自主决定何时调用；并行调用让「读多个文件 / 改多个文件」一轮发完
    body.tool_choice = 'auto';
    body.parallel_tool_calls = true;
  }

  // 思考模式参数
  if (thinkingEnabled) {
    body.thinking = { type: 'enabled' };
    if (reasoningEffort) {
      body.reasoning_effort = reasoningEffort;
    }
  } else {
    body.thinking = { type: 'disabled' };
  }

  // 非思考模式下才传 temperature
  if (!thinkingEnabled) {
    body.temperature = 0.7;
  }
  // v7.3.0：思考模式也要给足输出上限（思考 token 与正文共用额度，不传等于吃服务端
  // 默认值 → 思考几万字就把额度烧完、正文还没开始就被截断）。
  body.max_tokens = MAX_OUTPUT_TOKENS;

  // On Android/iOS, CapacitorHttp patches window.fetch to use native HTTP.
  // Native HTTP doesn't support streaming responses (response.body.getReader()).
  // Use the original WebView fetch (saved as CapacitorWebFetch) for streaming.
  const fetchFn = (window as any).CapacitorWebFetch || fetch;

  const response = await fetchFn(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const errData = await response.json().catch(() => ({}));
    throw new Error(errData?.error?.message || `请求失败: ${response.status}`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error('无法读取响应流');

  const decoder = new TextDecoder();
  let buffer = '';
  let finishReason: string | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;
      const data = trimmed.slice(6);
      if (data === '[DONE]') continue;

      try {
        const json = JSON.parse(data);
        // 用量帧通常没有 choices（OpenAI 规范：最后一个 chunk 只带 usage）
        if (json.usage && callbacks.onUsage) {
          const u = json.usage as Record<string, unknown>;
          const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
          callbacks.onUsage({
            input: num(u.prompt_tokens),
            output: num(u.completion_tokens),
            total: num(u.total_tokens),
            cacheHit: num(u.prompt_cache_hit_tokens)
              ?? num((u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens)
              ?? num(u.cached_tokens),
            reasoning: num((u.completion_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens)
              ?? num(u.reasoning_tokens),
          });
        }
        const choice = json.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta;

        // finish_reason 在最后一帧出现
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
        }

        if (!delta) continue;

        // 思维链内容
        if (delta.reasoning_content) {
          callbacks.onReasoning(delta.reasoning_content);
        }
        // 正文内容
        if (delta.content) {
          callbacks.onContent(delta.content);
        }
        // 工具调用增量（流式期间累积）
        if (delta.tool_calls && Array.isArray(delta.tool_calls) && callbacks.onToolCall) {
          callbacks.onToolCall(delta.tool_calls as ToolCallDelta[]);
        }
      } catch {
        // 忽略解析错误
      }
    }
  }

  return { finishReason };
}

/**
 * TRAE 通道的流式实现。
 *
 * 对外契约与上面的 OpenAI 版完全一致（同样的回调、同样的 finishReason），
 * 差别只在协议层：
 * - 凭据是一整包 JSON，不是单个 key
 * - 请求体走 agent 任务通道（消息摊平成 prompt、工具进 MCP 槽位、AES-256-GCM 加封，
 *   由 trae.ts / traeAgentTask.ts 内部完成）
 * - 响应是任务通道 SSE 事件（thought / output / tool_call / token_usage / turn_completion）
 *
 * 流式走**原生插件**（`aiProviders/traeStream.ts`）：请求头里的 User-Agent 等在
 * WebView 的 fetch 里发不出去（禁止请求头 / CORS 预检）→ 只能让原生读流再推回来。
 * 详见 traeAgentTask.ts 顶部注释。
 */
export async function streamTraeCompletion(
  apiKey: string,
  model: string,
  messages: Array<{ role: string; content?: string | ApiContentPart[]; tool_calls?: unknown[]; tool_call_id?: string; name?: string }>,
  thinkingEnabled: boolean,
  reasoningEffort: ThinkingEffort | null,
  toolsPayload: Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }>,
  callbacks: StreamCallbacks,
  signal: AbortSignal,
  traeCredentialUid?: string,
): Promise<{ finishReason: string | null }> {
  const credential = pickCredential(apiKey, traeCredentialUid);
  if (credential === null) {
    throw new Error(
      'TRAE 凭据格式不正确：需要包含 access_token / refresh_token / machine_id / device_id 的 JSON',
    );
  }

  const body: Record<string, unknown> = { messages };

  if (toolsPayload.length > 0) {
    body.tools = toolsPayload;
    body.tool_choice = 'auto';
  }

  if (thinkingEnabled) {
    body.thinking = { type: 'enabled' };
    if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  } else {
    body.temperature = 0.7;
  }
  // v7.3.0：同 OpenAI 分支 —— 思考模式也传，避免思考烧完默认额度后被截断
  body.max_tokens = MAX_OUTPUT_TOKENS;

  // 不传 fetchFn：streamTraeChat 默认走原生流式插件（traeStream.ts）。
  // ⚠️ 别改回 CapacitorWebFetch —— TRAE 必需的 User-Agent / X-Device-Id 在 WebView
  // fetch 里发不出去，加一个头就换一个 Failed to fetch。
  return streamTraeChat({
    credential,
    model,
    body,
    signal,
    callbacks: {
      onReasoning: callbacks.onReasoning,
      onContent: callbacks.onContent,
      onToolCall: (deltas) => callbacks.onToolCall?.(deltas as ToolCallDelta[]),
      onUsage: (usage) => callbacks.onUsage?.(usage),
    },
    // 续期写回：按续期前的 credentialId 定位那一行（token 已轮换，不能拿新值反推）
    onCredentialRotated: (next) => notifyTraeCredentialRotated(replaceCredential(apiKey, next, credentialId(credential))),
  });
}