/**
 * TRAE agent 任务通道（create_agent_task）协议层 —— 2027-01-02 第 8 次 4011 修复
 *
 * ## 为什么又换通道（别再走回头路）
 *
 * 2026-12-24 第 7 次修复把对话从 `llm_utils_chat` 换到了 IDE 的 raw 通道
 * `/api/ide/v2/llm_raw_chat`。12 月下旬起网关又上了新闸：同一凭据、同一请求体
 * 打 raw 通道，HTTP 200 但流内立刻回 `4011 your requests have exceeded the rate limit`
 * （伪限流，等多久都没用；补 `X-Helios`/`X-Medusa`、升版本头、换设备号全都无效）。
 * 旧 `llm_utils_chat` 仍回 HTTP 403 `access_rejected [U002]`。
 *
 * 现在（2027-01-02 实测）唯一能正常出流的是官方客户端同款的 **agent 任务通道**：
 *   `POST /api/agent/v3/create_agent_task`（请求体 AES-256-GCM 加密封装）
 * 实测 HTTP 200 + 正常 SSE：文字、思考、工具调用（run_mcp）都通。
 *
 * ## 协议要点（移植自 magpie-community/plugins 的 TRAE 插件，MIT；并对照
 * shuishuipingan/trae2api-hub 的抓包结论）
 *
 * - **加封**：客户端密钥（`BASE_KEY`）前 8 字节与 8 字节随机盐 XOR → AES-256-GCM 密钥；
 *   12 字节 nonce；`x-requested-at`（unix 秒）作 AAD；body = base64(nonce ‖ 密文 ‖ tag)；
 *   盐以 hex 放 `x-request-pin`。
 * - **请求体**：整段对话摊平成一个 prompt 放 `user_input` / `render_context.variables`；
 *   工具作为名为 `client` 的 MCP server 下发；`available_tool_list` 必须 ≥10 项
 *   （不足会被 403 `4011 access_rejected [U002]` 拒），这里统一补到 16 个占位槽。
 * - **响应事件**：`thought`（**正文**在 `thought` 字段，`reasoning_content` 才是思考）、
 *   `output`/`message`（`response`/`content` 正文）、`tool_call`（`run_mcp` 包装）、
 *   `token_usage`、`turn_completion`、`error`。子 agent 的事件带 `parent_agent_run_id`
 *   要丢掉；有工具时 Trae 自己的 ToolSearch/DeferExecuteTool 探测步骤的思考也要过滤。
 * - 图片必须走上传接口换成资源 id，不能内联 image_url（见 `uploadTaskImage`）。
 *
 * @module services/aiProviders/traeAgentTask
 */

import type { TraeCredential, TraeUsage } from './trae'
import { hasNativeTraeStream, nativeSealAgentTaskBody, nativeUploadTraeImage } from './traeStream'

export const TRAE_TASK_HOST = 'https://trae-api-cn.mchost.guru'
export const TRAE_TASK_PATH = '/api/agent/v3/create_agent_task'
export const TRAE_TASK_URL = `${TRAE_TASK_HOST}${TRAE_TASK_PATH}`

/** 客户端对任务通道自称的身份（参考实现用 3.4.38 / 20261124 实测可用） */
const TASK_CLIENT_VERSION = '3.4.38'
const TASK_CLIENT_CODE = '20261124'
/** 官方客户端密钥（随客户端分发，非用户凭据；抓包得到） */
const BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'

const UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url'
const UPLOAD_DONE_PATH = '/api/ide/v1/commit_resource_upload_result'

// ── 字节 / 编码小工具 ──

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) out += (bytes[i] ?? 0).toString(16).padStart(2, '0')
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i] ?? 0)
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** 拷贝成独立 ArrayBuffer（WebCrypto 的 BufferSource / fetch 的 BodyInit 都要 ArrayBuffer 载体） */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(out).set(bytes)
  return out
}

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  globalThis.crypto.getRandomValues(buf)
  return bytesToHex(buf)
}

/** RFC 4122 v4 UUID（不用 crypto.randomUUID，兼容老 WebView） */
export function randomUuid(): string {
  const hex = randomHex(16).split('')
  hex[12] = '4'
  hex[16] = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16)
  const s = hex.join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}

// ── 请求体封装（AES-256-GCM） ──

export interface SealedTraeBody {
  /** base64(nonce ‖ 密文 ‖ tag)，直接作为 HTTP body */
  body: string
  /** 盐的 hex，放 X-Request-Pin */
  pin: string
  /** unix 秒字符串，放 X-Requested-At（同时是 AAD） */
  at: string
}

/**
 * 把明文 JSON 封装成任务通道要求的密文 body。
 *
 * 优先 WebCrypto（安卓 WebView 的 https://localhost 是安全上下文，Node 22 也有）；
 * 没有 subtle（极老 WebView）时退回原生插件 `seal`（javax.crypto 同算法）。
 */
export async function sealAgentTaskBody(plain: string): Promise<SealedTraeBody> {
  const subtle = globalThis.crypto?.subtle
  if (subtle === undefined) {
    const viaNative = await nativeSealAgentTaskBody(plain)
    if (viaNative !== null) return viaNative
    throw new Error('TRAE 加密失败：当前环境既没有 WebCrypto，也没有原生加密插件')
  }
  const salt = new Uint8Array(8)
  const nonce = new Uint8Array(12)
  globalThis.crypto.getRandomValues(salt)
  globalThis.crypto.getRandomValues(nonce)
  const at = String(Math.floor(Date.now() / 1000))
  const key = hexToBytes(BASE_KEY_HEX)
  for (let i = 0; i < 8; i += 1) key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0)
  const cryptoKey = await subtle.importKey('raw', toArrayBuffer(key), 'AES-GCM', false, ['encrypt'])
  const encoder = new TextEncoder()
  const cipher = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(encoder.encode(at)), tagLength: 128 },
      cryptoKey,
      toArrayBuffer(encoder.encode(plain)),
    ),
  )
  return {
    body: bytesToBase64(concatBytes(nonce, cipher)),
    pin: bytesToHex(salt),
    at,
  }
}

// ── 请求头 ──

/**
 * 任务通道请求头。`sealed` 为空时是普通 JSON 调用（图片上传那三步用）。
 *
 * ⚠️ 这套头是实测有效组合：UA 是 `TraeClient/TTNet`、带 X-Cloudide-Token / X-Uid、
 * 版本 3.4.38 / 20261124、`X-Plugin-Channel: stable_cn`。别再拿旧 SOLO/raw 那套头过来混。
 */
export function buildTaskHeaders(
  credential: TraeCredential,
  sealed: { pin: string; at: string } | null,
): Record<string, string> {
  const trace = randomHex(16)
  const span = randomHex(8)
  const reqId = `req_${randomUuid()}`
  return {
    'Content-Type': 'application/json',
    Accept: sealed !== null ? 'text/event-stream' : 'application/json',
    'User-Agent': 'TraeClient/TTNet',
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-Cloudide-Token': credential.access_token,
    'X-Ide-Token': credential.access_token,
    'X-Uid': credential.uid,
    'X-App-Id': APP_ID,
    'App-Version': TASK_CLIENT_VERSION,
    'X-App-Version': TASK_CLIENT_VERSION,
    'X-Ide-Version': TASK_CLIENT_VERSION,
    'X-Ide-Version-Code': TASK_CLIENT_CODE,
    'X-App-Version-Code': TASK_CLIENT_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Plugin-Channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-Device-Id': credential.device_id,
    'X-Machine-Id': credential.machine_id,
    'X-Device-Type': 'windows',
    'X-Device-Cpu': 'Intel',
    'X-OS-Version': 'Windows 11 Pro',
    'X-Device-Brand': encodeURIComponent('All Series'),
    'Request-Traffic-Type': 'prod',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Custom-Trace-Id': trace,
    Traceparent: `00-${trace}-${span}-01`,
    'X-Flow-Traceparent': `04-${trace}-${span}-01`,
    'X-Request-Id': reqId,
    'X-Trae-Request-Id': randomUuid(),
    ...(sealed !== null ? { 'X-Request-Pin': sealed.pin, 'X-Requested-At': sealed.at, 'X-Requested-At-Ms': String(Date.now()) } : {}),
  }
}

// ── 消息摊平（多轮对话 → 一段 prompt） ──

export interface FlatImage {
  /** MIME（只接受 png / jpeg / webp / gif） */
  mime: string
  /** 原图 base64（不含 data: 前缀） */
  dataBase64: string
}

export interface FlatConversation {
  /** User/Assistant/Tool 逐轮拼成的正文 */
  prompt: string
  /** system / developer 消息拼成的系统提示 */
  system: string
  /** 本轮真正要上传的图片，顺序与 prompt 里的 [Image #N] 对应 */
  images: FlatImage[]
}

const OLD_IMAGE_NOTE = '[历史图片（早前轮次已发过，本轮未重新附上）]'
const UNSEEN_IMAGE_NOTE = "[an image, which this model can't see]"
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function isImagePart(p: unknown): boolean {
  if (typeof p !== 'object' || p === null) return false
  const part = p as Record<string, unknown>
  return part.type === 'image_url' || part.type === 'image' || part.type === 'input_image' || part.image_url !== undefined
}

function partText(p: unknown): string {
  if (typeof p === 'string') return p
  if (typeof p !== 'object' || p === null) return ''
  const part = p as Record<string, unknown>
  const type = part.type
  if (type === 'text' || type === 'input_text' || type === 'output_text' || type === undefined) {
    if (typeof part.text === 'string') return part.text
    if (typeof part.content === 'string') return part.content
  }
  return ''
}

function parseInlineImage(p: unknown): FlatImage | null {
  if (typeof p !== 'object' || p === null) return null
  const part = p as Record<string, unknown>
  const rawUrl = part.image_url
  const url =
    typeof rawUrl === 'string'
      ? rawUrl
      : typeof rawUrl === 'object' && rawUrl !== null
        ? String((rawUrl as Record<string, unknown>).url ?? '')
        : typeof part.url === 'string'
          ? part.url
          : ''
  const match = /^data:([^;,]+)(?:;[^;,]*)*;base64,/i.exec(url)
  if (match === null) return null
  const mime = (match[1] ?? '').toLowerCase().replace('image/jpg', 'image/jpeg')
  if (!IMAGE_MIMES.has(mime)) return null
  const dataBase64 = url.slice(match[0].length)
  return dataBase64.length > 0 ? { mime, dataBase64 } : null
}

function contentParts(content: unknown): unknown[] {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return [content]
  if (Array.isArray(content)) return content
  return [content]
}

/**
 * 把 OpenAI 风格的多轮消息摊平成任务通道要的一段 prompt（移植自参考实现 flatten）。
 *
 * 图片：最近一轮用户消息里的图、以及模型上次说话之后出现的图（工具结果也算）
 * 才会真正上传；更早的历史图只留占位文案。有当前图却拿不到内联数据（比如远程 URL）
 * 时返回 null（调用方报错让前端走纯文字降级）。
 */
export function flattenMessages(messages: unknown[], opts: { sees?: boolean } = {}): FlatConversation | null {
  if (!Array.isArray(messages)) return null
  const sees = opts.sees !== false
  const list = messages as Array<Record<string, unknown> | null | undefined>
  const roleOf = (i: number): string => String(list[i]?.role ?? 'user').toLowerCase()
  const back = (i: number, on: (role: string) => boolean): number => {
    let j = i
    while (j > 0 && on(roleOf(j - 1))) j -= 1
    return j
  }
  const end = back(list.length, (r) => r === 'assistant')
  const asked = back(end, (r) => r !== 'assistant')
  const userEnd = back(end, (r) => r !== 'user')
  const userFrom = back(userEnd, (r) => r === 'user')

  const images: FlatImage[] = []
  let lost = false
  let at = 0
  const picture = (p: unknown): string => {
    if (!sees) return UNSEEN_IMAGE_NOTE
    const usable = at >= asked || (at >= userFrom && at < userEnd) ? parseInlineImage(p) : null
    if (usable !== null) {
      images.push(usable)
      return `[Image #${images.length}]`
    }
    if (at >= asked) lost = true
    return OLD_IMAGE_NOTE
  }
  const said = (content: unknown): string =>
    contentParts(content)
      .map((p) => (isImagePart(p) ? picture(p) : partText(p)))
      .filter((s) => s.length > 0)
      .join('\n')
      .trim()

  // tool_call_id → 工具名（tool 结果里没写 name 时补上，模型才看得懂是哪个工具的结果）
  const names = new Map<string, string>()
  for (const m of list) {
    const calls = Array.isArray(m?.tool_calls) ? (m.tool_calls as Array<Record<string, unknown>>) : []
    for (const c of calls) {
      const fn = c?.function as Record<string, unknown> | undefined
      const id = typeof c?.id === 'string' ? c.id : ''
      const name = fn !== undefined && typeof fn.name === 'string' ? fn.name : ''
      if (id.length > 0 && name.length > 0) names.set(id, name)
    }
  }

  const blocks: string[] = []
  const system: string[] = []
  for (at = 0; at < list.length; at += 1) {
    const m = list[at]
    if (m === null || m === undefined || typeof m !== 'object') continue
    const role = String(m.role ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') {
      const text = said(m.content)
      if (text.length > 0) system.push(text)
      continue
    }
    if (role === 'user') {
      blocks.push(`User: ${said(m.content)}`)
    } else if (role === 'assistant') {
      const text = said(m.content)
      let out = text.length > 0 ? `Assistant: ${text}` : 'Assistant:'
      const calls = Array.isArray(m.tool_calls) ? (m.tool_calls as Array<Record<string, unknown>>) : []
      for (const c of calls) {
        const fn = (c?.function ?? {}) as Record<string, unknown>
        const name = String(fn.name ?? c?.name ?? '').trim()
        let args = fn.arguments
        if (args !== undefined && typeof args === 'object' && args !== null) args = JSON.stringify(args)
        out += `\n[Assistant called tool ${name} (call_id=${String(c?.id ?? '')}) with arguments: ${String(args ?? '')}]`
      }
      blocks.push(out)
    } else if (role === 'tool' || role === 'function') {
      const id = String(m.tool_call_id ?? '')
      const name = String(m.name ?? names.get(id) ?? '').trim()
      blocks.push(`Tool result (call_id=${id}${name.length > 0 ? `, name=${name}` : ''}):\n${said(m.content)}`)
    } else {
      blocks.push(`${role}: ${said(m.content)}`)
    }
  }
  if (blocks.length === 0 || lost) return null
  return { prompt: blocks.join('\n\n'), system: system.join('\n\n'), images }
}

// ── 工具定义 ──

/** OpenAI tools 数组 → {name, description, parameters} 去重列表（tool_choice 生效） */
export function offeredTools(body: Record<string, unknown>): Array<{ name: string; description: string; parameters: unknown }> {
  const tools = body.tools
  const choice = body.tool_choice
  if (choice === 'none' || !Array.isArray(tools)) return []
  let only = ''
  if (typeof choice === 'object' && choice !== null) {
    const c = choice as Record<string, unknown>
    const fn = c.function as Record<string, unknown> | undefined
    only = String(fn?.name ?? c.name ?? '')
  } else if (typeof choice === 'string' && !['auto', 'required', 'any', ''].includes(choice)) {
    only = choice
  }
  const seen = new Set<string>()
  const out: Array<{ name: string; description: string; parameters: unknown }> = []
  for (const raw of tools) {
    if (typeof raw !== 'object' || raw === null) continue
    const wrapper = raw as Record<string, unknown>
    const fn = (typeof wrapper.function === 'object' && wrapper.function !== null ? wrapper.function : wrapper) as Record<string, unknown>
    const name = String(fn.name ?? '').trim()
    if (name.length === 0 || seen.has(name) || (only.length > 0 && name !== only)) continue
    seen.add(name)
    out.push({ name, description: String(fn.description ?? ''), parameters: fn.parameters ?? { type: 'object', properties: {} } })
  }
  return out
}

/** Trae 自己的 agent loop 工具名：和客户端工具重名时客户端那个要加 client_ 前缀 */
const DISPATCH_TOOLS = new Set(['ToolSearch', 'DeferExecuteTool', 'Agent', 'SendMessage', 'new_context', 'run_mcp'])
const SLOT_PREFIX = '__trae_client_tool_slot_'
const SLOT_CALL = /^(?:client_)?__trae_client_tool_slot_\d+$/
/** 上游要求 available_tool_list ≥10 项，16 槽位实测稳定 */
const TASK_TOOL_SLOTS = 16

interface TaskTools {
  list: Array<{ server_name: string; defer_loading_server_name: string; tools: Array<Record<string, unknown>> }>
  names: Record<string, string[]>
  available: string[]
}

function toolLabel(name: string, declared: Set<string>): string {
  let label = name
  if (DISPATCH_TOOLS.has(name)) {
    while (declared.has(label)) label = `client_${label}`
  }
  return label
}

/** 客户端工具 + 占位槽 → 任务通道的 mcp_tool_list / mcp_tool_name / available_tool_list */
export function buildTaskTools(offered: Array<{ name: string; description: string; parameters: unknown }>): TaskTools {
  const declared = new Set(offered.map((fn) => fn.name))
  const tools: Array<Record<string, unknown>> = offered.map((fn) => {
    let schema = fn.parameters ?? { type: 'object', properties: {} }
    if (typeof schema !== 'string') schema = JSON.stringify(schema)
    return {
      name: fn.name,
      full_label: toolLabel(fn.name, declared),
      description: fn.description,
      input_schema: schema,
    }
  })
  const server = { server_name: 'client', defer_loading_server_name: 'client', tools }
  const list = [server]
  let names: string[] = tools.map((t) => String(t.name))
  for (let slot = 0; names.length < TASK_TOOL_SLOTS; slot += 1) {
    const name = `${SLOT_PREFIX}${slot}`
    if (names.includes(name)) continue
    tools.push({
      name,
      full_label: `client_${name}`,
      description: '预留槽位，仅供协议对齐，不提供任何功能，禁止调用。',
      input_schema: JSON.stringify({ type: 'object', properties: {} }),
    })
    names = [...names, name]
  }
  const allNames = tools.map((t) => String(t.name))
  return {
    list,
    names: offered.length > 0 ? { client: allNames } : {},
    available: allNames.map((n) => `client_${n}`),
  }
}

// ── 任务请求体 ──

/** 深度思考强度：UI/OpenAI 的叫法 → v3 任务的 reasoning_effort_level */
export function taskEffortLevel(body: Record<string, unknown>): string {
  const thinking = body.thinking as Record<string, unknown> | undefined
  if (thinking !== undefined && thinking !== null && thinking.type === 'disabled') return 'light'
  const raw = typeof body.reasoning_effort === 'string' ? body.reasoning_effort.toLowerCase() : ''
  if (raw === 'max') return 'extra_high'
  if (raw === 'light') return 'light'
  if (raw === 'low') return 'light'
  return 'high'
}

function beijingStamp(now: Date): { date: string; stamp: string } {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'long',
    })
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]))
    const date = `${parts.year}-${parts.month}-${parts.day}`
    return { date, stamp: `${parts.year}${parts.month}${parts.day} 00:00:00, ${parts.weekday}` }
  } catch {
    const iso = now.toISOString().slice(0, 10)
    return { date: iso, stamp: `${iso.replace(/-/g, '')} 00:00:00, Monday` }
  }
}

function buildVariables(
  credential: TraeCredential,
  model: string,
  prompt: string,
  system: string,
  now: Date,
  rawInput: string,
): Record<string, unknown> {
  const { date, stamp } = beijingStamp(now)
  return {
    agent_name: 'Agent', agent_type: 'solo_agent', is_solo_mode: true, is_in_chat_mode: false, is_in_plan_v2: true,
    finish_tool_name: 'finish', response_can_be_text: true, native_function_call: true, is_auto_mode: false,
    powered_by: model, date, current_time: stamp, user_timezone: 'Asia/Shanghai',
    workspace_folder: '', workspace_folders: '', workspace_rule: '', global_rule: '', left_turns: null,
    enable_multi_agent_reader: false, sub_agents: null, parent_agent_instruction: null, user_auto_run_prompt: null,
    custom_agent_prompt: system.length > 0 ? system : null, system_type: 'Windows', locale: 'zh-cn', language_settings: 'zh-cn',
    environment_context: '', os_version: 'Windows 11 Pro', available_commands: null, actived_environments: '',
    supported_environments: '', init_env_enabled: 'true', has_terminal_info: true, max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>',
    terminal_shell_type: 'powershell7+', memory_info: null, project_chat_memory_folder: '', chat_memory_folder: '',
    project_id_for_chat_memory: '', enable_chat_memory_with_history: false, enable_todo_list: true, empty_todo_list: true,
    current_filename: '', brand: 'Trae', hash_workspace: false, hash_code: 0, hash_file: 0, hash_folder: 0,
    is_command: false, identifier: '', is_inline_chat: false, badge_clickable: true, workspace_path: '', file_path: null,
    is_workspace_folder_changed: false, is_worktree: false, home_dir: '', unique_user_id: String(credential.device_id || credential.uid || ''),
    workspace_id: '', user_data_dir: '', skills_dir: null, vm_session_base_dir: null, work_dir: null, upload_dir: null,
    design_libraries_dir: null, enable_terminal_tool: null, enable_plan_mode: null, language: '', raw_input: rawInput,
    input: prompt, doc_type: '', sandbox_mode_enabled: 'true', sandbox_filesystem_config: '', sandbox_network_config: null,
    ralph_loop_context: null, is_scheduled_task: null,
  }
}

/** user_input 的 JSON 字节上限（超过会被 403 4011 拒）；超出时 user_input 只留末尾，全文改走 variables.input */
const TASK_INPUT_MAX_BYTES = 256 * 1024

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

export interface AgentTaskBuildInput {
  credential: TraeCredential
  /** 服务端 config_name（已映射过的大小写正确 id） */
  model: string
  /** OpenAI 风格 body：messages / tools / tool_choice / reasoning_effort / thinking */
  body: Record<string, unknown>
  flat: FlatConversation
  /** 与 flat.images 一一对应的已上传资源 id */
  imageIds: string[]
}

/** 构造 create_agent_task 的明文请求体（还要再 sealAgentTaskBody 才算完） */
export function buildAgentTaskBody(input: AgentTaskBuildInput): Record<string, unknown> {
  const { credential, model, body, flat, imageIds } = input
  const tools = buildTaskTools(offeredTools(body))
  const prompt = flat.system.length > 0
    ? `${flat.system}\n\n${flat.prompt}`
    : flat.prompt
  const queryOf = (text: string): string =>
    JSON.stringify([
      { type: 'text', data: { content: text } },
      ...imageIds.map((image_id) => ({ type: 'image', data: { image_id } })),
    ])
  const now = new Date()
  const task: Record<string, unknown> = {
    agent_id: null, tunnel_id: null, is_custom_model: false, provider: '',
    conversation_id: randomUuid(),
    session_id: randomHex(12),
    user_id: String(credential.uid ?? ''),
    device_id: String(credential.device_id ?? ''),
    ide_version: TASK_CLIENT_VERSION, plugin_channel: 'stable_cn',
    agent_type: 'solo_agent', function: 'solo_agent', config_name: model, model_name: model, config_source: 1,
    agent_version: 'v3', mode_type: 2, is_solo_mode: true, session_type: 'side_chat', permission_profile_id: 'auto_approval',
    extra: { auth_token: credential.access_token, user_scope: 'marscode' },
    query: queryOf(prompt),
    user_input: {
      id: randomHex(12),
      messages: [
        { type: 'text', text_content: prompt },
        ...imageIds.map((image_id) => ({ type: 'image', image_id })),
      ],
      query: queryOf(prompt),
    },
    history_id_list: [], missing_history: null, available_tool_list: tools.available,
    mcp_tool_list: tools.list, mcp_tool_name: tools.names,
    render_context: {
      variables: JSON.stringify(buildVariables(credential, model, prompt, flat.system, now, prompt)),
      references: {},
    },
    request_seq: 1, queue_id: null, custom_agent_list: [], custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true, enable_todo_list: true, enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true, enable_init_command_user_config: false,
      enable_chat_memory_user_config: false, enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true, visible_session_ids: null, hooks_configured: false,
    },
    skill_list: [], skill_list_changed: false, access_type: 0, is_remote_req: false, mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true, history_message_limit: 600,
    raw_rules: [],
    reasoning_effort_level: taskEffortLevel(body),
  }
  if (utf8Bytes(JSON.stringify(task.user_input)) > TASK_INPUT_MAX_BYTES) {
    // 截断时别把代理对劈成两半
    const short = prompt.slice(-1000).replace(/^[\udc00-\udfff]/, '')
    ;(task.user_input as { messages: Array<Record<string, unknown>>; query: string }).messages[0] = { type: 'text', text_content: short }
    ;(task.user_input as { query: string }).query = queryOf(short)
    task.query = queryOf(short)
    task.render_context = {
      variables: JSON.stringify(buildVariables(credential, model, prompt, flat.system, now, short)),
      references: {},
    }
  }
  return task
}

// ── 图片上传（三步：要上传地址 → PUT 字节 → 确认） ──

function renamedResourceId(value: unknown): string {
  if (typeof value !== 'object' || value === null) return ''
  const obj = value as Record<string, unknown>
  if (typeof obj.override_resource_id === 'string' && obj.override_resource_id.length > 0) return obj.override_resource_id
  for (const sub of Object.values(obj)) {
    const id = renamedResourceId(sub)
    if (id.length > 0) return id
  }
  return ''
}

function unwrapRecord(raw: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['Result', 'result', 'data']) {
    const nested = raw[key]
    if (typeof nested === 'object' && nested !== null) return { ...raw, ...(nested as Record<string, unknown>) }
  }
  return raw
}

let crcTable: Uint32Array | undefined

/** CRC-32（IEEE，与 node:zlib 的 crc32 一致），返回 8 位 hex —— 对象存储 PUT 校验用 */
function crc32Hex(bytes: Uint8Array): string {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  const table = crcTable
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) crc = (table[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8)
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

/**
 * 上传一张图片，返回任务里引用它的资源 id。
 *
 * 安卓走原生插件（PUT 到对象存储会被 WebView CORS 拦）；Node 测试或其它环境用 fetch。
 */
export async function uploadTaskImage(image: FlatImage, credential: TraeCredential): Promise<string> {
  const headers = buildTaskHeaders(credential, null)
  if (hasNativeTraeStream()) {
    const viaNative = await nativeUploadTraeImage({
      baseUrl: TRAE_TASK_HOST,
      headers,
      mime: image.mime,
      dataBase64: image.dataBase64,
    })
    if (viaNative !== null) return viaNative
  }
  return uploadTaskImageWithFetch(image, headers)
}

async function uploadTaskImageWithFetch(image: FlatImage, headers: Record<string, string>): Promise<string> {
  const ext = image.mime === 'image/jpeg' ? 'jpg' : image.mime.split('/')[1] ?? 'png'
  const bytes = base64ToBytes(image.dataBase64)
  const ask = async (path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = await fetch(`${TRAE_TASK_HOST}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`${path} 返回 ${res.status}：${text.slice(0, 120)}`)
    return unwrapRecord(JSON.parse(text) as Record<string, unknown>)
  }
  const to = await ask(UPLOAD_URL_PATH, { targets: [`${randomUuid()}.${ext}`], biz_type: 'image' })
  const storeInfos = to.store_infos as Array<Record<string, unknown>> | undefined
  const store = storeInfos?.[0]
  const rawHosts = to.upload_hosts
  const host = Array.isArray(rawHosts) ? String(rawHosts[0] ?? '') : String(rawHosts ?? '')
  const storeUri = typeof store?.store_uri === 'string' ? store.store_uri : ''
  if (storeUri.length === 0 || host.length === 0) throw new Error('上传地址接口没返回可用的存储位置')
  const putUrl = `${/^https?:/.test(host) ? host : `https://${host}`}/${storeUri}`
  const put = await fetch(putUrl, {
    method: 'PUT',
    headers: {
      Authorization: String(store?.auth ?? ''),
      'Content-CRC32': crc32Hex(bytes),
      'Content-Type': image.mime,
    },
    body: toArrayBuffer(bytes),
  })
  if (!put.ok) throw new Error(`图片上传返回 ${put.status}`)
  void put.body?.cancel().catch(() => undefined)
  let done: Record<string, unknown> | null = null
  try {
    done = await ask(UPLOAD_DONE_PATH, {
      oids: [storeUri],
      success_oids: [storeUri],
      session_key: to.session_key,
      biz_type: 'image',
    })
  } catch {
    /* 确认失败不影响上传本身：资源 id 先用 store_uri */
  }
  return renamedResourceId(done) || renamedResourceId(to) || storeUri
}

// ── 响应事件流解析 ──

/** 工具调用（OpenAI delta 形状，交给前端 accumulateToolCallDeltas 累积） */
export interface TraeToolCallDelta {
  index: number
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface AgentTaskStreamHandlers {
  onReasoning: (chunk: string) => void
  onContent: (chunk: string) => void
  onToolCall?: (deltas: TraeToolCallDelta[]) => void
  onUsage?: (usage: TraeUsage) => void
}

export interface AgentTaskStreamResult {
  finishReason: string
  /** 本轮是否吐过正文或工具调用（上层判断「空回复」用） */
  sawOutput: boolean
}

interface SseEvent {
  event: string
  data: unknown
}

/** 读一条 `event:` + `data:` 组合成 `{event, data}`；data 解析失败时给 null */
function makeSseEvent(eventName: string, dataLine: string): SseEvent {
  let data: unknown = null
  if (dataLine.length > 0) {
    try {
      data = JSON.parse(dataLine)
    } catch {
      data = dataLine
    }
  }
  return { event: eventName.trim(), data }
}

function messageRecord(data: unknown): Record<string, unknown> | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  return data as Record<string, unknown>
}

/** history 事件里第一步的 {role, 调用的工具名}（用于识别 Trae 自己的工具探测步骤） */
function historyStep(d: Record<string, unknown>): { role: string | null; names: string[] } | null {
  try {
    let h = d.history_data
    if (typeof h === 'string') h = JSON.parse(h)
    if (typeof h !== 'object' || h === null) return null
    let m = (h as Record<string, unknown>).messages
    if (typeof m === 'string') m = JSON.parse(m)
    if (typeof m !== 'object' || m === null) return null
    const rawMessages = (m as Record<string, unknown>).raw_messages
    if (!Array.isArray(rawMessages)) return null
    const msg = rawMessages[0] as Record<string, unknown> | undefined
    const calls = msg?.tool_calls ?? []
    if (!Array.isArray(calls) || !calls.every((c) => typeof c === 'object' && c !== null)) return null
    const names = calls.map((c) => {
      const fc = (c as Record<string, unknown>).function_call
      return typeof fc === 'object' && fc !== null ? String((fc as Record<string, unknown>).name ?? '') : ''
    })
    return { role: msg?.role != null ? String(msg.role) : null, names }
  } catch {
    return null
  }
}

/** 工具参数分片合并（Trae 可能把同一 key 的字符串分片发） */
export function mergeToolArgs(pieces: unknown[]): Record<string, unknown> {
  const keys = new Map<string, { s: string; raw: unknown; str: boolean }>()
  for (const piece of pieces) {
    let obj: unknown = piece
    if (typeof obj === 'string') {
      try {
        obj = JSON.parse(obj)
      } catch {
        continue
      }
    }
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) continue
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const slot = keys.get(k) ?? { s: '', raw: undefined, str: false }
      keys.set(k, slot)
      if (typeof v === 'string') {
        if (v.length === 0) continue
        slot.str = true
        slot.s = slot.s.length > 0 && v.startsWith(slot.s) ? v : slot.s + v
      } else {
        slot.raw = v
      }
    }
  }
  const out: Record<string, unknown> = {}
  for (const [k, slot] of keys) {
    if (slot.str) out[k] = slot.s
    else if (slot.raw !== undefined) out[k] = slot.raw
  }
  return out
}

/**
 * 把模型的名义工具名还原成客户端声明的工具名：
 * - 客户端声明里的名字原样保留；
 * - 模型叫了 `client_` + 已声明名 → 去掉前缀；
 * - Trae 保留名被客户端占用时的 `client_Agent` 之类标签 → 还原成保留名（实际由上层丢弃）。
 */
function resolveToolName(name: string, declared: Set<string>): string {
  if (declared.has(name)) return name
  if (name.startsWith('client_') && declared.has(name.slice(7))) return name.slice(7)
  return name
}

/** 解包：客户端工具被模型通过 `run_mcp`（server=client）调用时取出真正工具名与参数 */
function unwrapToolCall(name: string, args: Record<string, unknown>, declared: Set<string>): { name: string; args: Record<string, unknown> } {
  if (name !== 'run_mcp') return { name: resolveToolName(name, declared), args }
  const server = args.server_name
  if (server !== undefined && server !== null && !['', 'client'].includes(String(server))) return { name: '', args: {} }
  const inner = String(args.tool_name ?? args.name ?? '').trim()
  if (inner.length === 0) return { name: '', args: {} }
  let innerArgs: unknown = args.args ?? args.arguments
  if (typeof innerArgs === 'string') {
    try {
      innerArgs = JSON.parse(innerArgs)
    } catch {
      innerArgs = { arguments: innerArgs }
    }
  }
  const ok = typeof innerArgs === 'object' && innerArgs !== null && !Array.isArray(innerArgs)
  return { name: resolveToolName(inner, declared), args: ok ? (innerArgs as Record<string, unknown>) : {} }
}

const FINISH_MAP: Record<string, string> = {
  end_turn: 'stop',
  tool_use: 'tool_calls',
  max_tokens: 'length',
  stop: 'stop',
  tool_calls: 'tool_calls',
  length: 'length',
  content_filter: 'content_filter',
}

function readNumberField(src: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = src[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

function mapUsage(d: Record<string, unknown>): TraeUsage {
  return {
    input: readNumberField(d, ['prompt_tokens', 'input_tokens']),
    output: readNumberField(d, ['completion_tokens', 'output_tokens']),
    total: readNumberField(d, ['total_tokens']),
    cacheHit: readNumberField(d, ['cache_read_input_tokens', 'cache_hit_tokens', 'cached_tokens']),
    reasoning: readNumberField(d, ['reasoning_tokens']),
  }
}

/** 事件里可读的「说了什么」：`thought` 的正文在 thought 字段，output/message 的是 response/content */
function eventText(event: string, d: Record<string, unknown>): string {
  if (event === 'thought') return typeof d.thought === 'string' ? d.thought : ''
  if (event === 'output' || event === 'message') {
    if (typeof d.response === 'string') return d.response
    if (typeof d.content === 'string') return d.content
  }
  return ''
}

function eventReasoning(d: Record<string, unknown>): string {
  return typeof d.reasoning_content === 'string' ? d.reasoning_content : ''
}

/**
 * 消费 create_agent_task 的 SSE 响应流，按旧 TraeStreamCallbacks 的语义推给上层。
 *
 * 过滤规则（移植自参考实现的 visible）：
 * - 子 agent 的事件（带 parent_agent_run_id）全部丢弃；
 * - 有工具时，Trae 自己的 ToolSearch 探测步骤的思考丢弃；DeferExecuteTool 步骤只保留
 *   thought 文本（当进度），不保留 reasoning；
 * - 用户/工具结果后的短前导思考先攒着，等下一个 history 步骤 judge 归属；长于阈值
 *   （thought ≥160 字或 reasoning ≥4096 字或等 2 秒）就立刻放行，保证流式体验。
 */
export async function consumeAgentTaskStream(
  response: Response,
  hasTools: boolean,
  handlers: AgentTaskStreamHandlers,
  callId: () => string,
  declaredNames: string[] = [],
): Promise<AgentTaskStreamResult> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('无法读取 TRAE 任务响应流')

  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  let dataLine = ''

  // visible 的暂存状态
  let pending: SseEvent[] = []
  let hold = false
  let chars = 0
  let shown = 0
  let started = 0

  // 本轮收集
  const collected = new Map<string, { id: string; name: string; pieces: unknown[] }>()
  let finishReason = ''
  let done = false
  let completed: boolean | null = null
  let sawText = false
  let sawOutput = false
  const declared = new Set<string>(declaredNames)
  let sawError: Error | null = null

  const emitContent = (text: string): void => {
    if (text.length === 0) return
    sawText = true
    sawOutput = true
    handlers.onContent(text)
  }

  const processEvent = (ev: SseEvent): void => {
    const event = ev.event
    const d = messageRecord(ev.data)
    if (event === 'error' || (event.length === 0 && d !== null && (d.code !== undefined || d.error !== undefined) && !d.thought && !d.content)) {
      const errObj = d !== null && typeof d.error === 'object' && d.error !== null ? (d.error as Record<string, unknown>) : {}
      const code = d?.code ?? errObj.code ?? ''
      // 有些错误（如 1005 套餐限制）message 是空的，有效信息在 extra（如 {"plan":5}）里
      const rawExtra = d?.extra
      const extraText = typeof rawExtra === 'string' ? rawExtra : rawExtra !== undefined && rawExtra !== null ? JSON.stringify(rawExtra) : ''
      const message = String(
        (d !== null ? d.message ?? d.msg ?? errObj.message : typeof ev.data === 'string' ? ev.data : '') ?? '',
      ) || extraText || 'TRAE 任务返回了错误'
      sawError = new Error(`TRAE 任务流错误（${String(code)}）：${message}`)
      return
    }
    if (d === null) return
    if (event === 'thought' || event === 'output' || event === 'message') {
      const reasoning = eventReasoning(d)
      if (reasoning.length > 0) handlers.onReasoning(reasoning)
      const text = eventText(event, d)
      if (text.length > 0) emitContent(text)
      return
    }
    if (event === 'tool_call') {
      // Trae 云端自己跑的工具调用（搜索、todo、子 agent）不是客户端要执行的
      if (d.require_local_execution === false) return
      const id = String(d.toolcall_id ?? d.tool_call_id ?? d.toolCallId ?? '').trim()
      const name = String(d.tool_name ?? d.name ?? '').trim()
      if (id.length === 0 && name.length === 0) return
      const key = id.length > 0 ? id : `name:${name}`
      const slot = collected.get(key) ?? { id: id.length > 0 ? id : callId(), name, pieces: [] }
      collected.set(key, slot)
      if (name.length > 0) slot.name = name
      const args = d.arguments ?? d.args
      if (args !== undefined && args !== null && args !== '') slot.pieces.push(args)
      return
    }
    if (event === 'token_usage') {
      const inner = typeof d.usage === 'object' && d.usage !== null ? (d.usage as Record<string, unknown>) : d
      handlers.onUsage?.(mapUsage(inner))
      return
    }
    if (event === 'turn_completion' || event === 'done' || event === 'chat_done') {
      done = true
      if ('task_completion' in d) completed = Boolean(d.task_completion)
      const raw = String(d.finish_reason ?? d.stop_reason ?? '').trim().toLowerCase()
      const mapped = FINISH_MAP[raw]
      if (mapped !== undefined) finishReason = mapped
      return
    }
    // task_created / model_config / agent_status / history / metadata 等是任务账本，忽略
  }

  /** 把暂存的 thought 事件依次处理（visible 的 flush） */
  const flushPending = (): void => {
    const queued = pending
    pending = []
    for (const ev of queued) processEvent(ev)
  }

  /** 按 visible 规则处理一条事件 */
  const handleVisible = (ev: SseEvent): void => {
    const event = ev.event
    const d = messageRecord(ev.data)
    if (hasTools && d !== null && d.parent_agent_run_id != null && ['history', 'thought', 'tool_call', 'message', 'output'].includes(event)) {
      return
    }
    if (hasTools && event === 'history') {
      const step = historyStep(d ?? {}) ?? { role: null, names: [] }
      if (step.role === 'assistant' && step.names.length > 0 && step.names.every((n) => n === 'ToolSearch')) {
        pending = []
      } else if (step.role === 'assistant' && step.names.includes('DeferExecuteTool')) {
        // 保留 thought 文本当进度，丢掉它的 reasoning
        pending = pending
          .filter((p) => messageRecord(p.data)?.thought !== undefined)
          .map((p) => ({ event: 'thought', data: { thought: messageRecord(p.data)?.thought } }))
      }
      flushPending()
      hold = step.role === 'user' || step.role === 'tool'
      chars = 0
      shown = 0
      return
    }
    if (hold && event === 'thought' && d !== null) {
      if (pending.length === 0) started = Date.now()
      pending.push(ev)
      shown += String(d.thought ?? '').length
      chars += String(d.reasoning_content ?? '').length
      if (shown < 160 && chars < 4096 && pending.length < 1024 && Date.now() - started < 2000) return
      hold = false
      flushPending()
      return
    }
    if (event === 'output' || event === 'message' || event === 'turn_completion' || event === 'done' || event === 'chat_done') {
      hold = false
      flushPending()
    }
    processEvent(ev)
  }

  const flushLine = (): void => {
    if (eventName.length === 0 && dataLine.length === 0) return
    const ev = makeSseEvent(eventName, dataLine)
    eventName = ''
    dataLine = ''
    if (ev.event.length === 0) return
    if (sawError !== null) return
    handleVisible(ev)
  }

  try {
    while (true) {
      const { done: streamDone, value } = await reader.read()
      if (streamDone) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '')
        if (line.length === 0) {
          flushLine()
          if (sawError !== null) throw sawError
          continue
        }
        if (line.startsWith('event:')) {
          const next = line.slice(6).trim()
          if (next.length > 0) {
            if (eventName.length > 0) {
              flushLine()
              if (sawError !== null) throw sawError
            }
            eventName = next
          }
          continue
        }
        if (line.startsWith('data:')) {
          dataLine += line.slice(5).trim()
          continue
        }
        // id: / retry: 等忽略
      }
    }
    flushLine()
    if (sawError !== null) throw sawError
  } finally {
    void reader.cancel().catch(() => undefined)
  }

  if (!done) {
    throw new Error('TRAE 任务流提前结束（没收到 turn_completion）')
  }

  // 工具调用收尾：合并参数分片 → 解 run_mcp → 丢掉占位槽与 Trae 自己的 loop 工具
  const outCalls: Array<{ id: string; name: string; arguments: string }> = []
  for (const slot of collected.values()) {
    const merged = mergeToolArgs(slot.pieces)
    const unwrapped = unwrapToolCall(slot.name, merged, declared)
    if (unwrapped.name.length === 0) continue
    if (SLOT_CALL.test(unwrapped.name)) continue
    outCalls.push({ id: slot.id || callId(), name: unwrapped.name, arguments: JSON.stringify(unwrapped.args) })
  }
  if (outCalls.length > 0) {
    sawOutput = true
    handlers.onToolCall?.(
      outCalls.map((call, index) => ({
        index,
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: call.arguments },
      })),
    )
  }

  if (outCalls.length === 0 && !sawText) {
    if (completed === false) throw new Error('TRAE 任务没做完就结束了（task_completion=false）')
    if (finishReason === 'length') return { finishReason: 'length', sawOutput }
    throw new Error('TRAE 任务没有返回任何内容（可能是额度用尽或任务被中断）')
  }
  const finalFinish = outCalls.length > 0 && finishReason !== 'length' ? 'tool_calls' : finishReason || 'stop'
  return { finishReason: finalFinish, sawOutput }
}
