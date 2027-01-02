/**
 * TRAE（字节跳动）提供商 —— 手机内直连适配
 *
 * ## 当前协议（2027-01-02 第 8 次 4011 修复）
 *
 * 对话统一走官方客户端同款的 **agent 任务通道** `POST /api/agent/v3/create_agent_task`，
 * 请求体 AES-256-GCM 加密封装，实现在 `traeAgentTask.ts`（协议细节、事件映射、工具槽位
 * 都在那边的注释里）。
 *
 * ⚠️ 历史教训（勿回退）：
 * - `llm_utils_chat`（旧 SOLO 辅助通道）→ 403 `4011 access_rejected [U002]`，别再用；
 * - `/api/ide/v2/llm_raw_chat`（第 7 次修复用的 raw 通道）→ 2026-12 下旬起 HTTP 200
 *   但流内立刻回 `4011 rate limit`（伪限流，补准入头/升版本号/换设备号都无效）。
 *
 * ## 其余要点
 *
 * - **认证**：`Authorization: Cloud-IDE-JWT <access_token>`，请求头另带
 *   `X-Cloudide-Token` / `X-Ide-Token` / `X-Uid`。
 * - **机器指纹**：`machine_id`（32 位 hex）与 `device_id` 每次必带，不可重新生成。
 * - **响应**：非标准 SSE；本通道正文在 `thought` 事件的 `thought` 字段，
 *   思维链在 `reasoning_content`，工具调用走 `tool_call`（`run_mcp` 包装）。
 * - **续期**：`refresh_token` 每次 ExchangeToken 都会轮换，刷完必须回写，
 *   否则下次启动就是一把废钥匙。
 *
 * @module services/aiProviders/trae
 */

// ── 端点与客户端常量 ──

import { nativeStreamFetch } from '@/services/aiProviders/traeStream'
import {
  TRAE_TASK_URL,
  buildAgentTaskBody,
  buildTaskHeaders,
  consumeAgentTaskStream,
  flattenMessages,
  offeredTools,
  randomHex,
  randomUuid,
  sealAgentTaskBody,
  uploadTaskImage,
  type FlatImage,
} from '@/services/aiProviders/traeAgentTask'

const TRAE_OAUTH_HOST = 'https://api.trae.com.cn'
const TRAE_EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'

/** OAuth 客户端 ID（随官方客户端分发，非用户凭据）。 */
const TRAE_CLIENT_ID = 'en1oxy7wnw8j9n'
/** 应用 ID，作为 `X-App-Id` 下发。 */
const TRAE_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
const TRAE_USER_AGENT = 'Trae/0.1.52'
const TRAE_IDE_VERSION = '0.1.52'
const TRAE_IDE_VERSION_CODE = '20260811'
const TRAE_OS_VERSION = 'macOS 15.7.4'
const TRAE_DEVICE_BRAND = 'Apple'

/**
 * 思考强度映射（v5.6.0）。
 *
 * 不同模型族的合法枚举**不一样**，直接把 `max` 发过去会被静默忽略：
 * - TRAE 托管（deepseek-v4.1-flash / glm-5.3 / kimi-k3…）：`light` / `high` / `extra_high`
 * - 直连 DeepSeek、硅基流动：`low` / `high` / `max` / `none`
 *
 * 我们 UI 只有 High / MAX 两档，按模型族翻成对方认识的值。
 */
function toProviderEffort(configName: string, effort: string): string {
  const native = configName.startsWith('deepseek//') || configName.startsWith('siliconflow//')
  if (native) return effort === 'max' ? 'max' : 'high'
  if (effort === 'max') return 'extra_high'
  if (effort === 'light') return 'light'
  return 'high'
}

/**
 * UI 展示名 → TRAE SOLO 服务端 config_name 真实 id（v3.7.1）。
 *
 * 实测（2026-11-17）：SOLO 服务端配置表的 id **大小写敏感**，且命名不统一——
 * 大多数模型要用全小写 id，DeepSeek-V4-Flash / V4-Pro 例外用驼峰。
 * 直接把 UI 的驼峰名发过去（如 `DeepSeek-V4.1-Flash`）会得到
 * `4001 We're sorry, the param is invalid`，连纯文本都发不出去；
 * 换成正确 id 后纯文本与图片输入全部正常。
 *
 * 这里没列出的模型保持原样透传（部分是 TraeCode 通道模型，SOLO 本就不服务）。
 */
const TRAE_MODEL_IDS: Record<string, string> = {
  // 2027-01-02：TRAE 把 DeepSeek-V4.1-Flash 迭代到 1214（官方 12-14 发布，CN 12-15 上线）。
  // 注意它是**独立新配置** `deepseek-v4.1-flash-1214`，旧配置 `deepseek-v4.1-flash`
  // 并没被覆盖（还是 1017）。这里默认切到 1214；要回退把下面这行改回旧 id 即可。
  'DeepSeek-V4.1-Flash': 'deepseek-v4.1-flash-1214',
  // 2027-01-02 新实测可用（旧列表没有的）：目录显示名 → config_name 大小写/连字符都敏感。
  // 同为「新模型」但被 plan 限制（流内 1005 extra={"plan":5}）的没加：GLM-5.4 / Qwen4-Max /
  // MiniMax-M4-Highspeed / Kimi-K3.1-Pro(-Highspeed)。
  'DeepSeek-V4-Pro': 'DeepSeek-V4-Pro-Official',
  'Kimi-K3.2-Flash': 'kimi-k3.2-flash',
  'MiniMax-M3.1-Flash': 'minimax-m3.1-flash',
  'MiniMax-M4': 'minimax-m4',
  'Seed-2.2-Turbo': 'doubao-seed-2.2-turbo',
  'Coze-2.2-Turbo': 'Kuka-T',
  'Seed-Code': 'Doubao-Seed-Code',
  'GLM-5.3': 'glm-5.3',
  'GLM-5.3-Flash': 'glm-5.3-flash',
  'GLM-5.3-FlashX': 'glm-5.3-flashx',
  'GLM-5.2': 'glm-5.2',
  'Kimi-K3': 'kimi-k3',
  'MiMo-V2.6-Flash': 'mimo-v2.6-flash',
  'MiMo-V2.6-Pro': 'mimo-v2.6-pro',
  'MiniMax-M3': 'minimax-m3',
  'Qwen3.8-Max': 'qwen3.8-max',
  // v6.3.0：Flash 一直漏映射，UI 的大写名被原样透传 → 服务端大小写敏感 → 4001。
  // 「其他如 GLM、Qwen3.8-Max 都正常」正在于它们在这张表里。
  // v6.3.1：对照过 Trae 的 state.vscdb（model_list_map 里的 display_name ↔ name），
  // Qwen3.7-Plus 的真实 id 是 `qwen-3.7-plus`（**带连字符**），写成 qwen3.7-plus 照样 4001。
  'Qwen3.8-Flash': 'qwen3.8-flash',
  'Qwen3.7-Plus': 'qwen-3.7-plus',
  'Kimi-K3.1-Pro': 'kimi-k3.1-pro',
  'Kimi-K3.1-Pro-Highspeed': 'kimi-k3.1-pro-highspeed',
  // v7.0.3 实测：step-5-preview 在 agent_lite 组里能跑，之前漏映射，大写名被原样透传 → 4001。
  'Step-5-Preview': 'step-5-preview',
  // 下面这条是旧版列表里的名字，Trae 当前配置已没有它；留着只是为了
  // 老会话里存过这个 label 时不至于把大写名直接当 id 传过去。
  'Kimi-K2.8-Preview': 'kimi-k2.8-preview',
}

/** 把 UI 模型名转成 SOLO 服务端的真实 id（未命中则原样返回）。 */
export function toTraeModelId(model: string): string {
  return TRAE_MODEL_IDS[model] ?? model
}

/** 提前多少毫秒判定 token 需要刷新。 */
const REFRESH_MARGIN_MS = 60_000

/** 控制面（刷新 token）请求超时。 */
const CONTROL_TIMEOUT_MS = 20_000

// ── 凭据 ──

/**
 * TRAE 凭据。整包以 JSON 字符串形式保存在设置里的 apiKey 字段，
 * 因为它是"一串东西"而不是单个 key。
 */
export interface TraeCredential {
  /** 访问令牌，放进 `Authorization: Cloud-IDE-JWT <token>`。 */
  access_token: string
  /** 刷新令牌，每次刷新都会轮换，必须回写。 */
  refresh_token: string
  /** 过期时间（毫秒时间戳字符串）。 */
  expires_at?: string
  /** 用户 ID，作为 `X-Uid` 下发。 */
  uid: string
  /** 昵称，仅用于展示。 */
  nickname?: string
  /** 机器指纹（32 位 hex），不可重新生成。 */
  machine_id: string
  /** 设备指纹，签到与对话都要带。 */
  device_id: string
}

/**
 * 解析用户粘贴的凭据。
 *
 * 容忍两种输入：完整的凭据 JSON，或只包含 `refresh_token` 的最小 JSON
 * （后者会在第一次调用时用刷新流程补齐其余字段——但 machine_id /
 * device_id 缺失时无法补齐，只能报错）。
 */
export function parseCredential(raw: string): TraeCredential | null {
  const text = raw.trim()
  if (text.length === 0) return null

  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }

  const str = (key: string): string => {
    const value = obj[key]
    return typeof value === 'string' ? value.trim() : ''
  }

  const accessToken = str('access_token')
  const refreshToken = str('refresh_token')
  const uid = str('uid')
  const machineId = str('machine_id')
  const deviceId = str('device_id')
  const expiresAt = str('expires_at')
  const nickname = str('nickname')

  if (accessToken.length === 0 && refreshToken.length === 0) return null
  if (machineId.length === 0 || deviceId.length === 0) return null

  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: expiresAt.length > 0 ? expiresAt : undefined,
    uid,
    nickname: nickname.length > 0 ? nickname : undefined,
    machine_id: machineId,
    device_id: deviceId,
  }
}

/** 把凭据序列化回 apiKey 字段的存储形式。 */
export function serializeCredential(credential: TraeCredential): string {
  return JSON.stringify(credential)
}

/**
 * 解析凭据列表。
 *
 * 支持两种输入：整段只有一个 JSON，或**一行一个 JSON**（多账号）。
 * 多账号时按轮询使用，用于分摊单账号的每日积分。
 */
export function parseCredentials(raw: string): TraeCredential[] {
  const text = raw.trim()
  if (text.length === 0) return []

  const single = parseCredential(text)
  if (single !== null) return [single]

  const list: TraeCredential[] = []
  for (const line of text.split(/\r?\n/)) {
    const credential = parseCredential(line)
    if (credential !== null) list.push(credential)
  }
  return list
}

/**
 * 账号身份键（选中账号 / 轮换定位一律用它）。
 *
 * 身份必须来自**凭据本身**，不能来自昵称 —— 昵称是「拿 token 换回来的展示信息」，
 * 会随签到/查询刷新而变，用它当 key 会出现「改了个名字，选的账号就丢了」。
 *
 * - 有 uid：uid 就是客户端写进凭据里的账号标识，稳定且唯一
 * - 没有 uid：退到 device_id + machine_id 的指纹（token 会轮换，设备标识不会）
 *
 * 两者都没有的凭据在 parseCredential 阶段就已经被拒了，所以这里必有值。
 */
export function credentialId(credential: TraeCredential): string {
  const uid = credential.uid.trim();
  if (uid.length > 0) return uid;
  return `dev_${fingerprint(`${credential.machine_id}|${credential.device_id}`)}`;
}

/** FNV-1a 32 位：同步、零依赖，只用于本地区分同一个人贴进来的几个账号。 */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 多账号轮询游标（仅在未指定账号时用于分摊额度，重启后从第一个开始）。 */
let credentialCursor = 0;

/**
 * 取一个可用凭据。
 *
 * - 指定了 `preferredId`（credentialId）且列表里有这个账号 → 用那个账号（手动指定，不轮换）
 * - 没指定 / 指定的账号已不在列表 → 多账号按游标轮流（分摊额度）
 * - 只有一个账号 → 直接用
 */
export function pickCredential(raw: string, preferredId?: string): TraeCredential | null {
  const list = parseCredentials(raw)
  if (list.length === 0) return null
  if (preferredId !== undefined && preferredId.length > 0) {
    const hit = list.find(credential => credentialId(credential) === preferredId)
    if (hit !== undefined) return hit
  }
  if (list.length === 1) return list[0]!
  // 未指定且有多个：轮询分摊，同时把游标留在模块内
  const chosen = list[credentialCursor % list.length]!
  credentialCursor = (credentialCursor + 1) % list.length
  return chosen
}

/**
 * 把轮换后的凭据写回原始多行文本（按 credentialId 定位那一行替换）。
 *
 * refresh_token 每次续期都会轮换，写错行会让另一个账号的凭据被覆盖，
 * 所以这里必须精确匹配。`matchId` 传**续期前**的 credentialId：
 * 续期后 token 已变，不能拿新凭据去反推旧行。
 */
export function replaceCredential(raw: string, updated: TraeCredential, matchId?: string): string {
  const targetId = matchId ?? credentialId(updated);
  const lines = raw.split(/\r?\n/)
  let replaced = false
  const next = lines.map((line) => {
    const credential = parseCredential(line)
    if (credential === null) return line
    if (credentialId(credential) === targetId) {
      replaced = true
      return serializeCredential(updated)
    }
    return line
  })
  if (!replaced) next.push(serializeCredential(updated))
  return next.filter((line, index) => line.trim().length > 0 || index < next.length - 1).join('\n')
}

/** 凭据是否已经/即将过期。 */
export function isCredentialExpiring(credential: TraeCredential): boolean {
  if (credential.access_token.length === 0) return true
  const raw = credential.expires_at
  if (raw === undefined || raw.length === 0) return false
  const expires = Number.parseInt(raw, 10)
  if (!Number.isFinite(expires) || expires <= 0) return false
  return Date.now() > expires - REFRESH_MARGIN_MS
}

// ── token 刷新 ──

interface ExchangeResult {
  accessToken: string
  refreshToken: string
  expireAt: number
}

/**
 * 解析 ExchangeToken 响应。
 * 形如 `{ Result: { Token, TokenExpireAt, RefreshToken, RefreshExpireAt } }`，
 * 字段大小写两套都兼容。
 */
function parseExchangeResponse(data: Record<string, unknown>): ExchangeResult | null {
  const raw = data.Result ?? data.result
  if (typeof raw !== 'object' || raw === null) return null
  const result = raw as Record<string, unknown>

  const pick = (a: string, b: string): string => {
    const value = result[a] ?? result[b]
    return typeof value === 'string' ? value : ''
  }

  const token = pick('Token', 'token')
  const refresh = pick('RefreshToken', 'refreshToken')
  const expireAtRaw = result.TokenExpireAt ?? result.tokenExpireAt
  const expireAt = typeof expireAtRaw === 'number' ? expireAtRaw : Number(expireAtRaw)

  if (token.length === 0) return null
  return {
    accessToken: token,
    refreshToken: refresh.length > 0 ? refresh : '',
    expireAt: Number.isFinite(expireAt) && expireAt > 0 ? expireAt : 0,
  }
}

/**
 * 用 refresh_token 换一套新凭据。
 *
 * 注意：上游每次都会轮换 refresh_token，调用方**必须**把返回值写回设置，
 * 否则旧的 refresh_token 立即作废。
 */
export async function refreshCredential(
  credential: TraeCredential,
  fetchFn: typeof fetch = fetch,
): Promise<TraeCredential> {
  if (credential.refresh_token.length === 0) {
    throw new Error('TRAE 凭据缺少 refresh_token，无法自动续期');
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CONTROL_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchFn(`${TRAE_OAUTH_HOST}${TRAE_EXCHANGE_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': TRAE_USER_AGENT,
      },
      body: JSON.stringify({
        ClientID: TRAE_CLIENT_ID,
        RefreshToken: credential.refresh_token,
        ClientSecret: '-',
        UserID: '',
      }),
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`TRAE 续期失败（${response.status}）：${body.slice(0, 200)}`);
  }

  const data = (await response.json()) as Record<string, unknown>
  const result = parseExchangeResponse(data)
  if (result === null) throw new Error('TRAE 续期响应格式异常');

  return {
    ...credential,
    access_token: result.accessToken,
    refresh_token: result.refreshToken.length > 0 ? result.refreshToken : credential.refresh_token,
    expires_at: result.expireAt > 0 ? String(result.expireAt) : credential.expires_at,
  }
}

// ── 对话（agent 任务通道） ──

/**
 * 判断是否值得「刷新 token 后重发」。
 *
 * 401 一律算；403 只有正文明确是 token 失效才算。403/4011 是网关拒绝，不是登录态
 * 过期，**不要刷新** —— refresh_token 会轮换，多刷还可能把凭据搞乱。
 */
function isAuthFailure(status: number, message: string): boolean {
  if (status === 401) return true
  if (status === 403) return /1001|token|expired|unauthor|jwt/i.test(message)
  return false
}

/** 统一的可读 HTTP 错误文案（4011 不再暗示「等时间」） */
function describeHttpFailure(status: number, text: string): string {
  const refused = status === 403 && /access_rejected|\b4011\b/.test(text)
  const hint = refused
    ? '（TRAE 网关拒绝了任务通道请求。403+4011 是请求准入/风控拒绝，不是限流：本客户端已按当前协议补齐工具槽位与请求头，若仍出现，多半是该账号被平台限制，稍后再试或换个账号）'
    : ''
  return `TRAE 请求失败（${status}）${hint}：${text.slice(0, 300)}`
}

/** 本地补的工具调用 id（任务通道没给 id 时用） */
function nextCallId(): string {
  return `call_${randomHex(8)}`
}

/** 单次请求的 token 用量（额度面板用） */
export interface TraeUsage {
  input?: number
  output?: number
  total?: number
  /** 命中 prompt 缓存的输入 token（网关不填，恒 0；别信这个字段） */
  cacheHit?: number
  /** 思考消耗的 token */
  reasoning?: number
}

/** 流式回调 */
export interface TraeStreamCallbacks {
  onReasoning: (chunk: string) => void
  onContent: (chunk: string) => void
  onToolCall?: (deltas: unknown[]) => void
  /** token_usage 事件（额度面板用） */
  onUsage?: (usage: TraeUsage) => void
}

export interface TraeChatOptions {
  credential: TraeCredential
  model: string
  body: Record<string, unknown>
  callbacks: TraeStreamCallbacks
  signal?: AbortSignal
  /**
   * 自定义 fetch。**默认就是原生流式**（{@link nativeStreamFetch}），
   * 只有测试或特殊场景才需要传 —— 千万别传 `window.CapacitorWebFetch`，
   * 那是 WebView 的原始 fetch，受 CORS 约束且发不出 UA 等请求头。
   */
  fetchFn?: typeof fetch
  /** 凭据被刷新时的回写回调（refresh_token 会轮换，不回写就废）。 */
  onCredentialRotated?: (credential: TraeCredential) => void
}

/** 模型名归一：UI 展示名 → 服务端 config_name（去掉任何前缀，如 `trae/`） */
function resolveTaskModelName(model: string): string {
  const base = model.includes('__') ? model.split('__')[0]! : model
  const mapped = toTraeModelId(base)
  const slash = mapped.lastIndexOf('/')
  return slash >= 0 ? mapped.slice(slash + 1) : mapped
}

/**
 * 一次完整的 TRAE 对话（流式推进回调）。
 *
 * 走 create_agent_task 任务通道（协议细节见 traeAgentTask.ts 顶部注释）：
 * 1. 把 OpenAI 风格多轮消息摊平成一段 prompt（当前轮图片先上传成资源 id）；
 * 2. 构造任务体并 AES-256-GCM 加封；
 * 3. 原生流式插件读 SSE，`consumeAgentTaskStream` 解析成正文/思考/工具调用/用量。
 *
 * 内部自动处理 token 过期：命中 401（或正文表明 token 失效的 403）时刷新一次并重试。
 * token 既在请求头里也在任务体 `extra.auth_token` 里，**重试必须重新构造并重新加封**。
 */
export async function streamTraeChat(options: TraeChatOptions): Promise<{ finishReason: string | null }> {
  const { model, body, callbacks, signal } = options
  // 默认走原生流式：WebView fetch 发不出 User-Agent 等请求头（见 traeStream.ts 注释）
  const fetchFn = options.fetchFn ?? nativeStreamFetch

  let credential = options.credential
  let rotated = false

  // 过期就先刷，省一次失败的往返
  if (isCredentialExpiring(credential)) {
    credential = await refreshCredential(credential)
    options.onCredentialRotated?.(credential)
    rotated = true
  }

  const messages = Array.isArray(body.messages) ? body.messages : []
  if (messages.length === 0) throw new Error('TRAE 请求缺少 messages')

  const flat = flattenMessages(messages)
  if (flat === null) {
    // 当前轮带了拿不到内联数据的图片（远程 URL / 非 png-jpeg-webp-gif）→ 交给前端媒体降级
    throw new Error('TRAE 任务通道无法发送这张图片（400 image）：仅支持内联的 png / jpeg / webp / gif')
  }

  // 当前轮图片先上传成资源 id（任务通道不能内联 image_url）
  let imageIds: string[] = []
  if (flat.images.length > 0) {
    try {
      imageIds = await Promise.all(flat.images.map((image) => uploadTaskImage(image, credential)))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      // 文案带 \b400\b 与 image → 前端的媒体降级阶梯会去掉图片重发纯文字并记住结论
      throw new Error(`TRAE 图片上传失败（400 image upload）：${msg}`)
    }
  }

  const configName = resolveTaskModelName(model)
  const declaredNames = offeredTools(body).map((fn) => fn.name)

  const send = async (): Promise<Response> => {
    const task = buildAgentTaskBody({ credential, model: configName, body, flat, imageIds })
    const sealed = await sealAgentTaskBody(JSON.stringify(task))
    return fetchFn(TRAE_TASK_URL, {
      method: 'POST',
      headers: buildTaskHeaders(credential, sealed),
      body: sealed.body,
      signal,
    })
  }

  let response = await send()

  if (!response.ok && (response.status === 401 || response.status === 403) && !rotated) {
    const probe = await response.text().catch(() => '')
    if (isAuthFailure(response.status, probe)) {
      credential = await refreshCredential(credential)
      options.onCredentialRotated?.(credential)
      rotated = true
      response = await send()
    } else {
      throw new Error(describeHttpFailure(response.status, probe))
    }
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(describeHttpFailure(response.status, text))
  }

  const result = await consumeAgentTaskStream(
    response,
    declaredNames.length > 0,
    {
      onReasoning: callbacks.onReasoning,
      onContent: callbacks.onContent,
      onToolCall: (deltas) => callbacks.onToolCall?.(deltas),
      onUsage: callbacks.onUsage,
    },
    nextCallId,
    declaredNames,
  )
  return { finishReason: result.finishReason }
}


export interface TraeCallOptions {
  credential: TraeCredential
  model: string
  /** 与 OpenAI Chat Completions 请求体同构的字段。 */
  body: Record<string, unknown>
  signal?: AbortSignal
  onCredentialRotated?: (credential: TraeCredential) => void
}

/**
 * 非流式调用：内部仍然走 SSE，收到完整体后一次性返回。
 * 供 `ai.chat()` 这类只需要最终文本的场景使用。
 */
export async function traeChat(options: TraeCallOptions): Promise<string> {
  let content = ''
  await streamTraeChat({
    credential: options.credential,
    model: options.model,
    body: options.body,
    signal: options.signal,
    onCredentialRotated: options.onCredentialRotated,
    callbacks: {
      onReasoning: () => {},
      onContent: (chunk) => {
        content += chunk
      },
    },
  })
  return content
}

// ── 积分与签到 ──

const TRAE_UG_HOST = 'https://api.trae.cn'
const TRAE_ENT_USAGE_PATH = '/trae/api/v2/pay/ide_user_ent_usage'
const TRAE_CHECKIN_STATUS_PATH = '/trae/api/v2/ug/checkin_credits/status'
const TRAE_CHECKIN_CLAIM_PATH = '/trae/api/v2/ug/checkin_credits/claim'

/** 积分余额与今日签到状态。 */
export interface TraeCreditsInfo {
  /** 总积分余额。 */
  totalBalance: number
  /** 今日是否已签到。 */
  checkedIn: boolean
  /** 今日签到可得/已得积分。 */
  dailyCredits: number
  /** 签到功能是否可用。 */
  checkinEnabled: boolean
}

/**
 * Ug（签到/积分）端点的请求头。
 *
 * 签到走默认 `fetch`，在安卓上已被 CapacitorHttp 接管（原生请求、无预检），
 * 所以这里可以直接给全套头 —— claim 比 status 校验更严（绑定设备指纹），
 * 缺头正是「积分能查、签到没反应」的常见原因。
 */
function ugHeaders(credential: TraeCredential): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': TRAE_USER_AGENT,
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-User-Region': 'CN',
    'X-Device-Id': credential.device_id,
    'X-Cloudide-Token': credential.access_token,
    'X-Uid': credential.uid,
    'X-App-Id': TRAE_APP_ID,
    'X-Machine-Id': credential.machine_id,
    'X-Device-Type': 'macos',
    'X-Os-Version': TRAE_OS_VERSION,
    'X-Ide-Version': TRAE_IDE_VERSION,
    'X-Ide-Version-Code': TRAE_IDE_VERSION_CODE,
    'X-Request-Id': `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  }
}

/** 统一的 POST 封装：带超时，失败抛出可读错误。 */
async function ugPost(
  credential: TraeCredential,
  path: string,
  body: Record<string, unknown>,
  fetchFn: typeof fetch,
): Promise<Record<string, unknown>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CONTROL_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchFn(`${TRAE_UG_HOST}${path}`, {
      method: 'POST',
      headers: ugHeaders(credential),
      body: JSON.stringify(body),
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text().catch(() => '')
  if (!response.ok) {
    throw new Error(`TRAE 积分接口失败（${response.status}）：${text.slice(0, 200)}`)
  }
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error('TRAE 积分接口返回了无法解析的内容')
  }
}

/** 上游响应里的业务码（缺省视为 0＝成功）。 */
function readCode(body: Record<string, unknown>): number {
  const raw = body.code ?? body.err_code ?? body.errno
  const code = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(code) ? code : 0
}

/** 上游响应里的提示语（不同接口字段名不一致）。 */
function readMessage(body: Record<string, unknown>): string {
  for (const key of ['message', 'msg', 'err_msg', 'error']) {
    const raw = body[key]
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  }
  return ''
}

/** 已知业务码的人话解释（9074 是早高峰限流，实测有效）。 */
const TRAE_CODE_HINTS: Record<number, string> = {
  9074: '当前参与用户太多，请晚点再试',
}

/** 拼一条可读的错误文案：上游 message + 已知解释 + code。 */
function describeCode(code: number, message: string): string {
  const hint = TRAE_CODE_HINTS[code] ?? ''
  const parts = [message, hint].filter(text => text.length > 0)
  return parts.length > 0 ? `${parts.join('；')}（code ${code}）` : `code ${code}`
}

/**
 * 从响应里抠数值：顶层与 `data` 各找一遍，字段名按优先级尝试。
 * 签到接口的「本次获得」字段在不同版本叫 credits_gained / gained_credits /
 * reward / work_credits —— v3.6.2 只读了 credits，所以永远显示 0 积分。
 */
function readNumber(body: Record<string, unknown>, keys: string[]): number {
  const data = (body.data as Record<string, unknown> | undefined) ?? {}
  for (const source of [body, data]) {
    for (const key of keys) {
      const raw = source[key]
      if (raw === undefined || raw === null) continue
      const num = typeof raw === 'number' ? raw : Number(raw)
      if (Number.isFinite(num)) return num
    }
  }
  return 0
}

/** 读取积分余额与今日签到状态。 */
export async function fetchCreditsInfo(
  credential: TraeCredential,
  fetchFn: typeof fetch = fetch,
): Promise<TraeCreditsInfo> {
  const balanceBody = await ugPost(credential, TRAE_ENT_USAGE_PATH, { require_usage: true, req_source: 2 }, fetchFn)
  const totalRaw = balanceBody.total_balance ?? balanceBody.totalBalance
  const totalBalance = typeof totalRaw === 'number' ? totalRaw : Number(totalRaw) || 0

  const statusBody = await ugPost(credential, TRAE_CHECKIN_STATUS_PATH, {}, fetchFn)
  const statusCode = readCode(statusBody)
  if (statusCode !== 0) {
    throw new Error(`签到状态查询失败：${describeCode(statusCode, readMessage(statusBody))}`)
  }
  const statusData = (statusBody.data as Record<string, unknown> | undefined) ?? {}
  const checkedIn = statusBody.checked_in === true
    || statusBody.did_checked_in === true
    || statusData.checked_in === true
    || statusData.did_checked_in === true
  const dailyCredits = readNumber(statusBody, ['credits', 'daily_credits', 'checkin_credits'])

  return {
    totalBalance,
    checkedIn,
    dailyCredits,
    checkinEnabled: statusBody.enable !== false,
  }
}

/** 单次签到结果。 */
export interface TraeClaimResult {
  /** 上游业务码为 0 才算成功 */
  ok: boolean
  code: number
  /** 本次获得的积分（已签到/失败时为 0） */
  credits: number
  /** 成功时的上游提示，失败时的可读原因 */
  message: string
}

/** 领取今日签到积分。 */
export async function claimCheckin(
  credential: TraeCredential,
  fetchFn: typeof fetch = fetch,
): Promise<TraeClaimResult> {
  const body = await ugPost(credential, TRAE_CHECKIN_CLAIM_PATH, {}, fetchFn)
  const code = readCode(body)
  const credits = readNumber(body, [
    'credits_gained',
    'gained_credits',
    'reward',
    'work_credits',
    'credits',
    'extra_credits',
  ])
  const message = readMessage(body)
  return {
    ok: code === 0,
    code,
    credits: code === 0 ? credits : 0,
    message: code === 0 ? message : describeCode(code, message),
  }
}

/** 单个账号的积分视图（多账号批量查询用）。 */
export interface TraeAccountCredits extends TraeCreditsInfo {
  uid: string
  /** 展示名：昵称，缺省用 uid 后 6 位。 */
  label: string
  /** 查询失败时的错误文案。 */
  error?: string
}

/** 账号展示名（纯展示：用昵称，没有就退到身份键尾号，**不参与任何定位**）。 */
function accountLabel(credential: TraeCredential): string {
  if (credential.nickname !== undefined && credential.nickname.length > 0) return credential.nickname
  return `账号 ${credentialId(credential).slice(-6)}`
}

/**
 * 批量读取所有账号的积分与签到状态。
 *
 * 单个账号失败不影响其它账号，失败信息写进该项的 `error`。
 */
export async function fetchAllCredits(
  raw: string,
  fetchFn: typeof fetch = fetch,
): Promise<TraeAccountCredits[]> {
  const list = parseCredentials(raw)
  const out: TraeAccountCredits[] = []
  for (const credential of list) {
    const label = accountLabel(credential)
    try {
      const info = await fetchCreditsInfo(credential, fetchFn)
      out.push({ ...info, uid: credential.uid, label })
    } catch (error) {
      out.push({
        uid: credential.uid,
        label,
        totalBalance: 0,
        checkedIn: false,
        dailyCredits: 0,
        checkinEnabled: false,
        error: error instanceof Error ? error.message : '查询失败',
      })
    }
  }
  return out
}

/** 批量签到结果。 */
export interface TraeCheckinResult {
  uid: string
  label: string
  /** 今日原本就已签到（没发起领取） */
  skipped: boolean
  /** 本次领取是否成功（skipped 也算 ok） */
  ok: boolean
  credits: number
  message: string
}

/**
 * 一键签到所有账号（顺序执行，避免并发触发风控）。
 *
 * 先查状态再领：已签到的账号直接跳过，省一次 claim（高峰期限流很敏感）。
 * 每个账号都会带独立的 ok / message —— UI 据此逐条显示，不再把失败说成「今日已签」。
 */
export async function claimAllCheckin(
  raw: string,
  fetchFn: typeof fetch = fetch,
): Promise<TraeCheckinResult[]> {
  const list = parseCredentials(raw)
  const out: TraeCheckinResult[] = []
  for (const credential of list) {
    const label = accountLabel(credential)
    try {
      const info = await fetchCreditsInfo(credential, fetchFn)
      if (info.checkedIn) {
        out.push({ uid: credential.uid, label, skipped: true, ok: true, credits: 0, message: '今日已签到' })
        continue
      }
      const result = await claimCheckin(credential, fetchFn)
      out.push({
        uid: credential.uid,
        label,
        skipped: false,
        ok: result.ok,
        credits: result.credits,
        message: result.message,
      })
    } catch (error) {
      out.push({
        uid: credential.uid,
        label,
        skipped: false,
        ok: false,
        credits: 0,
        message: error instanceof Error ? error.message : '签到失败',
      })
    }
  }
  return out
}
