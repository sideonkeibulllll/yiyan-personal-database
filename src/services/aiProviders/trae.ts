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

import { Capacitor } from '@capacitor/core'
import { getProbe, recordProbe } from '@/utils/modelCapability'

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
 * 2026-12-05 实测：work_lite / agent_lite / agent 三条通道对同一凭据都返回 200，
 * 所以默认走 agent_lite —— 1M 窗口 + 真思考档位 + 更大的输出上限。
 * 配置表里 agent_lite 组不包含的模型仍退回 work_lite（否则 4001）。
 */
const TRAE_FUNCTION = 'solo_work_lite'
const TRAE_AGENT_FUNCTION = 'solo_agent_lite'
/** v7.0.2 实测：solo_agent（不带 lite）是第三组，qwen3.8-flash 只在这里认得 */
const TRAE_SOLO_AGENT_FUNCTION = 'solo_agent'

/**
 * 已确认在 `solo_agent_lite` 组里存在的模型 id（其余保持 work_lite）。
 *
 * ⚠️ v7.0.2 实测纠正：`qwen3.8-flash` **不在 agent_lite / work_lite**，
 * 两条都 4001；它只在 `solo_agent` 组里能跑（带 X-Device-Id 头后实测通过）。
 */
const AGENT_LITE_MODELS = new Set([
  'deepseek-v4.1-flash',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.3-flashx',
  'kimi-k3',
  'kimi-k3.1-pro',
  'mimo-v2.6-flash',
  'mimo-v2.6-pro',
  'minimax-m3',
  'qwen3.8-max',
])

/** 显式指定通道的模型（实测得来，优先于上面的默认分组） */
const MODEL_CHANNEL_OVERRIDES: Record<string, string> = {
  'qwen3.8-flash': TRAE_SOLO_AGENT_FUNCTION,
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
 * 构造对话请求头。
 *
 * ## v7.0.2 实测（重要，推翻了之前「只有三个头」的结论）
 *
 * 2026-12-11 用真凭据直连实测：
 * - 只带 `Content-Type / Authorization / X-App-Id` → 服务端回 **4011**
 *   「your requests have exceeded the rate limit」——**但那是伪装**。
 *   换个模型、换个通道、等二十分钟，全是 4011。
 * - 加上 **`X-Device-Id`** 一个头 → 立刻变成正常流（首个事件是
 *   `session_id` + 计时信息，随后就是 `response` 正文）。
 * - 这也解释了「7.0.0 之后全模型报错」：TRAE 服务端在这段时间开始要求设备指纹，
 *   和 7.0.0 的改动其实是**撞车**不是因果。同款坑以前在「签到限流」上踩过一次。
 *
 * 注意 `X-Device-Id` **不在 CORS 白名单里**（白名单只有 Content-Type /
 * Authorization / X-Tt-Logid / X-Tt-Env / X-Jwt-Token / X-Use-Ppe / Pragma /
 * Cache-Control / Expires / X-App-Id），所以浏览器里加了会 `Failed to fetch`。
 * 但 Android 上 `CapacitorHttp.enabled=true` 会把 fetch 改走原生（不受 CORS 约束），
 * 因此按平台分流：原生补全官方头，web 保持精简头（web 只是开发预览，不指望能跑通）。
 */
export function buildHeaders(credential: TraeCredential, stream: boolean): Record<string, string> {
  const base: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-App-Id': TRAE_APP_ID,
  }

  // Web：受 CORS 预检限制，多一个头就 Failed to fetch
  if (Capacitor.getPlatform() === 'web') return base

  const extra: Record<string, string> = {
    // ↓ 真正让请求被受理的那个头（v7.0.2 实测）
    'X-Device-Id': credential.device_id,
    'X-Machine-Id': credential.machine_id,
    'X-Cloudide-Token': credential.access_token,
    'X-Ide-Token': credential.access_token,
    'X-Jwt-Token': credential.access_token,
    'X-Device-Type': 'macos',
    'X-Os-Version': TRAE_OS_VERSION,
    'X-Ide-Version': TRAE_IDE_VERSION,
    'X-Ide-Version-Code': TRAE_IDE_VERSION_CODE,
    'X-User-Region': 'CN',
  }
  if (credential.uid) extra['X-Uid'] = credential.uid
  // 空值头不如不带（空 X-Device-Id 只会换来又一次「伪装限流」）
  for (const key of Object.keys(extra)) {
    if (!extra[key]) delete extra[key]
  }
  return { ...base, ...extra }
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
  /** 流式请传 `window.CapacitorWebFetch`，非流式用默认 fetch 即可。 */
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
 */
export async function streamTraeChat(options: TraeChatOptions): Promise<{ finishReason: string | null }> {
  const { model, body, callbacks, signal } = options
  const fetchFn = options.fetchFn ?? fetch

  let credential = options.credential
  let rotated = false

  // 过期就先刷，省一次失败的往返
  if (isCredentialExpiring(credential)) {
    credential = await refreshCredential(credential, fetch)
    options.onCredentialRotated?.(credential)
    rotated = true
  }

  const url = `${TRAE_AGENT_HOST}${TRAE_CHAT_PATH}`

  /**
   * v7.0.0：4001 自愈阶梯（把「常数表」换成「实测 + 记住」）。
   *
   * 4001（`param is invalid`）的字面完全不说是谁的错，实测下来至少三种：
   *  1. 模型不在该 function 组里（服务端分组是会变的配置表，我们的快照必然过期）
   *  2. 模型 id 大小写/连字符不对（走 {@link TRAE_MODEL_IDS}）
   *  3. **模型不吃 reasoning_effort**（Flash 一类不带思考档位，发了就 4001）
   *
   * 旧实现只按 (1) 换一次通道，不试 (3)、也不记结果 —— 于是同一个模型每次都要
   * 先错一遍，主人看到的就是「3.8-Flash 又用不了了」。现在：
   *  - 通道顺序：**上次实测走通的** → 主通道 → 备用通道
   *  - 每个通道再试「带思考档 / 去掉思考档」两种
   *  - 只有「一个字都没吐出来 + 报 4001」才往下试（吐过再试会重复内容）
   *  - 走通的那组 (channel, noThink) 写进本地探测表，下次直接命中，不再白试
   */
  const baseModel = model.includes('__') ? model.split('__')[0]! : model
  const primaryChannel = channelForModel(toTraeModelId(baseModel))

  /** 上次实测走通的路（通道 + 是否要带思考档） */
  const knownRoute = getProbe('trae', baseModel)

  /* v7.0.2：候选通道多了 `solo_agent` —— 实测 qwen3.8-flash 只认这一条。
   * 顺序：记住的 → 主通道 → solo_agent → work_lite，最多取 3 条，
   * 免得 4001 时一口气打出七八个请求。 */
  const channelPlan = Array.from(new Set([
    knownRoute?.channel,
    primaryChannel,
    TRAE_SOLO_AGENT_FUNCTION,
    TRAE_FUNCTION,
    TRAE_AGENT_FUNCTION,
  ].filter((c): c is string => typeof c === 'string' && c.length > 0))).slice(0, 3)

  const hasEffort = typeof body.reasoning_effort === 'string'
  /**
   * 思考档顺序：记住「不吃」就先不带，但仍保留「带」作为下一级 ——
   * 万一哪天 Flash 也支持思考档了，试一次就能把 noThink 改回来，不用发版。
   */
  const effortPlan = knownRoute?.noThink === true ? [false, true] : [true, false]

  const attempts: Array<{ channel: string; keepEffort: boolean }> = []
  for (const channel of channelPlan) {
    for (const keepEffort of effortPlan) {
      // 本来就没带思考档 → 不必再来一遍「去掉」
      if (!hasEffort && !keepEffort) continue
      attempts.push({ channel, keepEffort: hasEffort ? keepEffort : false })
    }
  }
  // 最多 4 次：再多就变成拿用户的等待时间试错
  if (attempts.length > 4) attempts.length = 4

  /** 本次尝试是否已经向 UI 吐过任何东西（吐过就不能重试，否则会重复） */
  let emittedInAttempt = false

  /** 跑一次完整请求（含 401 刷新重试 + SSE 解析） */
  const runAttempt = async (channel: string, keepEffort: boolean): Promise<{ finishReason: string | null }> => {
    emittedInAttempt = false
    const outline: Record<string, unknown> = { ...body, model }
    // 去掉思考档：有些模型（Flash 一类）压根没有 thinking 档位，带上去就 4001
    if (!keepEffort) delete outline.reasoning_effort
    const payload = transformToSOLO(outline, channel)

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
        credential = await refreshCredential(credential, fetch)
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
      /* 每种码给一句人话（v7.0.1）。
       * 4011 是 v7.0.1 实测出来的：**HTTP 仍是 200**，先在流里吐一条
       * `{"code":4011,"message":"your requests have exceeded the rate limit"}`，
       * 再补一个 finish_reason=stop。也就是说它压根不是「模型/通道/参数」问题，
       * 而是这个账号当前被限流 —— 换模型、换通道、改思考档全都救不了。 */
      let hint = ''
      if (code === 4001) {
        hint = '（换模型 id / 通道都被拒了：先试别的模型；若只有这个模型报错，多半是它的名字大小写没在映射表里）'
      } else if (code === 4011) {
        hint = '（服务端把「请求不像官方客户端」也伪装成限流。v7.0.2 已补 X-Device-Id 设备头；若仍报，多半是真限流：等几分钟，或换账号/提供商）'
      } else if (code === 401 || code === 403) {
        hint = '（登录态失效：去「设置 → AI 配置」重新登录 TRAE）'
      }
      throw new Error(`TRAE 流内错误（${code}）：${message}${hint}`)
    }
    if (parsed.reasoning !== undefined && parsed.reasoning.length > 0) {
      emittedInAttempt = true
      callbacks.onReasoning(parsed.reasoning)
    }
    if (parsed.response !== undefined && parsed.response.length > 0) {
      emittedInAttempt = true
      sawAnyContent = true
      callbacks.onContent(parsed.response)
    }
    if (parsed.toolCalls !== undefined && parsed.toolCalls.length > 0) {
      emittedInAttempt = true
      callbacks.onToolCall?.(parsed.toolCalls)
    }
    if (parsed.usage !== undefined) {
      callbacks.onUsage?.(parsed.usage)
    }
    if (parsed.finishReason !== undefined) {
      finishReason = parsed.finishReason
    }
  }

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

  if (finishReason === null && sawAnyContent) finishReason = 'stop'
  if (finishReason === null && !sawAnyContent) {
    throw new Error('TRAE 返回了空结果（可能是当日额度已用完）')
  }

    return { finishReason }
  }

  let lastError: unknown = null
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i]!
    try {
      const result = await runAttempt(attempt.channel, attempt.keepEffort)
      // 实测通过 → 记住这条路（通道 + 要不要带思考档），下次直接命中
      recordProbe('trae', baseModel, {
        channel: attempt.channel,
        noThink: hasEffort ? !attempt.keepEffort : knownRoute?.noThink,
      })
      if (i > 0) {
        console.log('[trae] 4001 阶梯命中：', baseModel, attempt.channel, attempt.keepEffort ? '带思考档' : '去思考档')
      }
      return result
    } catch (err) {
      lastError = err
      const message = err instanceof Error ? err.message : String(err)
      const isAbort = (err as Error)?.name === 'AbortError'
      if (isAbort || emittedInAttempt) throw err

      /* 4011 是账号限流，实测窗口以「分钟级」计（2026-12-10 连续 20 分钟都是 4011，
       * 单条干净请求也一样）。所以**不做重试** —— 2 秒后再打只是白烧一次配额、
       * 让惩罚窗口更长。直接如实抛给用户：限流，等会儿/换账号。 */
      if (message.includes('4011')) throw err

      // 只有「4001 + 一个字都没吐 + 还有下一级」才继续换通道/去思考档
      if (!message.includes('4001') || i === attempts.length - 1) throw err
      console.warn('[trae] 4001，换下一级：', baseModel, '→', attempts[i + 1])
    }
  }
  throw lastError instanceof Error ? lastError : new Error('TRAE 请求失败（未知原因）')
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

/** 用简化头访问 Ug（签到/积分）端点——实测这三个接口都接受。 */
function ugHeaders(credential: TraeCredential): Record<string, string> {
  const minimal: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': TRAE_USER_AGENT,
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-User-Region': 'CN',
    'X-Device-Id': credential.device_id,
  }
  // Web：受 CORS 白名单限制，只能带精简头（多了会 Failed to fetch）。
  // 原生端走 CapacitorHttp（无预检），补上官方客户端同款头 —— claim 比 status 校验更严
  // （设备指纹 / machine_id 绑定），缺头正是「积分能查、签到没反应」的常见原因。
  if (Capacitor.getPlatform() === 'web') return minimal
  return {
    ...minimal,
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
