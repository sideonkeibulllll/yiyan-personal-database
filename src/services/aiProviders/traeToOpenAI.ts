/**
 * SOLO → OpenAI 协议转换（v7.0.3）
 *
 * ## 为什么需要这一层
 *
 * 我们想让 DSH Go 这类标准客户端白嫖 TRAE 的免费额度。链路是：
 *
 *   DSH Go ──OpenAI /v1──> 记忆库本地服务 ──SOLO──> TRAE
 *
 * 上行（OpenAI → TRAE）在 `traeAgentTask.ts`（agent 任务通道），下行（TRAE → OpenAI）是这里。
 *
 * ## SOLO 的真实形态（2026-12-12 实测，别凭想象改）
 *
 * TRAE 的 `output` 事件长这样：
 *
 * ```json
 * {"response":"","tool_calls":[
 *   {"index":0,"id":"call_799a1b308ab34e77a708e1d5","type":"function",
 *    "function_call":{"name":"get_weather","arguments":"","partial_arguments":null}}
 * ]}
 * ```
 *
 * 三个关键事实：
 * 1. **`index` 和 `id` 都是服务端给的**，不用我们自己编。但 `id` **只在第一帧有值**，
 *    后续分片是空串 —— 所以这里要「有 id 才带」。
 * 2. `arguments` 是**增量分片**（第一帧空串，后面才补 JSON）。
 * 3. 调工具时 `done` 的 `finish_reason` 依然是 `stop`，不是 OpenAI 的 `tool_calls`。
 *    所以 finish_reason 得由我们自己按「本轮有没有吐过 tool_calls」推断。
 */

/** OpenAI 流里的一帧（写完就是 `data: {...}\n\n`） */
interface ChatCompletionChunk {
  id: string
  object: 'chat.completion.chunk'
  created: number
  model: string
  system_fingerprint?: string
  choices: Array<{
    index: number
    delta: Record<string, unknown>
    finish_reason: string | null
    logprobs?: null
  }>
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    /** OpenAI 官方形状：命中缓存的输入 token（v7.0.4） */
    prompt_tokens_details?: { cached_tokens: number }
    /** DeepSeek 形状（DSH 这类客户端可能认这两个） */
    prompt_cache_hit_tokens?: number
    prompt_cache_miss_tokens?: number
    /** Anthropic 形状（个别客户端从字段名推导） */
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  }
}

/** SOLO 的一件工具调用（已由 trae.ts 的 normalizeToolCalls 规整过） */
interface SoloToolCall {
  index?: number
  id?: string
  type?: string
  function?: {
    name?: string
    arguments?: string
    [key: string]: unknown
  }
}

/** 生成本次补全的 id（客户端一般只拿去串日志，不校验） */
function makeCompletionId(): string {
  return `chatcmpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 把 SOLO 的增量回调拼成 OpenAI SSE 文本帧。
 *
 * 用法：
 * ```ts
 * const writer = new OpenAiChunkWriter(model)
 * enqueue(writer.head())
 * enqueue(writer.content(text))
 * enqueue(writer.finish(traeFinishReason))
 * enqueue(OpenAiChunkWriter.done())
 * ```
 */
export class OpenAiChunkWriter {
  readonly id: string
  private readonly model: string
  private readonly created: number
  private sentHead = false
  private sawToolCalls = false
  private sawContent = false

  constructor(model: string) {
    this.id = makeCompletionId()
    this.model = model
    this.created = Math.floor(Date.now() / 1000)
  }

  /** 序列化一帧为 SSE 文本 */
  private frame(delta: Record<string, unknown>, finishReason: string | null): string {
    const chunk: ChatCompletionChunk = {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
    return `data: ${JSON.stringify(chunk)}\n\n`
  }

  /** 首帧：只宣告角色。重复调用只返回空串 */
  head(): string {
    if (this.sentHead) return ''
    this.sentHead = true
    return this.frame({ role: 'assistant', content: '' }, null)
  }

  /** 正文增量 */
  content(text: string): string {
    if (!text) return ''
    this.sawContent = true
    return this.head() + this.frame({ content: text }, null)
  }

  /**
   * 思维链增量。
   *
   * 字段名用 `reasoning_content` —— DeepSeek 系客户端（含 DSH）认这个；
   * OpenAI 官方没有该字段，但没人会因为它报错。
   */
  reasoning(text: string): string {
    if (!text) return ''
    return this.head() + this.frame({ reasoning_content: text }, null)
  }

  /**
   * 工具调用增量。
   *
   * SOLO 的 `function_call` 要摊平成 OpenAI 的 `function`；
   * `id` 只有第一帧有，后续分片不能重复带（否则 DSH 会当成新调用）。
   */
  toolCalls(rawCalls: unknown[]): string {
    if (!Array.isArray(rawCalls) || rawCalls.length === 0) return ''
    this.sawToolCalls = true
    const toolCalls = rawCalls.map((raw, fallbackIndex) => {
      const call = (typeof raw === 'object' && raw !== null ? raw : {}) as SoloToolCall
      const fn = (call.function ?? {}) as { name?: string; arguments?: string }
      const delta: Record<string, unknown> = {
        index: typeof call.index === 'number' ? call.index : fallbackIndex,
        type: 'function',
        function: {
          ...(typeof fn.name === 'string' && fn.name.length > 0 ? { name: fn.name } : {}),
          arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
        },
      }
      if (typeof call.id === 'string' && call.id.length > 0) delta.id = call.id
      return delta
    })
    return this.head() + this.frame({ tool_calls: toolCalls }, null)
  }

  /** 收尾帧：finish_reason 按本轮实际内容推断 */
  finish(traeFinishReason: string | null): string {
    let reason: string
    if (this.sawToolCalls) {
      // TRAE 调工具时也给 stop，必须覆盖成 OpenAI 的 tool_calls，否则客户端不会执行工具
      reason = 'tool_calls'
    } else if (traeFinishReason === 'length') {
      reason = 'length'
    } else if (this.sawContent) {
      reason = 'stop'
    } else {
      reason = traeFinishReason ?? 'stop'
    }
    return this.head() + this.frame({}, reason)
  }

  /**
   * 用量帧（OpenAI 规范：最后一帧 choices 为空数组，只带 usage）。
   *
   * `cachedTokens` 是**我们按前缀对齐估算出来的**（v7.0.4）：
   * TRAE 网关的 `cache_read_input_tokens` 恒为 0（不填），但缓存本身真实存在
   * （实测改尾部省 96%、改头部回全价）。不填这个字段，客户端就只能显示「0% 命中」。
   *
   * 为了让不同血统的客户端都能读到，同一份数据按三种常见形状各写一遍：
   *  - `prompt_tokens_details.cached_tokens`（OpenAI 官方）
   *  - `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`（DeepSeek，DSH 大概率认这个）
   * 多出来的字段标准客户端会忽略，不会报错。
   */
  usage(
    input: number | undefined,
    output: number | undefined,
    total?: number,
    cachedTokens?: number,
  ): string {
    const prompt = input ?? 0
    const completion = output ?? 0
    const cached = Math.max(0, Math.min(prompt, Math.round(cachedTokens ?? 0)))
    const chunk: ChatCompletionChunk = {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [],
      usage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total ?? prompt + completion,
        prompt_tokens_details: { cached_tokens: cached },
        prompt_cache_hit_tokens: cached,
        prompt_cache_miss_tokens: prompt - cached,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      },
    }
    return `data: ${JSON.stringify(chunk)}\n\n`
  }

  /** 结束标记 */
  static done(): string {
    return 'data: [DONE]\n\n'
  }
}

/** 非流式响应组装（客户端没开 stream 时用） */
export function buildNonStreamCompletion(
  model: string,
  content: string,
  reasoning: string,
  toolCalls: Array<{ id: string; name: string; arguments: string }>,
  finishReason: string | null,
  usage?: { input?: number; output?: number; total?: number },
  cachedTokens?: number,
): string {
  const message: Record<string, unknown> = { role: 'assistant', content: content || null }
  if (reasoning) message.reasoning_content = reasoning
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }))
    message.content = content || null
  }
  const prompt = usage?.input ?? 0
  const completion = usage?.output ?? 0
  const cached = Math.max(0, Math.min(prompt, Math.round(cachedTokens ?? 0)))
  return JSON.stringify({
    id: makeCompletionId(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : (finishReason ?? 'stop'),
      },
    ],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: usage?.total ?? prompt + completion,
      prompt_tokens_details: { cached_tokens: cached },
      prompt_cache_hit_tokens: cached,
      prompt_cache_miss_tokens: prompt - cached,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    },
  })
}
