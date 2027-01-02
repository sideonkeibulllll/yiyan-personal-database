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
 * ## 支持的路由（v7.0.5 / v7.5.0）
 *
 *  - `GET  /v1`                        健康检查（免鉴权）
 *  - `GET  /v1/models`                 模型列表
 *  - `POST /v1/chat/completions`       对话（流式 + 非流式，纯转发）
 *  - `POST /v1/agent`                  v7.5.0：服务端 agent 模式（自动注入对外工具 + 自己执行回环 + 只返回最终答复）
 *  - `POST /mcp`、`POST /v1/mcp`       v7.5.0：标准 MCP（JSON-RPC 2.0 over HTTP，无状态）
 *  - `GET  /v1/tools/prompt`           v7.5.0：人 / 模型可读的对外工具说明书（Markdown，动态生成）
 *  - `POST /v1/images/generations`     文生图 → TRAE seedream
 *  - `GET  /v1/images/content/<id>`    本地图片正文（免鉴权，见下方注释）
 *  - `OPTIONS *`                       跨域预检（免鉴权，给 WebView 插件用）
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
import { agentCompletions } from '@/services/localApiAgent'
import { handleMcpRequest, mcpMethodNotAllowed } from '@/services/localApiMcp'
import { buildToolPromptMarkdown } from '@/services/localApiTools'
import type { BridgeTool, ToolResult } from '@/services/chatBridge'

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
  /** 一次性 body；与 `bodyBase64` / `stream` 三选一 */
  body?: string
  /**
   * 二进制 body（base64）。
   *
   * 宿主必须**先解码成字节**再写 socket，不能当 UTF-8 字符串写出去 ——
   * 否则图片里 0x80 以上的字节会被替换成 U+FFFD，客户端拿到的是废图。
   */
  bodyBase64?: string
  /** 流式 body（SSE）；有值时忽略 `body` */
  stream?: ReadableStream<Uint8Array>
}

/** 宿主「画一张图」的最小能力（协议层不碰 store / Capacitor） */
export interface LocalDrawImageResult {
  bytes: Uint8Array
  /** TRAE 签发的临时下载链（会过期，只在没注入 baseUrl 时兜底给客户端） */
  url: string
  cached: boolean
  uid: string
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
  /**
   * 当前**启用中**的访问密钥明文列表（v7.1.0 多密钥）。
   *
   * 返回空数组表示一把可用的都没有 → 一律拒绝（不开放无鉴权端点）。
   * 停用的密钥不会出现在这里，因此必须同时支持「停用」和「删除」两种语义。
   */
  getApiKeys: () => string[]
  /** 某个密钥通过鉴权时回调（写给 UI 显示「最后使用」；实现方自行节流落盘） */
  onApiKeyUsed?: (key: string) => void
  /**
   * 文生图（`/v1/images/generations` 的后端）。
   *
   * 不注入时该路由回 501 —— 协议层绝不自己去 import `traeImage.ts`，
   * 那边顶层挂着 zustand / Capacitor，一引进来这个模块就没法脱离安卓单测了。
   */
  drawImage?: (options: { prompt: string; imageSize: string; skipCache?: boolean }) => Promise<LocalDrawImageResult>
  /** 本机对外的 Base URL（如 `http://127.0.0.1:4127/v1`），拼接本地图片链用；拿不到就返回 undefined */
  getBaseUrl?: () => string | undefined

  // ── v7.5.0：对外工具能力（/v1/agent、/mcp、/v1/tools/prompt 用） ──

  /**
   * 对外可用工具目录（宿主已过滤过删除类工具，如 `buildExternalCatalog(BRIDGE_TOOLS)`）。
   *
   * 不注入时 `/v1/agent` 与 `/mcp` 回 501、`/v1/tools/prompt` 回 501 ——
   * 协议层不 import chatBridge（那边挂着 store / Capacitor），保持可单测。
   */
  getExternalTools?: () => BridgeTool[]
  /**
   * 执行一个对外工具（宿主接 `executeToolCall`）。
   *
   * @param scopeId 调用方作用域（`localapi:<密钥条目id>:<session>` / `mcp:<密钥条目id>`），
   *   用于隔离「当前作品」等会话状态，**不能**用密钥明文、也不撞主人的聊天会话。
   */
  executeExternalTool?: (name: string, args: Record<string, unknown>, scopeId: string) => Promise<ToolResult>
  /**
   * 把当前密钥明文映射成稳定的**非敏感**作用域 id（用密钥条目的 `kl_...` id）。
   *
   * 拿不到时退回 `unknown`（多个密钥会共用作用域，仅影响工作区记忆，不影响鉴权）。
   */
  getApiKeyScopeId?: (key: string) => string
  /** `/v1/agent` 未指定 model 时用的默认模型（取设置里 TRAE 当前模型） */
  getDefaultModel?: () => string
  /** 工具回环上限（沿用设置里 chat 的 maxIterations / maxToolCalls；0 = 不限制） */
  getToolLimits?: () => { maxIterations?: number; maxToolCalls?: number }
  /**
   * 等待后台绘制任务（draw_image）完成并取走回执文本。
   *
   * 外部 agent 没有 ChatPage 的轮次循环来收后台回执，所以由宿主在每轮工具执行后
   * 调一次：等作用域内任务结束 → takeDrawReceipts → formatDrawReceiptMessage。
   */
  waitForDrawReceipts?: (scopeId: string) => Promise<string[]>
  /** MCP `serverInfo.version`（不传用 '1.0.0'） */
  getServerVersion?: () => string
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }

// ===== 本地图片暂存（/v1/images/content/<id>） =====

/**
 * 生成出来的图暂存在内存，客户端拿 `http://127.0.0.1:<port>/v1/images/content/<id>`。
 *
 * 为什么不直接把 TRAE 的签名链交给客户端：
 *  - 签名链是**临时**的（过期即 404），客户端很可能把它写进自己的聊天历史，隔天就裂
 *  - 本地 id 只要进程活着就一直能读，还顺便省掉一次公网下载
 *
 * 只放内存、不落盘：这些图没有任何持久化语义（要长期留的走作品夹）。
 */
interface StoredImage {
  bytes: Uint8Array
  contentType: string
  at: number
}

const STORED_IMAGES = new Map<string, StoredImage>()
/** 最多留几张（LRU 挤掉最旧的）；每张 1920 方图约几百 KB，24MB 是宽松上限 */
const IMAGE_STORE_MAX_COUNT = 8
const IMAGE_STORE_MAX_BYTES = 24 * 1024 * 1024

/** 按魔数猜类型（TRAE 目前回 jpg，但别赌它永远不变） */
function sniffImageType(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp'
  return 'image/jpeg'
}

/** 随机 id（32 hex）：不可猜即可，这里不是密码学用途 */
function randomImageId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto
  if (cryptoObj !== undefined && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID().replace(/-/g, '')
  }
  return Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2)
}

/** 存一张图，返回它的 id（超限时按写入时间挤掉最旧的） */
function storeImage(bytes: Uint8Array): string {
  const id = randomImageId()
  STORED_IMAGES.set(id, { bytes, contentType: sniffImageType(bytes), at: Date.now() })
  const keys = [...STORED_IMAGES.keys()]
  let total = 0
  for (const key of keys) total += STORED_IMAGES.get(key)?.bytes.length ?? 0
  while (keys.length > 0 && (STORED_IMAGES.size > IMAGE_STORE_MAX_COUNT || total > IMAGE_STORE_MAX_BYTES)) {
    const oldest = keys.shift()
    if (oldest === undefined) break
    total -= STORED_IMAGES.get(oldest)?.bytes.length ?? 0
    STORED_IMAGES.delete(oldest)
  }
  return id
}

function getStoredImage(id: string): StoredImage | undefined {
  const hit = STORED_IMAGES.get(id)
  if (hit !== undefined) hit.at = Date.now()
  return hit
}

/** 字节 → base64（分段拼接，避免超大字符串的 O(n²) 复制） */
function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunk)))
  }
  return btoa(chunks.join(''))
}

// ===== 生图尺寸归一化 =====

/** TRAE 文生图的硬边界（实测：总像素 3686400~16777216） */
const DRAW_MIN_PIXELS = 3_686_400
const DRAW_MAX_PIXELS = 16_777_216
/** 档位下限：TRAE 最小就是 1920 起的方图，比它窄会 400 */
const DRAW_MIN_EDGE = 1920
const DRAW_MAX_EDGE = 4096

function roundTo8(value: number): number {
  return Math.max(8, Math.round(value / 8) * 8)
}

/**
 * 把客户端给的各种尺寸收敛成 TRAE 认的尺寸。
 *
 * 这一步不能省：GPT Image / DALL·E 的标准尺寸是 `1024x1024`，总像素只有下限的
 * 28% —— 原样透传必然 400。这里等比放大到刚好过线，宽高比保持。
 */
export function normalizeImageSize(raw: unknown): string {
  if (typeof raw !== 'string') return '1920x1920'
  const text = raw.trim().toLowerCase()
  if (text.length === 0 || text === 'auto') return '1920x1920'
  // TRAE 原生档位（2k / 3k / 4k）：原样透传，别硬换算成像素
  if (/^[234]k$/.test(text)) return text

  const matched = /^(\d{2,5})x(\d{2,5})$/.exec(text)
  if (matched === null) return '1920x1920'

  let width = Math.min(DRAW_MAX_EDGE, Math.max(64, Number(matched[1])))
  let height = Math.min(DRAW_MAX_EDGE, Math.max(64, Number(matched[2])))

  // 1) 总像素不足 → 等比放大
  if (width * height < DRAW_MIN_PIXELS) {
    const factor = Math.sqrt(DRAW_MIN_PIXELS / (width * height))
    width = roundTo8(width * factor)
    height = roundTo8(height * factor)
  }
  // 2) 窄边不够 1920 → 以窄边为 1920 再放大
  const minEdge = Math.min(width, height)
  if (minEdge < DRAW_MIN_EDGE) {
    const factor = DRAW_MIN_EDGE / minEdge
    width = roundTo8(width * factor)
    height = roundTo8(height * factor)
  }
  // 3) 超上限 → 等比缩回（先不越界，最后再夹一次单边）
  if (width * height > DRAW_MAX_PIXELS) {
    const factor = Math.sqrt(DRAW_MAX_PIXELS / (width * height))
    width = roundTo8(width * factor)
    height = roundTo8(height * factor)
  }
  // 4) 四舍五入可能又掉回下限以下 → 补最后一档
  if (width * height < DRAW_MIN_PIXELS) {
    const factor = Math.sqrt(DRAW_MIN_PIXELS / (width * height))
    width = roundTo8(width * factor)
    height = roundTo8(height * factor)
  }
  // 5) 夹单边后重新校验：极端长宽比（100x4000 这种）夹到 4096 会把总像素压回下限以下，
  //    这种尺寸 TRAE 本来也不收，直接回落方图
  const finalWidth = Math.min(DRAW_MAX_EDGE, width)
  const finalHeight = Math.min(DRAW_MAX_EDGE, height)
  const finalPixels = finalWidth * finalHeight
  if (finalPixels < DRAW_MIN_PIXELS || finalPixels > DRAW_MAX_PIXELS) return '1920x1920'
  return `${finalWidth}x${finalHeight}`
}

/** 出错时按 OpenAI 的错误形状返回，客户端能直接显示 message */
function errorResult(status: number, message: string, type = 'invalid_request_error'): LocalApiResult {
  return {
    status,
    headers: JSON_HEADERS,
    body: JSON.stringify({ error: { message, type, code: status } }),
  }
}

/**
 * 校验访问密钥（v7.1.0：支持多把密钥）。
 *
 * 同时接受两种写法（不同客户端习惯不同）：
 *  - `Authorization: Bearer sk-...`（OpenAI / DSH 默认）
 *  - `x-api-key: sk-...`（Anthropic 系）
 *
 * 一把可用的都没有时**一律拒绝**：同一台机器上的任何应用都能连 127.0.0.1，
 * 不校验等于把 TRAE 额度开放给全机。
 *
 * 返回值里的 `matched` 是命中的那一把（用于回写「最后使用」），失败时为 undefined。
 */
function checkApiKey(
  headers: Record<string, string>,
  keys: string[],
): { denied: LocalApiResult | null; matched: string | undefined } {
  if (keys.length === 0) {
    return {
      denied: errorResult(
        401,
        '本地端点现在没有可用的访问密钥（可能全被停用了）：请到「设置 → AI 与提示词 → 本地 AI 端点」新建一把',
        'authentication_error',
      ),
      matched: undefined,
    }
  }
  const auth = (headers['authorization'] ?? headers['Authorization'] ?? '').trim()
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : auth
  const alt = (headers['x-api-key'] ?? headers['X-Api-Key'] ?? '').trim()
  const provided = bearer.length > 0 ? bearer : alt
  // 定时比较太小题大做（本机回环 + 密钥是高熵随机串），直接 includes
  const matched = provided.length > 0 ? keys.find(key => key === provided) : undefined
  if (matched !== undefined) return { denied: null, matched }
  return {
    denied: errorResult(
      401,
      provided.length === 0
        ? '缺少访问密钥：请在 Authorization: Bearer 或 x-api-key 里带上本应用「本地 AI 端点」里显示的密钥'
        : '访问密钥无效（可能已被停用或删除）：请到记忆库的「本地 AI 端点」核对',
      'authentication_error',
    ),
    matched: undefined,
  }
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

/** 一次请求的「可比较前缀切片」：tools 一段 + 每条 message 各一段 */
interface PromptParts {
  segments: string[]
  totalChars: number
}

/**
 * 上一次请求的前缀切片（估算缓存命中用）。
 *
 * ⚠️ 这是**启发式**，不是服务端真值 —— TRAE 网关的 `cache_read_input_tokens`
 * 恒为 0（不填），但缓存真实存在（实测改尾部省 96%、改头部回全价）。
 * 所以「与上一次请求的最长公共前缀」就是最好的命中估计。
 * 并发请求会互相覆盖（估偏），但方向和量级都对，比让客户端永远显示 0% 有用。
 */
let lastPromptParts: PromptParts | null = null

/**
 * 把请求体摊成可逐段比较的切片（导出供测试用）。
 *
 * ⚠️ 段顺序假设「工具定义在 prompt 最前面」—— 这是主流实现（系统提示之后紧跟
 * 工具 schema，或者工具在最前）。若 TRAE 实际把 tools 放在 system 后面，
 * 那么「system 变了但 tools 没变」时这里会偏乐观地算出一点命中；
 * 量级仍远小于真实续聊（实测：续聊 98.6% vs 改开头 15.5%），够客户端做展示。
 */
export function buildPromptParts(body: Record<string, unknown>): PromptParts {
  const segments: string[] = []
  if (Array.isArray(body.tools)) segments.push(JSON.stringify(body.tools))
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) segments.push(JSON.stringify(message))
  }
  let totalChars = 0
  for (const segment of segments) totalChars += segment.length
  return { segments, totalChars }
}

/** 最长公共前缀（字符数）：先按段比，第一处不同就退到字符级比对（导出供测试用） */
export function commonPrefixChars(a: PromptParts, b: PromptParts): number {
  let matched = 0
  const limit = Math.min(a.segments.length, b.segments.length)
  for (let i = 0; i < limit; i += 1) {
    const left = a.segments[i]!
    const right = b.segments[i]!
    if (left === right) {
      matched += right.length
      continue
    }
    let k = 0
    const max = Math.min(left.length, right.length)
    while (k < max && left.charCodeAt(k) === right.charCodeAt(k)) k += 1
    matched += k
    break
  }
  return matched
}

/** 取走「上一次」的切片，同时把本次登记为新的上一次（请求开始时调用一次） */
function takePreviousParts(current: PromptParts): PromptParts | null {
  const previous = lastPromptParts
  lastPromptParts = current
  return previous
}

/**
 * 按公共前缀比例折服务端给的真实 `prompt_tokens`。
 *
 * 用真值做分母的好处：不用猜「1 个 token 几个字符」，误差只剩
 * 「不同内容之间字符/token 比例的差异」，量级上够客户端展示命中率。
 */
/** 按公共前缀比例折服务端给的真实 `prompt_tokens`（导出供测试用，纯函数） */
export function estimateCachedTokens(
  previous: PromptParts | null,
  current: PromptParts,
  promptTokens: number,
): number {
  if (previous === null || promptTokens <= 0) return 0
  const matched = commonPrefixChars(previous, current)
  if (matched <= 0) return 0
  return Math.round(promptTokens * (matched / Math.max(1, current.totalChars)))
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
 * 跨域头。
 *
 * DSH 这类客户端的「插件」多半是 WebView / 浏览器里跑的 JS：它从自己的 origin 去
 * fetch `http://127.0.0.1:<port>`，属于跨域 + 私有网络访问，会先发一次 OPTIONS 预检。
 * 之前这里一个 CORS 头都没发，插件那边只会看到 `Failed to fetch`，看起来像服务端死了。
 *
 * 回显 Origin 而不是 `*`：带 `Authorization` 的请求在部分 WebView 里对通配符更挑，
 * 回显最稳；`Vary: Origin` 防止中间层把响应缓存串味。
 */
function corsHeaders(headers: Record<string, string>): Record<string, string> {
  const origin = (headers['origin'] ?? headers['Origin'] ?? '').trim()
  return {
    'Access-Control-Allow-Origin': origin.length > 0 ? origin : '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, DELETE',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Api-Key, Accept, Mcp-Protocol-Version, Mcp-Session-Id',
    // Chrome 的私有网络访问（PNA）：非 loopback 的 origin 打 127.0.0.1 要显式放行
    'Access-Control-Allow-Private-Network': 'true',
    Vary: 'Origin',
  }
}

/**
 * 处理一次请求。
 *
 * 外层只做两件事：应答跨域预检、给所有响应补 CORS 头。
 * 真正的路由与协议翻译在 {@link routeRequest}。
 */
export async function handleLocalApiRequest(
  req: LocalApiRequest,
  deps: LocalApiDeps,
): Promise<LocalApiResult> {
  const isPreflight = req.method.toUpperCase() === 'OPTIONS'
  if (isPreflight) {
    /* 预检**不能鉴权**：浏览器发 OPTIONS 时不带 Authorization，校验只会让所有
     * 跨域请求死在预检上。它本身也不泄露任何数据，真正的鉴权在后面那道。 */
    return {
      status: 200,
      headers: {
        ...corsHeaders(req.headers),
        'Access-Control-Max-Age': '600',
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: '{}',
    }
  }

  const result = await routeRequest(req, deps)
  return { ...result, headers: { ...result.headers, ...corsHeaders(req.headers) } }
}

/** 真正的路由 */
async function routeRequest(req: LocalApiRequest, deps: LocalApiDeps): Promise<LocalApiResult> {
  const method = req.method.toUpperCase()
  const path = req.path.replace(/\/+$/, '') || '/'

  // 健康检查：客户端/浏览器拿来探活，也方便主人自己 curl 验证
  if (path === '/v1' || path === '/v1/' || path === '/' || path === '/health') {
    if (method !== 'GET') return errorResult(405, '只接受 GET')
    const capabilities = ['chat']
    if (deps.drawImage !== undefined) capabilities.push('image')
    if (deps.getExternalTools !== undefined && deps.executeExternalTool !== undefined) {
      capabilities.push('agent', 'mcp', 'tools')
    }
    return {
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        status: 'ok',
        service: 'yiyan-local-trae',
        models: deps.getModels().length,
        // 能力探测：插件靠这个判断有没有生图 / 对外工具，别让它用试错法
        capabilities,
        // 密钥数量只是计数，不泄露任何值；运维排查「为什么我的客户端 401」时有用
        keys: deps.getApiKeys().length,
      }),
    }
  }

  // 本地图片正文：**免鉴权**。
  // <img src> / 客户端的图片下载器不会带 Authorization，再校验一轮只会得到 401 破图。
  // 安全性靠「32 位随机 id + 只监听 127.0.0.1」：同机的其他应用猜不到 id。
  if (path.startsWith('/v1/images/content/')) {
    if (method !== 'GET') return errorResult(405, '只接受 GET')
    const id = path.slice('/v1/images/content/'.length)
    const hit = id.length > 0 ? getStoredImage(id) : undefined
    if (hit === undefined) {
      return errorResult(404, '图片不在了（应用重启或缓存被挤出内存，重新生成一次即可）')
    }
    return {
      status: 200,
      headers: { 'Content-Type': hit.contentType, 'Cache-Control': 'public, max-age=86400' },
      bodyBase64: bytesToBase64(hit.bytes),
    }
  }

  // 健康检查之外一律要鉴权（模型列表也算：它暴露了这台机器能用哪些模型）
  const auth = checkApiKey(req.headers, deps.getApiKeys())
  if (auth.denied !== null) return auth.denied
  // 记「最后使用」：UI 靠它判断哪把密钥还在被谁用（实现方节流落盘，这里只管通知）
  if (auth.matched !== undefined) deps.onApiKeyUsed?.(auth.matched)
  // 外部会话作用域用密钥条目的稳定 id（不是密钥明文）
  const keyScopeId = deps.getApiKeyScopeId?.(auth.matched ?? '') ?? 'unknown'

  if (path === '/v1/models') {
    if (method !== 'GET') return errorResult(405, '只接受 GET')
    return modelsResult(deps.getModels())
  }

  if (path === '/v1/chat/completions') {
    if (method !== 'POST') return errorResult(405, '只接受 POST')
    return chatCompletions(req, deps)
  }

  // v7.5.0：服务端 agent 模式（外部应用只发一句话，端点自己调工具并返回最终答复）
  if (path === '/v1/agent') {
    if (method !== 'POST') return errorResult(405, '只接受 POST')
    return agentCompletions(req, deps, keyScopeId)
  }

  // v7.5.0：标准 MCP（JSON-RPC 2.0 over HTTP，无状态 Streamable HTTP 子集）
  if (path === '/mcp' || path === '/v1/mcp') {
    if (method !== 'POST') return mcpMethodNotAllowed(method)
    return handleMcpRequest(req, deps, `mcp:${keyScopeId}`)
  }

  // v7.5.0：对外工具说明书（Markdown，动态生成，不会和工具目录漂移）
  if (path === '/v1/tools/prompt') {
    if (method !== 'GET') return errorResult(405, '只接受 GET')
    const catalog = deps.getExternalTools?.()
    if (catalog === undefined) {
      return errorResult(501, '这个版本的本地端点还没接对外工具能力', 'unsupported_error')
    }
    return {
      status: 200,
      headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      body: buildToolPromptMarkdown(catalog, { baseUrl: deps.getBaseUrl?.() }),
    }
  }

  if (path === '/v1/images/generations') {
    if (method !== 'POST') return errorResult(405, '只接受 POST')
    return imageGenerations(req, deps)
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
  // JSON.parse("null") / "123" / '"str"' 得非对象 → 直接读属性会抛未捕获 TypeError
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return errorResult(400, '请求体必须是 JSON 对象')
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

/** 客户端想要哪种图片回法（对外 URL / base64 / 都行） */
type ImageFormat = 'url' | 'b64' | 'both'

/**
 * `/v1/images/generations` 主流程（OpenAI 语义 → TRAE 文生图）。
 *
 * 与 chat 的区别：**不产生对话上下文、不参与前缀缓存**，每次都是独立的三步取图
 * （生成扣积分 → 换签名链 → 下载）。同 prompt+size 有 uri 缓存，所以「重画同一句」
 * 是 0 积分，但 `n > 1` 时必须对第 2 张起关掉缓存，否则拿到 N 张同一张图。
 */
async function imageGenerations(req: LocalApiRequest, deps: LocalApiDeps): Promise<LocalApiResult> {
  const draw = deps.drawImage
  if (draw === undefined) {
    return errorResult(501, '这个版本的本地端点还没接生图能力', 'unsupported_error')
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(req.body || '{}') as Record<string, unknown>
  } catch {
    return errorResult(400, '请求体不是合法 JSON')
  }
  // 同 chatCompletions：字面量 null / 数组体不允许
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return errorResult(400, '请求体必须是 JSON 对象')
  }

  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
  if (prompt.length === 0) return errorResult(400, 'prompt 不能为空')

  /* 模型名只用来回显：TRAE 的 tool_text_to_image 不吃 model 参数，
   * 客户端填 `gpt-image-1` / `GPT Image 2.5 flare` 随便怎样都行，不参与任何路由 */
  const model = typeof payload.model === 'string' ? payload.model.trim() : ''

  const requestedSize = typeof payload.size === 'string' ? payload.size.trim() : ''
  const size = normalizeImageSize(requestedSize)

  const rawCount = Number(payload.n)
  const count = Number.isFinite(rawCount) ? Math.min(4, Math.max(1, Math.floor(rawCount))) : 1

  const format: ImageFormat =
    payload.response_format === 'url'
      ? 'url'
      : payload.response_format === 'b64_json'
        ? 'b64'
        : 'both' // 没传就两样都给：gpt-image 系只读 b64_json，老客户端只认 url

  const baseUrl = deps.getBaseUrl?.()
  const data: Array<{ url?: string; b64_json?: string; revised_prompt?: string }> = []
  let cachedHits = 0
  let partial: string | undefined

  for (let index = 0; index < count; index += 1) {
    let drawn: LocalDrawImageResult
    try {
      drawn = await draw({ prompt, imageSize: size, skipCache: index > 0 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 第一张就失败 → 整单失败；后面的失败 → 把已经拿到的先还回去，别让前面的积分白烧
      if (index === 0) return errorResult(502, message, 'upstream_error')
      partial = message
      break
    }
    if (drawn.cached) cachedHits += 1

    const id = storeImage(drawn.bytes)
    const entry: { url?: string; b64_json?: string; revised_prompt?: string } = { revised_prompt: prompt }
    if (format !== 'b64') {
      // 有 baseUrl 就给本地长链（进程活着期间一直可读）；没有才回落 TRAE 签名链
      entry.url = baseUrl !== undefined && baseUrl.length > 0 ? `${baseUrl}/images/content/${id}` : drawn.url
    }
    if (format !== 'url') entry.b64_json = bytesToBase64(drawn.bytes)
    data.push(entry)
  }

  return {
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({
      created: Math.floor(Date.now() / 1000),
      data,
      // 非标准字段：标准客户端只读 data[].url / b64_json，多这几个键不会被当成错误，
      // 但能让人一眼看出「这次有没有扣积分、尺寸被抬到了多少」
      yiyan: {
        model,
        modelIgnored: model.length > 0,
        size,
        requestedSize: requestedSize.length > 0 ? requestedSize : undefined,
        count: data.length,
        cached: cachedHits,
        partial,
      },
    }),
  }
}

/** 流式：把 SOLO 回调直接翻译成 OpenAI SSE */
function streamCompletion(
  model: string,
  body: Record<string, unknown>,
  ctx: ChatContext,
): LocalApiResult {
  const encoder = new TextEncoder()
  const abort = new AbortController()
  // 请求一开始就登记前缀快照，末尾拿到真实 prompt_tokens 后再折算命中量
  const parts = buildPromptParts(body)
  const previousParts = takePreviousParts(parts)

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
      let cachedTokens = 0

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
                /* 服务端哪天开始填 cache_read 了就用真值，否则按前缀估算。
                 * 后者不是真值，但方向正确（改尾部命中、改头部全价），
                 * 足够让客户端把「命中率」显示成人能看懂的数字。 */
                cachedTokens =
                  typeof u.cacheHit === 'number' && u.cacheHit > 0
                    ? u.cacheHit
                    : estimateCachedTokens(previousParts, parts, u.input ?? 0)
              },
            },
          })
          emit(writer.finish(finishReason))
          if (usage !== undefined) emit(writer.usage(usage.input, usage.output, usage.total, cachedTokens))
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
  let cachedTokens = 0
  const parts = buildPromptParts(body)
  const previousParts = takePreviousParts(parts)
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
          cachedTokens =
            typeof u.cacheHit === 'number' && u.cacheHit > 0
              ? u.cacheHit
              : estimateCachedTokens(previousParts, parts, u.input ?? 0)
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
    body: buildNonStreamCompletion(model, content, reasoning, toolCalls, finishReason, usage, cachedTokens),
  }
}

/** 把 TRAE 的模型名转成 SOLO 真实 id（客户端可能直接传大写 UI 名） */
export function resolveTraeModelId(model: string): string {
  return toTraeModelId(model)
}
