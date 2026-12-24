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
// 旧对话路径 `/api/agent/v3/llm_utils_chat` 已废弃（2026-12 起消费账号被网关
// 直接 403 access_rejected），现统一走 TRAE_RAW_CHAT_PATH，见下方常量说明。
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
 * raw 对话通道（2026-12-24 第 7 次 4011 修复后唯一对话入口）。
 *
 * ⚠️ **历史教训（勿回退）**：旧 `/api/agent/v3/llm_utils_chat` 是官方客户端的
 * 「辅助」通道（标题生成 / input 优化 / fast-apply），消费账号从 2026-12 下旬起
 * 打它会被网关直接拒绝——HTTP 403
 * `{"code":4011,"message":"access_rejected [U002]"}`（偶尔仍是流内伪 4011
 * `rate limit`）。同一凭据、同一请求头、同一 body，改走官方 IDE 用的
 * `/api/ide/v2/llm_raw_chat` 立刻 HTTP 200 + 正常流，**再次证明 4011 不是限流**。
 *
 * raw 通道要求（2026-12-24 逐项实测）：
 * - 请求体：`model_name = <config_name>__dev`（Max 档是 `__max`）+ `config_source: 1`
 * - `function` 必须是目录里列出该模型的通道。用 `batch_get_detail_param`
 *   （版本码 20261124）核对过：本项目 UI 里的模型**全部都在 `solo_agent` 名册中**，
 *   所以统一走 `solo_agent`；发错通道会回流内 `4001 param is invalid`。
 * - 请求头：`X-Plugin-Channel: desktop`、`X-App-Function` / `X-Ide-Function`
 *   与 `function` 一致，`X-Ide-Version: 3.4.28` / `X-Ide-Version-Code: 20261130`。
 * - `X-Device-Id` 必须是 15 位纯数字（旧 32hex / 16 位值会被拒），
 *   `X-Machine-Id` 用 64 位 hex；均由 uid 确定性派生（见 deriveChat*）。
 */
const TRAE_RAW_CHAT_PATH = '/api/ide/v2/llm_raw_chat'
const TRAE_RAW_CHANNEL = 'solo_agent'
/** raw 通道实测可用的 IDE 协议版本（与模型目录版本 20261124 是两回事） */
const TRAE_RAW_IDE_VERSION = '3.4.28'
const TRAE_RAW_IDE_VERSION_CODE = '20261130'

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

/** FNV-1a 32 位有符号安全散列（零依赖、同步，用于派生稳定设备标识）。 */
function fnv1a32(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * 对话用 `X-Device-Id`：必须是 **15 位纯数字**。
 *
 * 2026-12-24 实测：凭据里登录生成的 `device_id`（16/32 位）直传会被对话端点拒；
 * 上游只接受 15 位纯数字形态。这里按 uid 确定性派生，每个账号稳定一个值
 * （官方做法是设备注册号；实测派生值同样通过）。
 */
function deriveChatDeviceId(credential: TraeCredential): string {
  if (/^\d{15}$/.test(credential.device_id)) return credential.device_id
  const seed = credential.uid.trim().length > 0
    ? credential.uid.trim()
    : `${credential.machine_id}|${credential.device_id}`
  let out = ''
  let round = 0
  while (out.length < 15) {
    out += String(fnv1a32(`trae-devid:${seed}:${round}`)).padStart(10, '0')
    round += 1
  }
  return out.slice(0, 15)
}

/** 对话用 `X-Machine-Id`：64 位 hex（按 uid 派生，稳定）。 */
function deriveChatMachineId(credential: TraeCredential): string {
  const seed = credential.uid.trim().length > 0
    ? credential.uid.trim()
    : `${credential.machine_id}|${credential.device_id}`
  let out = ''
  for (let i = 0; i < 8; i += 1) {
    out += fnv1a32(`trae-machine:${seed}:${i}`).toString(16).padStart(8, '0')
  }
  return out
}

function randomHex(bytes: number): string {
  let out = ''
  for (let i = 0; i < bytes; i += 1) {
    out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0')
  }
  return out
}

/** RFC 4122 v4 UUID（没有 crypto.randomUUID 的老 WebView 也能用）。 */
function requestUuid(): string {
  const hex = randomHex(16).split('')
  hex[12] = '4'
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  const s = hex.join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}

/**
 * 构造 TRAE raw 对话请求头（2026-12-24 第 7 次 4011 定稿）。
 *
 * ## 这轮到底改了什么（对照 v7.0.3）
 *
 * v7.0.3 的结论「UA + X-Device-Id 同时存在即可」只对**旧 SOLO 辅助通道**
 * （`llm_utils_chat`）成立；12 月下旬起该通道对消费账号开始直接回
 * HTTP 403 `{"code":4011,"message":"access_rejected [U002]"}`——补齐全套官方头、
 * 升版本码、换 15 位设备号、换 IP 都无济于事。真正的解法是改走官方 IDE 的
 * raw 对话通道（`/api/ide/v2/llm_raw_chat`，见文件顶部常量注释）。
 *
 * 下面这套头是 raw 通道实测通过的组合：
 * - 必带 `User-Agent`、`Authorization: Cloud-IDE-JWT`、`X-Ide-Token`（同 token）
 * - **不发送** `X-Cloudide-Token` / `X-Uid`（官方 harness 头表里没有）
 * - `X-Device-Id` 15 位数字、`X-Machine-Id` 64 hex、`X-Device-*` 全套设备指纹
 * - `X-App-Function` / `X-Ide-Function` 必须与请求体 `function` 一致
 */
export function buildHeaders(
  credential: TraeCredential,
  stream: boolean,
  channel: string = TRAE_RAW_CHANNEL,
): Record<string, string> {
  const trace = randomHex(16)
  return {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    'User-Agent': TRAE_USER_AGENT,
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-Ide-Token': credential.access_token,
    'X-App-Id': TRAE_APP_ID,
    'X-App-Version': 'default',
    'X-Ide-Version': TRAE_RAW_IDE_VERSION,
    'X-Ide-Version-Code': TRAE_RAW_IDE_VERSION_CODE,
    'X-App-Version-Code': TRAE_RAW_IDE_VERSION_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Device-Cpu': 'Apple',
    'X-Device-Type': 'macos',
    'X-OS-Version': TRAE_OS_VERSION,
    'X-Device-Brand': TRAE_DEVICE_BRAND,
    'Request-Traffic-Type': 'prod',
    'X-Plugin-Channel': 'desktop',
    'X-User-Region': 'CN',
    'X-App-Function': channel,
    'X-Ide-Function': channel,
    'X-Request-Id': requestUuid(),
    'X-Request-ID': requestUuid(),
    'X-Custom-Trace-Id': trace,
    'X-Flow-Traceparent': `04-${trace}-${randomHex(8)}-01`,
    'X-Machine-Id': deriveChatMachineId(credential),
    'X-Device-Id': deriveChatDeviceId(credential),
  }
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
 * OpenAI 请求体 → raw 对话请求体（2026-12-24 第 7 次 4011 修复）。
 *
 * 改写规则（对 raw 通道 `/api/ide/v2/llm_raw_chat` 的实测）：
 * 1. `stream` 强制为 `true`，非流式由调用方自己聚合
 * 2. `model` 归一成服务端 config_name（大小写敏感，见 {@link toTraeModelId}）
 * 3. `config_name` / `model` 写 config_name；`model_name` 写 `<config_name>__dev`
 *    （raw 通道按明细模型名选档位）；`config_source: 1`（TRAE 官方档）
 * 4. `function` 固定为 raw 通道名（默认 `solo_agent`；发错通道会流内 4001）
 * 5. messages 逐条转换（content → [{type:'text',text}]，tool_calls → function_call）
 * 6. `reasoning_effort` 按模型族翻成合法枚举（见 {@link toProviderEffort}）
 * 7. `tool_choice` 归一化、`tools[].function.parameters` 序列化成字符串
 *
 * ⚠️ 不再写 `app_version_code`：那是旧 SOLO 辅助通道的参数绑定校验字段，
 * raw 通道实测不带它即可正常流（带了反而可能有未知字段风险）。
 */
export function transformToSOLO(
  openaiBody: Record<string, unknown>,
  channel?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...openaiBody,
    stream: true,
  }
  // 旧调用方若带过来，raw 通道不需要它
  delete body.app_version_code

  const model = typeof body.model === 'string' ? body.model : ''
  const baseModel = model.includes('__') ? model.split('__')[0]! : model
  // v3.7.1：驼峰 UI 名要先映射成服务端真实 id（大小写敏感，错了会 4001）
  const configName = baseModel.length > 0 ? toTraeModelId(baseModel) : 'glm-5.2'
  body.config_name = configName
  body.model = configName
  body.model_name = `${configName}__dev`
  body.config_source = 1
  body.function = channel !== undefined && channel.length > 0 ? channel : TRAE_RAW_CHANNEL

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

/**
 * 判断是否值得「刷新 token 后重发」。
 *
 * 401 一律算；403 只有正文明确是 token 失效才算。⚠️ 2026-12-24 教训：
 * 旧逻辑把 403 无条件当鉴权失败，于是网关回
 * `403 {"code":4011,"message":"access_rejected [U002]"}` 时会白刷一次
 * refresh_token（refresh_token 会轮换，多刷还可能把凭据搞乱）。
 * 403/4011 是网关拒绝，不是登录态过期，**不要刷新**。
 */
function isAuthFailure(status: number, message: string): boolean {
  if (status === 401) return true
  if (status === 403) return /1001|token|expired|unauthor|jwt/i.test(message)
  return false
}

/** 统一的可读 HTTP 错误文案（403 access_rejected 单独给提示）。 */
function describeHttpFailure(status: number, text: string): string {
  const accessRejected = status === 403 && /access_rejected|"code"\s*:\s*4011|\b4011\b/.test(text)
  const hint = accessRejected
    ? '（请求被 TRAE 网关以 4011/access_rejected 拒绝。这不是限流，也不要等时间：先确认 App 是最新版——旧版走已废弃的 llm_utils_chat 通道必被拒；新版走 raw 通道。若新版仍报，多半是该账号被平台标记异常或模型被风控）'
    : ''
  return `TRAE 请求失败（${status}）${hint}：${text.slice(0, 300)}`
}

/**
 * 一次完整的 TRAE 对话（流式推进回调）。
 *
 * 内部会自动处理 token 过期：命中 401（或正文表明 token 失效的 403）时刷新一次
 * 并重试，结果通过 `onCredentialRotated` 交给调用方持久化。
 *
 * ## 2026-12-24（第 7 次 4011）：改走 raw 通道
 *
 * - 对话端点从旧辅助通道 `/api/agent/v3/llm_utils_chat` 换成官方 IDE 的
 *   `/api/ide/v2/llm_raw_chat`（见文件顶部常量注释）。
 * - 请求体带 `model_name=<config>__dev` + `config_source: 1`。
 * - 通道固定 `solo_agent`（目录实测：本项目所有模型都在该名册里）。
 * - 仅保留「4001 + 一个字都没吐 + 主通道不是 solo_agent_lite」时换
 *   `solo_agent_lite` 的一次兜底，应对服务端名册漂移；不再按 4011 盲试。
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

  // raw 对话通道：旧 llm_utils_chat 已被网关拒绝（403 access_rejected / 伪 4011）
  const url = `${TRAE_AGENT_HOST}${TRAE_RAW_CHAT_PATH}`
  const baseModel = model.includes('__') ? model.split('__')[0]! : model
  const primaryChannel: string = TRAE_RAW_CHANNEL

  /** 用指定通道跑一次完整请求（含 401 刷新重试 + SSE 解析） */
  const runWithChannel = async (channel: string): Promise<{ finishReason: string | null }> => {
    const payload = transformToSOLO({ ...body, model }, channel)

    const send = async (): Promise<Response> =>
      fetchFn(url, {
        method: 'POST',
        headers: buildHeaders(credential, true, channel),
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
        throw new Error(describeHttpFailure(response.status, probe))
      }
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(describeHttpFailure(response.status, text))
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
        /* 每种码给一句人话（2026-12-24 按第 7 次 4011 的定论重写）：
         * - 4011 在 raw 通道上出现，通常是账号被平台标记异常 / 模型不在当前通道名册
         *   （旧通道 llm_utils_chat 的 4011 是伪限流，现在该通道已被网关直接 403 拒）
         * - 4001 是参数/配置表被拒，基本等于「这个模型 id 服务不了或通道选错」
         * - 3003 是上游模型服务不可用（内层 message 才是真因，常见是不支持图片）
         */
        let hint = ''
        if (code === 4001) {
          hint = '（模型 id 或通道不被服务端接受：多半是它已下线，或不在当前通道名册里）'
        } else if (code === 4011) {
          hint = '（raw 通道仍回 4011：通常是账号被平台标记异常，或该模型不在 solo_agent 名册；不是网络限流，别等时间）'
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
    /* 唯一兜底：4001 + 一个字都没吐 + 主通道不是 solo_agent_lite。
     * 服务端名册若把某个模型从 solo_agent 挪走，换 solo_agent_lite 还能救一次；
     * 4011 / 403 access_rejected 不做任何重试（不是限流，重试只会白烧）。 */
    if (isAbort || emitted || !message.includes('4001') || primaryChannel === 'solo_agent_lite') {
      throw error
    }
    console.warn('[trae] raw 通道 4001，改用 solo_agent_lite 重试一次：', baseModel)
    return await runWithChannel('solo_agent_lite')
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
