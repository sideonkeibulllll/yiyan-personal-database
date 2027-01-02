/**
 * 本地端点 · 服务端 Agent 模式（`POST /v1/agent`，v7.5.0）
 *
 * ## 定位
 *
 * 外部应用（手机上的另一个自己的 App 等）只发一句话 + 本应用访问密钥，
 * **不传 tools、不碰模型**：本端点用设置里的 TRAE 凭据自己跑完整 agent loop：
 *
 *   用户消息 → TRAE（注入对外工具）→ 模型吐 tool_calls
 *   → 端点自己 executeToolCall 执行 → role:'tool' 回填 → 再问 …
 *   → 直到模型不再调工具，把最终答复（OpenAI chat.completion / SSE）返回
 *
 * 与内置 chat 的差异（刻意为之）：
 *  - 不注入任何人格 / Soul / 长期记忆，客户端 messages 原样进入模型；
 *  - 不弹危险操作确认卡片（用户已拍板全放开），但**删除类工具已在目录层扣掉**；
 *  - 会话作用域用 `localapi:<密钥条目id>:<session_id|default>`，不撞主人的聊天会话，
 *    也不会把密钥明文写进 localStorage 的作品映射。
 *
 * 本模块保持**零 Capacitor / React 运行时依赖**（只依赖 trae / traeToOpenAI /
 * localApiTools 这些纯逻辑模块 + 类型），方便脱离安卓做测试。
 */
import {
  credentialId,
  pickCredential,
  replaceCredential,
  streamTraeChat,
} from '@/services/aiProviders/trae'
import { OpenAiChunkWriter, buildNonStreamCompletion } from '@/services/aiProviders/traeToOpenAI'
import {
  buildExternalOpenAiTools,
  externalToolBlockReason,
} from '@/services/localApiTools'
import type { BridgeTool, ToolResult } from '@/services/chatBridge'
import type { LocalApiDeps, LocalApiRequest, LocalApiResult } from '@/services/localApiServer'

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }

/** 允许从外部请求透传给 SOLO 的采样字段（白名单，多一个字段就可能 4001） */
const PASSTHROUGH_FIELDS = [
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'reasoning_effort',
  'thinking',
] as const

/** view_image 产出的图片随下一条 user 多模态消息附上的说明（与内置 chat 同文案） */
function toolImageNote(label?: string): string {
  return `（这是刚读取的图片${label ? `：${label}` : ''}。看完直接回答，不要复述这句说明。）`
}

function errorResult(status: number, message: string, type = 'invalid_request_error'): LocalApiResult {
  return {
    status,
    headers: JSON_HEADERS,
    body: JSON.stringify({ error: { message, type, code: status } }),
  }
}

/** 解析工具参数 JSON 字符串（坏 JSON 当成空对象，别让整轮崩） */
function parseArgs(argsStr: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(argsStr || '{}')
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** 工具结果 → role:'tool' 的 content（与 chatBridge.formatToolResultMessage 同形状） */
function toolResultContent(result: ToolResult): string {
  return result.success
    ? JSON.stringify({ success: true, data: result.data })
    : JSON.stringify({ success: false, error: result.error ?? '工具执行失败' })
}

interface PendingCall {
  id: string
  name: string
  arguments: string
}

/**
 * 累积流式工具调用增量。
 *
 * 与 localApiServer.nonStreamCompletion 同一套「全量帧 / 增量帧都兼容」的逻辑：
 * fragment 以已累积内容开头 → 覆盖，否则追加。
 */
function accumulateToolCalls(calls: Map<number, PendingCall>, rawCalls: unknown[]): void {
  for (const raw of rawCalls) {
    if (typeof raw !== 'object' || raw === null) continue
    const call = raw as { index?: number; id?: string; function?: { name?: string; arguments?: string } }
    let index = typeof call.index === 'number' ? call.index : -1
    if (index < 0) {
      const id = typeof call.id === 'string' ? call.id : ''
      if (id.length > 0) {
        for (const [key, entry] of calls.entries()) {
          if (entry.id === id) {
            index = key
            break
          }
        }
      }
      if (index < 0) index = calls.size
    }
    const current = calls.get(index) ?? { id: '', name: '', arguments: '' }
    if (typeof call.id === 'string' && call.id.length > 0) current.id = call.id
    const name = call.function?.name
    if (typeof name === 'string' && name.length > 0) current.name = name
    const fragment = call.function?.arguments
    if (typeof fragment === 'string' && fragment.length > 0) {
      current.arguments = fragment.startsWith(current.arguments)
        ? fragment
        : current.arguments + fragment
    }
    calls.set(index, current)
  }
}

/** 上限解析：0 = 不限制；非法值走默认；正数按 cap 夹一次（与设置页 / ChatPage 口径一致） */
function normalizeLimit(value: unknown, fallback: number, cap: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return n === 0 ? Number.POSITIVE_INFINITY : Math.min(cap, Math.floor(n))
}

function sanitizeSessionId(raw: unknown): string {
  if (typeof raw !== 'string') return 'default'
  const cleaned = raw.trim().replace(/[^\w.:-]/g, '_').slice(0, 64)
  return cleaned.length > 0 ? cleaned : 'default'
}

interface AgentContext {
  deps: LocalApiDeps
  catalog: BridgeTool[]
  model: string
  messages: Record<string, unknown>[]
  payload: Record<string, unknown>
  credential: NonNullable<ReturnType<typeof pickCredential>>
  onCredentialRotated: (next: NonNullable<ReturnType<typeof pickCredential>>) => void
  scopeId: string
  signal: AbortSignal
  maxIterations: number
  maxToolCalls: number
}

interface AgentOutcome {
  content: string
  reasoning: string
  finishReason: string | null
  usage?: { input?: number; output?: number; total?: number }
}

/**
 * 跑完整个 agent 回环，返回最终轮内容。
 *
 * 流式 / 非流式共用这一份逻辑：中间轮的正文只用于拼 tool_calls 的 assistant 消息，
 * 绝不作为最终答复吐给外部客户端（避免「我这就去查」这种中间话术泄漏）。
 */
async function runAgentLoop(ctx: AgentContext): Promise<AgentOutcome> {
  const { deps, catalog, model, payload, credential, onCredentialRotated, scopeId, signal } = ctx
  const execute = deps.executeExternalTool
  if (execute === undefined) {
    throw new Error('这个版本的本地端点还没接对外工具执行器')
  }

  const allowedNames = new Set(catalog.map((tool) => tool.name))

  // 采样字段白名单（不转发客户端自带的 tools / messages 以外的未知字段）
  const roundBodyBase: Record<string, unknown> = {}
  for (const field of PASSTHROUGH_FIELDS) {
    if (payload[field] !== undefined) roundBodyBase[field] = payload[field]
  }
  if (roundBodyBase.max_completion_tokens !== undefined && roundBodyBase.max_tokens === undefined) {
    roundBodyBase.max_tokens = roundBodyBase.max_completion_tokens
  }
  delete roundBodyBase.max_completion_tokens
  if (roundBodyBase.thinking === undefined && roundBodyBase.reasoning_effort === undefined && roundBodyBase.temperature === undefined) {
    roundBodyBase.temperature = 0.7
  }

  let loopMessages: Record<string, unknown>[] = [...ctx.messages]
  let iteration = 0
  let toolCallsUsed = 0
  let finalContent = ''
  let finalReasoning = ''
  let finishReason: string | null = null
  let hitLimit = false

  let totalInput = 0
  let totalOutput = 0
  let totalTokens = 0
  let sawUsage = false
  const addUsage = (u: { input?: number; output?: number; total?: number }): void => {
    sawUsage = true
    totalInput += u.input ?? 0
    totalOutput += u.output ?? 0
    totalTokens += u.total ?? (u.input ?? 0) + (u.output ?? 0)
  }

  while (iteration < ctx.maxIterations) {
    iteration += 1

    const calls = new Map<number, PendingCall>()
    let roundContent = ''
    let roundReasoning = ''
    let roundFinish: string | null = null

    const result = await streamTraeChat({
      credential,
      model,
      signal,
      onCredentialRotated,
      // 每轮都重新构建 tools：保持工具定义每次都是全新对象，防止任何上游改写 parameters 后
      // 被复用造成二次序列化。
      body: { ...roundBodyBase, messages: loopMessages, tools: buildExternalOpenAiTools(catalog) },
      callbacks: {
        onReasoning: (text) => {
          roundReasoning += text
        },
        onContent: (text) => {
          roundContent += text
        },
        onToolCall: (rawCalls) => {
          accumulateToolCalls(calls, rawCalls)
        },
        onUsage: (u) => {
          addUsage(u)
        },
      },
    })
    roundFinish = result.finishReason

    const resolvedCalls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call], i) => ({
        id: call.id || `call_${Date.now().toString(36)}_${i}_${Math.random().toString(16).slice(2, 10)}`,
        name: call.name,
        arguments: call.arguments || '{}',
      }))
      .filter((call) => call.name.length > 0)

    // 本轮没有工具调用 → 就是最终答复
    if (resolvedCalls.length === 0) {
      finalContent = roundContent
      finalReasoning = roundReasoning
      finishReason = roundFinish ?? 'stop'
      break
    }

    const toolMessages: Record<string, unknown>[] = []
    const media: Array<{ kind: 'image'; dataUrl: string; label?: string }> = []
    const usedNames = new Set<string>()
    let budgetHit = false

    for (const call of resolvedCalls) {
      usedNames.add(call.name)
      const args = parseArgs(call.arguments)
      let toolResult: ToolResult
      const blocked = externalToolBlockReason(call.name, args)

      if (!allowedNames.has(call.name)) {
        toolResult = {
          success: false,
          error: `工具「${call.name}」未对外开放或不存在，调用失败、未执行任何操作`,
        }
      } else if (blocked !== undefined) {
        toolResult = { success: false, error: blocked }
      } else if (toolCallsUsed >= ctx.maxToolCalls) {
        budgetHit = true
        toolResult = { success: false, error: '已达到本次调用的工具调用次数上限，该操作未执行' }
      } else {
        toolCallsUsed += 1
        try {
          toolResult = await execute(call.name, args, scopeId)
        } catch (error) {
          toolResult = {
            success: false,
            error: error instanceof Error ? error.message : '工具执行失败',
          }
        }
      }

      if (toolResult.media !== undefined && toolResult.media.length > 0) {
        media.push(...toolResult.media)
      }
      toolMessages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: toolResultContent(toolResult),
      })
    }

    loopMessages = [
      ...loopMessages,
      {
        role: 'assistant',
        content: roundContent || '',
        ...(roundReasoning ? { reasoning_content: roundReasoning } : {}),
        tool_calls: resolvedCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      },
      ...toolMessages,
    ]

    // view_image 的图不进 tool 消息，改成紧随其后的一条 user 多模态消息
    if (media.length > 0) {
      const label = media.map((item) => item.label).filter(Boolean).join('、')
      loopMessages.push({
        role: 'user',
        content: [
          { type: 'text', text: toolImageNote(label) },
          ...media.map((item) => ({ type: 'image_url', image_url: { url: item.dataUrl } })),
        ],
      })
    }

    // draw_image 是后台任务：等它跑完，把回执作为普通 user 文本追加到尾部
    if (usedNames.has('draw_image') && deps.waitForDrawReceipts !== undefined) {
      try {
        const receipts = await deps.waitForDrawReceipts(scopeId)
        for (const text of receipts) {
          if (text.trim().length > 0) loopMessages.push({ role: 'user', content: text })
        }
      } catch {
        /* 回执拿不到就继续，别让整轮失败 */
      }
    }

    if (budgetHit || iteration >= ctx.maxIterations) {
      hitLimit = true
      finalContent = roundContent
      finalReasoning = roundReasoning
      finishReason = roundFinish ?? 'stop'
      break
    }
  }

  if (hitLimit && finalContent.trim().length === 0) {
    finalContent = '（已达到本次调用的工具调用上限，未能生成最终回答。）'
  }
  if (finishReason === null) finishReason = 'stop'

  return {
    content: finalContent,
    reasoning: finalReasoning,
    finishReason,
    ...(sawUsage ? { usage: { input: totalInput, output: totalOutput, total: totalTokens } } : {}),
  }
}

/**
 * `/v1/agent` 主流程（由 localApiServer.routes 调用；鉴权已在外层完成）。
 *
 * @param keyScopeId 当前密钥条目的稳定 id（`kl_...`，不是密钥明文）
 */
export async function agentCompletions(
  req: LocalApiRequest,
  deps: LocalApiDeps,
  keyScopeId: string,
): Promise<LocalApiResult> {
  const catalog = deps.getExternalTools?.()
  if (catalog === undefined || deps.executeExternalTool === undefined) {
    return errorResult(501, '这个版本的本地端点还没接对外工具能力', 'unsupported_error')
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(req.body || '{}') as Record<string, unknown>
  } catch {
    return errorResult(400, '请求体不是合法 JSON')
  }
  // JSON.parse("null") / "123" / '"str"' 得非对象 → 直接读属性会抛未捕获 TypeError
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return errorResult(400, '请求体必须是 JSON 对象')
  }

  const rawMessages = payload.messages
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return errorResult(400, '缺少 messages（至少一条 user 消息）')
  }
  const messages = rawMessages.filter(
    (message): message is Record<string, unknown> =>
      typeof message === 'object' && message !== null && !Array.isArray(message),
  )
  if (messages.length === 0) {
    return errorResult(400, 'messages 里没有合法的消息对象')
  }

  const requestedModel = typeof payload.model === 'string' ? payload.model.trim() : ''
  const model = requestedModel.length > 0 ? requestedModel : (deps.getDefaultModel?.() ?? '').trim()
  if (model.length === 0) return errorResult(400, '缺少 model，且设置里没有可用的默认模型')

  const rawCredential = deps.getTraeCredentialRaw()
  const credential = pickCredential(rawCredential, deps.getTraePreferredUid?.())
  if (credential === null) {
    return errorResult(
      400,
      '记忆库里没有可用的 TRAE 凭据：请在「设置 → AI 配置」里粘贴 TRAE 凭据 JSON',
      'authentication_error',
    )
  }
  const onCredentialRotated = (next: Parameters<typeof replaceCredential>[1]): void => {
    deps.saveTraeCredential(replaceCredential(rawCredential, next, credentialId(credential)))
  }

  const limits = deps.getToolLimits?.() ?? {}
  const maxIterations = normalizeLimit(limits.maxIterations, 12, 60)
  const maxToolCalls = normalizeLimit(limits.maxToolCalls, 20, 200)
  const scopeId = `localapi:${keyScopeId}:${sanitizeSessionId(payload.session_id)}`

  if (payload.stream !== true) {
    const abort = new AbortController()
    try {
      const outcome = await runAgentLoop({
        deps,
        catalog,
        model,
        messages,
        payload,
        credential,
        onCredentialRotated,
        scopeId,
        signal: abort.signal,
        maxIterations,
        maxToolCalls,
      })
      return {
        status: 200,
        headers: JSON_HEADERS,
        body: buildNonStreamCompletion(
          model,
          outcome.content,
          outcome.reasoning,
          [],
          outcome.finishReason,
          outcome.usage,
          0,
        ),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return errorResult(502, message, 'upstream_error')
    }
  }

  // 流式：立刻发出 SSE 头，内部循环跑完后一次性吐出最终正文（期间每 10 秒发注释帧保活）
  const encoder = new TextEncoder()
  const abort = new AbortController()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = new OpenAiChunkWriter(model)
      const emit = (text: string): void => {
        if (text.length === 0) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          /* 客户端已断开 */
        }
      }
      const heartbeat = setInterval(() => emit(': ping\n\n'), 10_000)
      void (async () => {
        try {
          const outcome = await runAgentLoop({
            deps,
            catalog,
            model,
            messages,
            payload,
            credential,
            onCredentialRotated,
            scopeId,
            signal: abort.signal,
            maxIterations,
            maxToolCalls,
          })
          if (outcome.reasoning.length > 0) emit(writer.reasoning(outcome.reasoning))
          if (outcome.content.length > 0) emit(writer.content(outcome.content))
          emit(writer.finish(outcome.finishReason))
          if (outcome.usage !== undefined) {
            emit(writer.usage(outcome.usage.input, outcome.usage.output, outcome.usage.total, 0))
          }
          emit(OpenAiChunkWriter.done())
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if ((error as Error)?.name !== 'AbortError') {
            emit(`data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`)
            emit(OpenAiChunkWriter.done())
          }
        } finally {
          clearInterval(heartbeat)
          try {
            controller.close()
          } catch {
            /* 已关闭 */
          }
        }
      })()
    },
    cancel() {
      abort.abort()
    },
  })

  return {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
    stream,
  }
}
