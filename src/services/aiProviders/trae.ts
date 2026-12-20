/**
 * TRAE（字节跳动）提供商 —— 手机内直连适配
 *
 * ## 为什么能在手机上直连
 *
 * TRAE 官方客户端有手机版，对话端点对浏览器开放 CORS
 * （实测 `Access-Control-Allow-Origin: *`，允许的头里含 X-Jwt-Token /
 * X-App-Id / X-Tt-Logid），因此 WebView 里可以真流式调用，不需要任何
 * 中转服务。这也意味着退出 IP 就是手机本身的网络出口，与官方客户端
 * 同源，不会出现"机房 IP 异地登录"这类异常信号。
 *
 * ## 协议要点（全部来自对官方客户端的实测）
 *
 * - **认证**：`Authorization: Cloud-IDE-JWT <access_token>`，同时
 *   `X-Cloudide-Token` 与 `X-Ide-Token` 也要带同一个值，缺任一个都会被拒。
 * - **机器指纹**：`machine_id`（32 位 hex）与 `device_id` 每次对话必带，
 *   且不可重新生成——换机器需要重新登录。
 * - **请求体**：OpenAI 格式必须转成 SOLO 格式，详见 {@link transformToSOLO}。
 * - **响应**：非标准 SSE，事件名为 `output` / `token_usage` / `done` / `error`，
 *   正文在 `output.response`，思维链在 `output.reasoning_content`。
 * - **续期**：`refresh_token` 每次 ExchangeToken 都会轮换，刷完必须回写，
 *   否则下次启动就是一把废钥匙。
 *
 * @module services/aiProviders/trae
 */

// ── 端点与客户端常量 ──

import { nativeStreamFetch } from '@/services/aiProviders/traeStream'

const TRAE_AGENT_HOST = 'https://trae-api-cn.mchost.guru'
const TRAE_OAUTH_HOST = 'https://api.trae.com.cn'
const TRAE_CHAT_PATH = '/api/agent/v3/llm_utils_chat'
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
 * SOLO 对话通道。
 *
 * v5.6.0 实测（数据源：TRAE 客户端 model_list_map + 直接打接口）：
 * 同一个模型在不同通道拿到的配额完全不同 ——
 *
 * | 通道 | DS-V4.1-Flash 窗口 | prompt 上限 | 输出上限 | 思考档位 |
 * | --- | --- | --- | --- | --- |
 * | `solo_work_lite`（旧默认） | 200K | 168K | 32K | `support_thinking: false` |
 * | `solo_agent_lite`（新默认） | 1M | 936K | 64K | light / high / extra_high |
 *
 * v7.0.3 实测（穷举过 UI 列表里每个模型 × 三条通道，见 AGENT_LITE_MODELS 注释）：
 * `solo_agent_lite` 能服务绝大多数模型；`solo_agent` 是「更宽松」的兜底通道，
 * 少数模型（qwen3.8-flash / kimi-k2.8-preview）**只**认它。
 */
const TRAE_FUNCTION = 'solo_work_lite'
const TRAE_AGENT_FUNCTION = 'solo_agent_lite'
/** 兜底通道：qwen3.8-flash / kimi-k2.8-preview 只在这里认得 */
const TRAE_SOLO_AGENT_FUNCTION = 'solo_agent'

/**
 * 已确认在 `solo_agent_lite` 组里存在的模型 id。
 *
 * v7.0.3 实测真值表（每个都单独打过请求，`event:output` 才算通过）：
 * deepseek-v4.1-flash / glm-5.2 / glm-5.3 / glm-5.3-flash / glm-5.3-flashx /
 * kimi-k3 / kimi-k3.1-pro / kimi-k3.1-pro-highspeed / mimo-v2.6-flash /
 * mimo-v2.6-pro / minimax-m3 / qwen3.8-max / qwen-3.7-plus / step-5-preview → 全部 ✔
 */
const AGENT_LITE_MODELS = new Set([
  'deepseek-v4.1-flash',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.3-flashx',
  'glm-5.2',
  'kimi-k3',
  'kimi-k3.1-pro',
  'kimi-k3.1-pro-highspeed',
  'mimo-v2.6-flash',
  'mimo-v2.6-pro',
  'minimax-m3',
  'qwen3.8-max',
  'qwen-3.7-plus',
  'step-5-preview',
])

/** 只认 `solo_agent` 的模型（在 agent_lite / work_lite 上一律 4001，已实测） */
const MODEL_CHANNEL_OVERRIDES: Record<string, string> = {
  'qwen3.8-flash': TRAE_SOLO_AGENT_FUNCTION,
  'kimi-k2.8-preview': TRAE_SOLO_AGENT_FUNCTION,
}

/** 按模型挑通道（未列出的模型保守走 work_lite） */
function channelForModel(configName: string): string {
  const override = MODEL_CHANNEL_OVERRIDES[configName]
  if (override) return override
  return AGENT_LITE_MODELS.has(configName) ? TRAE_AGENT_FUNCTION : TRAE_FUNCTION
}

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
  'DeepSeek-V4.1-Flash': 'deepseek-v4.1-flash',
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

// ── 请求头 ──

/**
 * 构造 TRAE 请求头。
 *
 * ## v7.0.3 实测（推翻了 v7.0.2「只差 X-Device-Id」的结论）
 *
 * 2026-12-12 用真凭据穷举了 30+ 种组合，结论是**两个头同时必需**：
 *
 * | 组合 | 结果 |
 * | --- | --- |
 * | 只有 `Content-Type / Authorization / X-App-Id` | 4011 |
 * | 加 `X-Jwt-Token`（在白名单里） | 4011 |
 * | 加 `X-Device-Id`（无 UA，curl 默认 UA） | 4011 |
 * | 加 `X-Device-Id` + 任意 UA | **正常流** |
 * | 全套官方头但**漏了 UA** | 4011 |
 * | `X-Device-Id` 的值写成 `1` | **正常流**（值不校验，只需存在） |
 * | device_id 改放 query / body | 4011（只认头） |
 *
 * 也就是说 4011 **不是限流**，是「请求不像官方客户端」的伪装错误码。
 * `X-Machine-Id` / `X-Cloudide-Token` / `X-Uid` / 版本头全是可选，带上只是更接近官方。
 *
 * ## 为什么不能再按平台分流（v7.0.2 的病根）
 *
 * 这两个头在 WebView 的 fetch 里都发不出去：`User-Agent` 是浏览器禁止请求头，
 * `X-Device-Id` 不在 CORS 白名单（预检直接拒 → `Failed to fetch`）。
 * v7.0.2 却「安卓加全套头 + 流式走 WebView fetch」，于是从 4011 变成了 Failed to fetch。
 * 现在流式一律走原生插件 {@link nativeStreamFetch}，头就可以如实下发。
 */
export function buildHeaders(credential: TraeCredential, stream: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    'User-Agent': TRAE_USER_AGENT,
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-App-Id': TRAE_APP_ID,
    // 必需（值不校验，但用凭据里的真值更接近官方客户端）
    'X-Device-Id': credential.device_id,
  }
  if (credential.machine_id) headers['X-Machine-Id'] = credential.machine_id
  if (credential.uid) headers['X-Uid'] = credential.uid
  return headers
}

// ── 请求体转换 ──

/** 单条消息转换：content 字符串 → `[{type:'text',text}]`，tool_calls → function_call。 */
function transformMessage(message: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...message }

  if (result.role === 'assistant' && Array.isArray(result.tool_calls)) {
    const kept: unknown[] = []
    for (const raw of result.tool_calls) {
      if (typeof raw !== 'object' || raw === null) continue
      const call = { ...(raw as Record<string, unknown>) }
      if (typeof call.function === 'object' && call.function !== null) {
        call.function_call = call.function
        delete call.function
      }
      const fn = call.function_call as Record<string, unknown> | undefined
      if (fn === undefined || typeof fn.name !== 'string' || fn.name.trim().length === 0) continue
      kept.push(call)
    }
    if (kept.length > 0) {
      result.tool_calls = kept
    } else {
      delete result.tool_calls
    }
  }

  const content = result.content
  if (typeof content === 'string') {
    result.content = [{ type: 'text', text: content }]
  }
  // v3.7.1：不再降级图片。4001 的真因是模型 id 大小写（见 TRAE_MODEL_IDS），
  // 标准 image_url 块可正常识别图片，原样透传即可。

  return result
}

/** tool_choice 归一化：none 删 tools；对象形式转字符串；function 形式取 name。 */
function normalizeToolChoice(body: Record<string, unknown>): void {
  const choice = body.tool_choice
  if (choice === undefined) return

  if (choice === 'none') {
    delete body.tool_choice
    delete body.tools
    return
  }
  if (typeof choice === 'string') return
  if (typeof choice !== 'object' || choice === null) {
    delete body.tool_choice
    return
  }

  const obj = choice as Record<string, unknown>
  const type = typeof obj.type === 'string' ? obj.type : ''

  if (type === 'none') {
    delete body.tool_choice
    delete body.tools
    return
  }
  if (type === 'auto' || type === 'required') {
    body.tool_choice = type
    return
  }
  if (type === 'function') {
    const fn = obj.function as Record<string, unknown> | undefined
    const name = fn !== undefined && typeof fn.name === 'string' ? fn.name : ''
    if (name.length > 0) {
      body.tool_choice = name
      return
    }
  }
  delete body.tool_choice
}

/** tools[].function.parameters 从对象序列化成字符串（SOLO 要求）。 */
function normalizeTools(body: Record<string, unknown>): void {
  const tools = body.tools
  if (!Array.isArray(tools)) return

  for (const raw of tools) {
    if (typeof raw !== 'object' || raw === null) continue
    const tool = raw as Record<string, unknown>
    const fn = tool.function as Record<string, unknown> | undefined
    if (fn === undefined) continue
    const parameters = fn.parameters
    if (typeof parameters === 'object' && parameters !== null) {
      fn.parameters = JSON.stringify(parameters)
    }
  }
}

/**
 * OpenAI 请求体 → SOLO 请求体。
 *
 * 改写规则（对官方客户端的实测结果）：
 * 1. `stream` 强制为 `true`，非流式由调用方自己聚合
 * 2. 按模型补 `function`（v5.6.0：agent_lite 优先，见 {@link channelForModel}）
 * 3. messages 逐条转换
 * 4. `model` 同时写进 `config_name` 与 `model`
 * 5. `reasoning_effort` 按模型族翻成合法枚举（见 {@link toProviderEffort}）
 * 6. `tool_choice` 归一化
 * 7. `tools[].function.parameters` 序列化成字符串
 */
export function transformToSOLO(
  openaiBody: Record<string, unknown>,
  channel?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...openaiBody,
    stream: true,
    // 上游做参数绑定校验，缺了直接 400（binding: expr_path=app_version_code）。
    // 注意必须是数字，传字符串会报 unmarshal 错误。
    app_version_code: Number(TRAE_IDE_VERSION_CODE),
  }

  const model = typeof body.model === 'string' ? body.model : ''
  const baseModel = model.includes('__') ? model.split('__')[0]! : model
  // v3.7.1：驼峰 UI 名要先映射成 SOLO 真实 id（大小写敏感，错了连纯文本都 4001）
  const configName = baseModel.length > 0 ? toTraeModelId(baseModel) : 'glm-5.2'
  body.config_name = configName
  body.model = configName

  const resolvedChannel = channel && channel.length > 0 ? channel : channelForModel(configName)
  body.function = resolvedChannel

  if (typeof body.reasoning_effort === 'string') {
    body.reasoning_effort = toProviderEffort(configName, body.reasoning_effort)
  }

  if (Array.isArray(body.messages)) {
    body.messages = (body.messages as unknown[]).map((message) =>
      typeof message === 'object' && message !== null
        ? transformMessage(message as Record<string, unknown>)
        : message,
    )
  }

  normalizeToolChoice(body)
  normalizeTools(body)

  return body
}

// ── SSE 解析 ──

/** 单次请求的 token 用量（v5.6.0：从 `token_usage` 事件解析，用于额度面板） */
export interface TraeUsage {
  input?: number
  output?: number
  total?: number
  /** 命中 prompt 缓存的输入 token（实测字段：cache_read_input_tokens） */
  cacheHit?: number
  /** 思考消耗的 token */
  reasoning?: number
}

/** 解析后的单条 SOLO 事件。 */
interface TraeEvent {
  event: string
  response?: string
  reasoning?: string
  toolCalls?: unknown[]
  finishReason?: string
  errorCode?: number
  errorMessage?: string
  usage?: TraeUsage
}

/** SOLO tool_calls 归一化：function_call → function，去掉 SOLO 专有字段。 */
function normalizeToolCalls(calls: unknown[]): unknown[] {
  return calls.map((raw) => {
    if (typeof raw !== 'object' || raw === null) return raw
    const call = { ...(raw as Record<string, unknown>) }
    if (typeof call.function_call === 'object' && call.function_call !== null) {
      call.function = { ...(call.function_call as Record<string, unknown>) }
      delete call.function_call
    }
    const fn = call.function
    if (typeof fn === 'object' && fn !== null) {
      const target = fn as Record<string, unknown>
      delete target.namespace
      delete target.partial_arguments
    }
    return call
  })
}

/** 解析一条 `event:` + `data:` 组合。 */
function parseEvent(eventName: string, dataLine: string): TraeEvent | undefined {
  const event = eventName.trim()
  if (event.length === 0) return undefined
  if (dataLine.length === 0) return { event }

  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(dataLine) as Record<string, unknown>
  } catch {
    return { event }
  }

  const result: TraeEvent = { event }

  switch (event) {
    case 'output': {
      if (typeof raw.response === 'string') result.response = raw.response
      if (typeof raw.reasoning_content === 'string') result.reasoning = raw.reasoning_content
      if (Array.isArray(raw.tool_calls)) result.toolCalls = normalizeToolCalls(raw.tool_calls)
      break
    }
    case 'done': {
      if (typeof raw.finish_reason === 'string') result.finishReason = raw.finish_reason
      break
    }
    case 'token_usage': {
      // 形状不固定：可能平铺、也可能包在 data / usage 里
      const src = (
        (typeof raw.data === 'object' && raw.data !== null ? raw.data : null)
        ?? (typeof raw.usage === 'object' && raw.usage !== null ? raw.usage : null)
        ?? raw
      ) as Record<string, unknown>
      const num = (key: string): number | undefined =>
        typeof src[key] === 'number' ? (src[key] as number) : undefined
      result.usage = {
        input: num('input_tokens') ?? num('prompt_tokens'),
        output: num('output_tokens') ?? num('completion_tokens'),
        total: num('total_tokens'),
        // 实测（2026-12-05）字段名是 cache_read_input_tokens
        cacheHit: num('cache_read_input_tokens')
          ?? num('cache_hit_tokens')
          ?? num('cached_tokens')
          ?? num('cache_hits'),
        reasoning: num('reasoning_tokens'),
      }
      break
    }
    case 'error': {
      if (typeof raw.code === 'number') result.errorCode = raw.code
      if (typeof raw.message === 'string') result.errorMessage = raw.message
      break
    }
    default:
      break
  }

  return result
}

// ── 调用入口 ──

export interface TraeStreamCallbacks {
  onReasoning: (chunk: string) => void
  onContent: (chunk: string) => void
  onToolCall?: (deltas: unknown[]) => void
  /** v5.6.0：token_usage 事件（额度面板用） */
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
   * 那是 WebView 的原始 fetch，受 CORS 约束且发不出 UA / X-Device-Id。
   */
  fetchFn?: typeof fetch
  /** 凭据被刷新时的回写回调（refresh_token 会轮换，不回写就废）。 */
  onCredentialRotated?: (credential: TraeCredential) => void
}

/** 判断错误信息是否值得重试一次（换完 token 重发）。 */
function isAuthFailure(status: number, message: string): boolean {
  if (status === 401 || status === 403) return true
  return /token|expired|unauthor|jwt/i.test(message)
}

/**
 * 一次完整的 TRAE 对话（流式推进回调）。
 *
 * 内部会自动处理 token 过期：命中 401/403 时刷新一次并重试，
 * 刷新结果通过 `onCredentialRotated` 交给调用方持久化。
 *
 * ## v7.0.3：拆掉 4001 盲试阶梯
 *
 * 旧实现（v7.0.0~v7.0.2）在 4001 时按「记住的通道 → 主通道 → solo_agent →
 * work_lite」× 「带/不带思考档」最多打 4 次请求。实测下来是三个误判叠出来的：
 *  1. 通道是**固定的配置表**，不是需要运行时猜的 —— 现在由真值表直接决定
 *  2. `reasoning_effort` 三条通道**全都接受**（glm-5.3 / qwen3.8-flash 都实测过），
 *     「去掉思考档再试」从来不是解药
 *  3. 每次盲试都白烧一次配额，还会撞上真限流
 *
 * 现在只保留**一次** `solo_agent` 兜底 —— 应对「服务端配置表漂移」这一种情况，
 * 而且它只在 4001（且一个字都没吐）时触发。
 */
export async function streamTraeChat(options: TraeChatOptions): Promise<{ finishReason: string | null }> {
  const { model, body, callbacks, signal } = options
  // 默认走原生流式：WebView fetch 发不出 UA / X-Device-Id（见 buildHeaders 注释）
  const fetchFn = options.fetchFn ?? nativeStreamFetch

  let credential = options.credential
  let rotated = false
  /** 本轮是否已经向 UI 吐过内容（吐过就不能换通道重试，否则会重复） */
  let emitted = false

  // 过期就先刷，省一次失败的往返
  if (isCredentialExpiring(credential)) {
    credential = await refreshCredential(credential)
    options.onCredentialRotated?.(credential)
    rotated = true
  }

  const url = `${TRAE_AGENT_HOST}${TRAE_CHAT_PATH}`
  const baseModel = model.includes('__') ? model.split('__')[0]! : model
  const primaryChannel = channelForModel(toTraeModelId(baseModel))

  /** 用指定通道跑一次完整请求（含 401 刷新重试 + SSE 解析） */
  const runWithChannel = async (channel: string): Promise<{ finishReason: string | null }> => {
    const payload = transformToSOLO({ ...body, model }, channel)

    const send = async (): Promise<Response> =>
      fetchFn(url, {
        method: 'POST',
        headers: buildHeaders(credential, true),
        body: JSON.stringify(payload),
        signal,
      })

    let response = await send()

    if (!response.ok && (response.status === 401 || response.status === 403) && !rotated) {
      const probe = await response.text().catch(() => '')
      if (isAuthFailure(response.status, probe)) {
        credential = await refreshCredential(credential)
        options.onCredentialRotated?.(credential)
        rotated = true
        response = await send()
      } else {
        throw new Error(`TRAE 请求失败（${response.status}）：${probe.slice(0, 200)}`)
      }
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`TRAE 请求失败（${response.status}）：${text.slice(0, 300)}`)
    }

    const reader = response.body?.getReader()
    if (!reader) throw new Error('无法读取 TRAE 响应流')

    const decoder = new TextDecoder()
    let buffer = ''
    let eventName = ''
    let dataLine = ''
    let finishReason: string | null = null
    let sawAnyContent = false

    const flush = (): void => {
      if (eventName.length === 0 && dataLine.length === 0) return
      const parsed = parseEvent(eventName, dataLine)
      eventName = ''
      dataLine = ''
      if (parsed === undefined) return

      if (parsed.event === 'error') {
        const code = parsed.errorCode ?? 0
        const message = parsed.errorMessage ?? '未知错误'
        /* 每种码给一句人话（v7.0.3 按实测重写，别再写「等几分钟」）：
         * - 4011 是「请求不像官方客户端」，缺 UA 或设备指纹，**不是限流**
         * - 4001 是参数/配置表被拒，基本等于「这个模型 id 服务不了」
         * - 3003 是上游模型服务不可用（内层 message 才是真因，常见是不支持图片）
         */
        let hint = ''
        if (code === 4001) {
          hint = '（这个模型 id 被服务端拒了：多半是它已下线，或不在当前通道的配置表里）'
        } else if (code === 4011) {
          hint = '（请求没被认成官方客户端：缺 User-Agent 或设备指纹。这是程序 bug，不是账号被限流）'
        } else if (code === 401 || code === 403) {
          hint = '（登录态失效：去「设置 → AI 配置」重新登录 TRAE）'
        } else if (code === 3003) {
          hint = '（上游模型服务不可用。若本轮带了图片，多半是这个模型不支持图片输入）'
        }
        throw new Error(`TRAE 流内错误（${code}）：${message}${hint}`)
      }
      if (parsed.reasoning !== undefined && parsed.reasoning.length > 0) {
        emitted = true
        callbacks.onReasoning(parsed.reasoning)
      }
      if (parsed.response !== undefined && parsed.response.length > 0) {
        emitted = true
        sawAnyContent = true
        callbacks.onContent(parsed.response)
      }
      if (parsed.toolCalls !== undefined && parsed.toolCalls.length > 0) {
        emitted = true
        callbacks.onToolCall?.(parsed.toolCalls)
      }
      if (parsed.usage !== undefined) {
        callbacks.onUsage?.(parsed.usage)
      }
      if (parsed.finishReason !== undefined) {
        finishReason = parsed.finishReason
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, '')
          if (line.length === 0) {
            flush()
            continue
          }
          if (line.startsWith('event:')) {
            const next = line.slice(6).trim()
            if (next.length > 0) {
              if (eventName.length > 0) flush()
              eventName = next
            }
            continue
          }
          if (line.startsWith('data:')) {
            dataLine += line.slice(5).trim()
            continue
          }
          // 其余字段（id: / retry: 等）忽略
        }
      }
      flush()
    } finally {
      /* 正常读完 / 中途抛错 / 被 abort，都必须放手：
       * 抛错时 cancel 会让原生立刻断连，不然服务端还在生成，白白烧额度。 */
      void reader.cancel().catch(() => undefined)
    }

    // v7.3.0：没收到 done 帧却结束了 —— 不能伪装成正常 'stop'（会把截断/异常断流
    // 藏起来）；标成 'interrupted' 交给上层按「恶性打断」续写。
    if (finishReason === null && sawAnyContent) finishReason = 'interrupted'
    if (finishReason === null && !sawAnyContent) {
      throw new Error('TRAE 返回了空结果（可能是当日额度已用完）')
    }
    return { finishReason }
  }

  try {
    return await runWithChannel(primaryChannel)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const isAbort = (error as Error)?.name === 'AbortError'
    /* 唯一的兜底：4001 + 一个字都没吐 + 主通道不是 solo_agent。
     * solo_agent 是实测最宽松的一组（qwen3.8-flash / kimi-k2.8-preview 只在这跑得动），
     * 所以服务端配置表哪天把某个模型挪过去，这一次重试能救回来。 */
    if (isAbort || emitted || !message.includes('4001') || primaryChannel === TRAE_SOLO_AGENT_FUNCTION) {
      throw error
    }
    console.warn('[trae] 4001，改用兜底通道 solo_agent 重试一次：', baseModel)
    return await runWithChannel(TRAE_SOLO_AGENT_FUNCTION)
  }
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
