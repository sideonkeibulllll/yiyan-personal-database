/**
 * 本地 OpenAI 兼容端点（v7.0.3）
 *
 * ## 定位
 *
 * 「记忆库」对外提供一个 `http://127.0.0.1:<port>/v1` 的假 OpenAI 服务，
 * 转发给 TRAE。这样 DSH Go / ChatBox / Cherry Studio 这类标准客户端
 * 都能白嫖我们的 TRAE 免费额度，而它们完全不需要知道 SOLO 协议的存在。
 *
 * 链路：客户端 ──OpenAI /v1──> 本文件 ──SOLO──> TRAE
 *
 * ## 本文件刻意不 import 任何 Capacitor / React 的东西
 *
 * 一切外部依赖都从 {@link LocalApiDeps} 注入，因此这个模块可以原样打包到
 * Node 里做端到端测试（协议层改坏了不用装机就能发现）。
 *
 * 真正把 TCP 请求喂进来的有两位：
 *  - `NativeLocalServer`（安卓，ServerSocket + chunked 流式）
 *  - Node 测试脚本（`node:http`）
 */
import {
  credentialId,
  pickCredential,
  replaceCredential,
  streamTraeChat,
  toTraeModelId,
} from '@/services/aiProviders/trae'
import { OpenAiChunkWriter, buildNonStreamCompletion } from '@/services/aiProviders/traeToOpenAI'

/** 客户端发来的一条请求（已由宿主解析好头部与 body） */
export interface LocalApiRequest {
  method: string
  /** 已解码的路径，含 `/v1` 前缀，不含 query */
  path: string
  headers: Record<string, string>
  body: string
}

/** 我们要回的一条响应 */
export interface LocalApiResult {
  status: number
  headers: Record<string, string>
  /** 一次性 body；与 `stream` 二选一 */
  body?: string
  /** 流式 body（SSE）；有值时忽略 `body` */
  stream?: ReadableStream<Uint8Array>
}

/** 宿主（App / 测试脚本）必须提供的外部能力 */
export interface LocalApiDeps {
  /** 当前 TRAE 凭据整包 JSON（多账号原文） */
  getTraeCredentialRaw: () => string
  /** 手动选中的账号身份（credentialId），可空 */
  getTraePreferredUid?: () => string | undefined
  /** 凭据被续期后写回设置（refresh_token 会轮换，不回写就废） */
  saveTraeCredential: (raw: string) => void
  /** 对外暴露的模型名列表（`/v1/models` 用，也是 UI 里那份） */
  getModels: () => string[]
  /** 访问密钥；返回空串表示没配置 → 一律拒绝（不开放无鉴权端点） */
  getApiKey: () => string
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }

/** 出错时按 OpenAI 的错误形状返回，客户端能直接显示 message */
function errorResult(status: number, message: string, type = 'invalid_request_error'): LocalApiResult {
  return {
    status,
    headers: JSON_HEADERS,
    body: JSON.stringify({ error: { message, type, code: status } }),
  }
}

/**
 * 校验访问密钥。
 *
 * 同时接受两种写法（不同客户端习惯不同）：
 *  - `Authorization: Bearer sk-...`（OpenAI / DSH 默认）
 *  - `x-api-key: sk-...`（Anthropic 系）
 *
 * 没配置密钥时**一律拒绝**：同一台机器上的任何应用都能连 127.0.0.1，
 * 不校验等于把 TRAE 额度开放给全机。
 */
function checkApiKey(headers: Record<string, string>, expected: string): LocalApiResult | null {
  if (expected.length === 0) {
    return errorResult(401, '本地端点还没设置访问密钥：请到「设置 → AI 与提示词 → 本地 AI 端点」生成', 'authentication_error')
  }
  const auth = (headers['authorization'] ?? headers['Authorization'] ?? '').trim()
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : auth
  const alt = (headers['x-api-key'] ?? '').trim()
  const provided = bearer.length > 0 ? bearer : alt
  if (provided === expected) return null
  return errorResult(401, '访问密钥无效：请填记忆库里显示的那串 sk-yiyan-…', 'authentication_error')
}

/** 允许从请求体透传给 SOLO 的字段（白名单：多一个字段就可能 4001） */
const PASSTHROUGH_FIELDS = [
  'messages',
  'tools',
  'tool_choice',
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'reasoning_effort',
  'thinking',
] as const

/** 取一件工具的名字（用于稳定排序） */
function toolNameOf(tool: unknown): string {
  if (typeof tool !== 'object' || tool === null) return ''
  const fn = (tool as { function?: { name?: unknown } }).function
  return fn !== undefined && typeof fn.name === 'string' ? fn.name : ''
}

/**
 * 工具定义按名字排序，保证序列化确定。
 *
 * TRAE SOLO 是按**字节前缀**命中缓存的（命中省 89%~96%）。工具 schema 是
 * prompt 最前面的一段，客户端（比如 DSH）哪怕只是把同一批工具换个顺序发来，
 * 后面的整段对话历史就全部重算。排序一次，这个变量就没了。
 */
function sortToolsByName(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools
  return [...tools].sort((a, b) => {
    const an = toolNameOf(a)
    const bn = toolNameOf(b)
    if (an === bn) return 0
    return an < bn ? -1 : 1
  })
}

/** 把 OpenAI 请求体收敛成 streamTraeChat 的 body */
function toSoloBody(payload: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  for (const key of PASSTHROUGH_FIELDS) {
    if (payload[key] !== undefined) body[key] = payload[key]
  }
  // OpenAI 新版用 max_completion_tokens，TRAE 只认 max_tokens
  if (body.max_completion_tokens !== undefined && body.max_tokens === undefined) {
    body.max_tokens = body.max_completion_tokens
  }
  delete body.max_completion_tokens
  // 工具顺序必须确定，否则客户端换个顺序就把前缀缓存打断
  if (body.tools !== undefined) body.tools = sortToolsByName(body.tools)
  // 非思考模式下给个温和的默认温度，思考模式下传温度会被 TRAE 忽略
  if (body.thinking === undefined && body.reasoning_effort === undefined && body.temperature === undefined) {
    body.temperature = 0.7
  }
  return body
}

/** 判断本轮是否要求流式（OpenAI 默认非流式） */
function wantsStream(payload: Record<string, unknown>): boolean {
  return payload.stream === true
}

/** 组 `/v1/models` 的响应 */
function modelsResult(models: string[]): LocalApiResult {
  const created = Math.floor(Date.now() / 1000)
  return {
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({
      object: 'list',
      data: models.map((id) => ({ id, object: 'model', created, owned_by: 'trae' })),
    }),
  }
}

/**
 * 处理一次请求。
 *
 * 只做路由与协议翻译，不碰任何持久化 —— 凭据读写全交给 deps。
 */
export async function handleLocalApiRequest(
  req: LocalApiRequest,
  deps: LocalApiDeps,
): Promise<LocalApiResult> {
  const method = req.method.toUpperCase()
  const path = req.path.replace(/\/+$/, '') || '/'

  // 健康检查：客户端/浏览器拿来探活，也方便主人自己 curl 验证
  if (path === '/v1' || path === '/v1/' || path === '/' || path === '/health') {
    if (method !== 'GET') return errorResult(405, '只接受 GET')
    return {
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ status: 'ok', service: 'yiyan-local-trae', models: deps.getModels().length }),
    }
  }

  // 健康检查之外一律要鉴权（模型列表也算：它暴露了这台机器能用哪些模型）
  const denied = checkApiKey(req.headers, deps.getApiKey())
  if (denied !== null) return denied

  if (path === '/v1/models') {
    if (method !== 'GET') return errorResult(405, '只接受 GET')
    return modelsResult(deps.getModels())
  }

  if (path === '/v1/chat/completions') {
    if (method !== 'POST') return errorResult(405, '只接受 POST')
    return chatCompletions(req, deps)
  }

  return errorResult(404, `未知路径：${path}`)
}

/** `/v1/chat/completions` 主流程 */
async function chatCompletions(req: LocalApiRequest, deps: LocalApiDeps): Promise<LocalApiResult> {
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(req.body || '{}') as Record<string, unknown>
  } catch {
    return errorResult(400, '请求体不是合法 JSON')
  }

  const messages = payload.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    return errorResult(400, '缺少 messages')
  }

  const model = typeof payload.model === 'string' && payload.model.length > 0 ? payload.model : ''
  if (model.length === 0) return errorResult(400, '缺少 model')

  const rawCredential = deps.getTraeCredentialRaw()
  const credential = pickCredential(rawCredential, deps.getTraePreferredUid?.())
  if (credential === null) {
    return errorResult(
      400,
      '记忆库里没有可用的 TRAE 凭据：请在「设置 → AI 配置」里粘贴 TRAE 凭据 JSON',
      'authentication_error',
    )
  }

  const soloBody = toSoloBody(payload)
  const onCredentialRotated = (next: Parameters<typeof replaceCredential>[1]): void => {
    deps.saveTraeCredential(replaceCredential(rawCredential, next, credentialId(credential)))
  }

  if (!wantsStream(payload)) {
    return nonStreamCompletion(model, soloBody, { credential, onCredentialRotated })
  }

  return streamCompletion(model, soloBody, { credential, onCredentialRotated })
}

interface ChatContext {
  credential: NonNullable<ReturnType<typeof pickCredential>>
  onCredentialRotated: (next: NonNullable<ReturnType<typeof pickCredential>>) => void
}

/** 流式：把 SOLO 回调直接翻译成 OpenAI SSE */
function streamCompletion(
  model: string,
  body: Record<string, unknown>,
  ctx: ChatContext,
): LocalApiResult {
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
      let usage: { input?: number; output?: number; total?: number } | undefined

      void (async () => {
        try {
          const { finishReason } = await streamTraeChat({
            credential: ctx.credential,
            model,
            body,
            signal: abort.signal,
            onCredentialRotated: ctx.onCredentialRotated,
            callbacks: {
              onReasoning: (text) => emit(writer.reasoning(text)),
              onContent: (text) => emit(writer.content(text)),
              onToolCall: (calls) => emit(writer.toolCalls(calls)),
              onUsage: (u) => {
                usage = u
              },
            },
          })
          emit(writer.finish(finishReason))
          if (usage !== undefined) emit(writer.usage(usage.input, usage.output, usage.total))
          emit(OpenAiChunkWriter.done())
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if ((error as Error)?.name !== 'AbortError') {
            // 流已经开始，HTTP 头改不了了 —— 只能往流里塞一条 OpenAI 风格的错误
            emit(`data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`)
            emit(OpenAiChunkWriter.done())
          }
        } finally {
          try {
            controller.close()
          } catch {
            /* 已关闭 */
          }
        }
      })()
    },
    cancel() {
      // 客户端断开 → 立刻掐掉上游，别让 TRAE 继续生成烧额度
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

/** 非流式：内部仍是流式调用，收齐后一次性返回 */
async function nonStreamCompletion(
  model: string,
  body: Record<string, unknown>,
  ctx: ChatContext,
): Promise<LocalApiResult> {
  let content = ''
  let reasoning = ''
  let finishReason: string | null = null
  let usage: { input?: number; output?: number; total?: number } | undefined
  /** index → 累积中的工具调用（arguments 分片要拼） */
  const calls = new Map<number, { id: string; name: string; arguments: string }>()

  try {
    const result = await streamTraeChat({
      credential: ctx.credential,
      model,
      body,
      onCredentialRotated: ctx.onCredentialRotated,
      callbacks: {
        onReasoning: (text) => {
          reasoning += text
        },
        onContent: (text) => {
          content += text
        },
        onToolCall: (rawCalls) => {
          for (const raw of rawCalls as Array<{
            index?: number
            id?: string
            function?: { name?: string; arguments?: string }
          }>) {
            const index = typeof raw.index === 'number' ? raw.index : 0
            const current = calls.get(index) ?? { id: '', name: '', arguments: '' }
            if (typeof raw.id === 'string' && raw.id.length > 0) current.id = raw.id
            const name = raw.function?.name
            if (typeof name === 'string' && name.length > 0) current.name = name
            const fragment = raw.function?.arguments
            if (typeof fragment === 'string' && fragment.length > 0) {
              /* 分片是增量还是全量？实测两种都可能出现：
               *  - 全量帧：fragment 以已累积内容开头 → 覆盖
               *  - 增量帧：否则 → 追加
               * 这样拼出来的 JSON 在两种情况下都正确。 */
              current.arguments = fragment.startsWith(current.arguments)
                ? fragment
                : current.arguments + fragment
            }
            calls.set(index, current)
          }
        },
        onUsage: (u) => {
          usage = u
        },
      },
    })
    finishReason = result.finishReason
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return errorResult(502, message, 'upstream_error')
  }

  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({
      id: call.id || `call_${Math.random().toString(16).slice(2, 18)}`,
      name: call.name,
      arguments: call.arguments || '{}',
    }))
    .filter((call) => call.name.length > 0)

  return {
    status: 200,
    headers: JSON_HEADERS,
    body: buildNonStreamCompletion(model, content, reasoning, toolCalls, finishReason, usage),
  }
}

/** 把 TRAE 的模型名转成 SOLO 真实 id（客户端可能直接传大写 UI 名） */
export function resolveTraeModelId(model: string): string {
  return toTraeModelId(model)
}
