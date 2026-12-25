/**
 * 本地端点 · 对外工具目录（v7.5.0）
 *
 * ## 作用
 *
 * 把内置 chat 用的 `BRIDGE_TOOLS` 裁剪成「可以给外部应用用」的一份目录：
 *  - **扣掉所有删除类工具**（`delete_*`）：外部调用没有确认卡片兜底，删除类一律不暴露；
 *    `update_soul` 的 `retire`（软删除）也一并从 schema 里摘掉。
 *  - 顺手把描述里「会弹确认卡片」的文案改写成「外部调用会直接生效」，避免误导模型。
 *
 * ## 为什么单独一个文件
 *
 * 这个模块**只依赖类型**（不 import chatBridge 的运行时、不 import Capacitor / React），
 * 因此 `localApiServer / localApiAgent / localApiMcp` 这些纯逻辑层都能直接用它。
 */
import type { BridgeTool, ToolProperty, ToolResult } from '@/services/chatBridge'

/** 对外调用明确禁止的工具（删除类） */
export const EXTERNAL_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'delete_card',
  'delete_todo',
  'delete_todo_tag',
  'delete_memo',
  'delete_ai_memory',
  'delete_file',
  'delete_work',
])

const DELETE_TOOL_PREFIX = 'delete_'

/** 同时匹配 `ToolResult`（类型引用，保持这个文件与 chatBridge 的结构一致） */
export type ExternalToolResult = ToolResult

/** 更新 Soul 时外部不能用的「废除」字段名 */
export const SOUL_RETIRE_FIELD = 'retire'

const UPDATE_SOUL_DESC_OLD =
  '可以用 add 新增、update 修改、retire 废除（事实不再成立时；软删除保留历史）——一次调用可组合多项，等于一组变更、一张确认卡。'
const UPDATE_SOUL_DESC_NEW = '可以用 add 新增、update 修改——一次调用可组合多项。'
const UPDATE_SOUL_CONFIRM_OLD =
  '这是重要操作：系统会先向用户弹出确认卡片（展示 reason、逐项变更与更新后画像），用户确认后才写入，取消则不生效。'
const UPDATE_SOUL_CONFIRM_NEW = '注意：外部调用会直接写入，不会弹出确认卡片。'
const SAVE_PROMPT_CONFIRM_OLD = '这是重要操作：系统会先弹确认卡片展示名称/场景/字数与覆盖情况，用户确认后才写入。'
const SAVE_PROMPT_CONFIRM_NEW = '注意：外部调用会直接写入（若 title 命中已有条目会直接覆盖）。'
const LIST_SOUL_OLD = '修改或废除事实前先用它获取 factId 与原文。'
const LIST_SOUL_NEW = '修改事实前先用它获取 factId 与原文。'

/**
 * 判断某个工具 / 参数是否被外部调用禁止。
 *
 * 这是运行期的第二道闸：即使模型凭空编出 `delete_card`（不在 tools 清单里）
 * 或给 `update_soul` 塞了 `retire`，执行前也会被这里拦下来。
 */
export function externalToolBlockReason(name: string, args?: Record<string, unknown>): string | undefined {
  if (EXTERNAL_BLOCKED_TOOLS.has(name) || name.startsWith(DELETE_TOOL_PREFIX)) {
    return `「${name}」属于删除类操作，未对外开放，未执行`
  }
  if (name === 'update_soul') {
    const retire = args?.[SOUL_RETIRE_FIELD]
    if (Array.isArray(retire) && retire.length > 0) {
      return '外部调用不允许废除（软删除）Soul 事实，未执行'
    }
  }
  return undefined
}

/** 把单个工具改写成「外部版」（只动描述与个别危险字段，保留其余 schema） */
function sanitizeToolForExternal(tool: BridgeTool): BridgeTool {
  if (tool.name === 'update_soul') {
    const properties: Record<string, ToolProperty> = { ...tool.parameters.properties }
    delete properties[SOUL_RETIRE_FIELD]
    return {
      ...tool,
      description: tool.description
        .replace(UPDATE_SOUL_DESC_OLD, UPDATE_SOUL_DESC_NEW)
        .replace(UPDATE_SOUL_CONFIRM_OLD, UPDATE_SOUL_CONFIRM_NEW),
      parameters: { ...tool.parameters, properties },
    }
  }
  if (tool.name === 'save_prompt') {
    return {
      ...tool,
      description: tool.description.replace(SAVE_PROMPT_CONFIRM_OLD, SAVE_PROMPT_CONFIRM_NEW),
    }
  }
  if (tool.name === 'list_soul_facts') {
    return {
      ...tool,
      description: tool.description.replace(LIST_SOUL_OLD, LIST_SOUL_NEW),
    }
  }
  return tool
}

/**
 * 从全量内置工具里裁出一份对外目录。
 *
 * 入参一般是 `BRIDGE_TOOLS`（由宿主注入，保持本模块零运行时依赖）。
 */
export function buildExternalCatalog(tools: BridgeTool[]): BridgeTool[] {
  return tools
    .filter((tool) => !EXTERNAL_BLOCKED_TOOLS.has(tool.name) && !tool.name.startsWith(DELETE_TOOL_PREFIX))
    .map(sanitizeToolForExternal)
}

/** OpenAI `tools` 字段里的一项（/v1/agent 注入给 SOLO 用） */
export interface OpenAiFunctionTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: BridgeTool['parameters']
  }
}

/**
 * 转成 OpenAI `tools` 数组。
 *
 * 每次都返回**新对象**：`transformToSOLO` 会原地把 `function.parameters`
 * 改成 JSON 字符串，复用同一批对象会导致第二次调用被二次序列化。
 */
export function buildExternalOpenAiTools(catalog: BridgeTool[]): OpenAiFunctionTool[] {
  return catalog.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }))
}

/** MCP `tools/list` 里的一项 */
export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** 转成 MCP 标准 `tools/list` 的工具定义 */
export function toMcpTools(catalog: BridgeTool[]): McpToolDefinition[] {
  return catalog.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as unknown as Record<string, unknown>,
  }))
}

/** 解析 `data:image/...;base64,...`（view_image 的 media 用） */
export function parseImageDataUrl(dataUrl: string): { mimeType: string; data: string } | undefined {
  const matched = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl)
  if (matched === null) return undefined
  const mimeType = matched[1] ?? 'image/png'
  const data = matched[2] ?? ''
  if (data.length === 0) return undefined
  return { mimeType, data }
}

/** 根据 MIME 猜 dataUrl 的类型（MCP image block 需要） */
export function imageBlockFromDataUrl(dataUrl: string): { type: 'image'; data: string; mimeType: string } | undefined {
  const parsed = parseImageDataUrl(dataUrl)
  if (parsed === undefined) return undefined
  return { type: 'image', data: parsed.data, mimeType: parsed.mimeType }
}

export interface ToolPromptOptions {
  /** 端点 Base URL（如 `http://127.0.0.1:4127/v1`）；不传用默认端口拼一个 */
  baseUrl?: string
}

/**
 * 生成人 / 模型都可读的工具说明书（`GET /v1/tools/prompt`）。
 *
 * 这份文档给「让别的 AI 读端点再按说明调用」那种接法用：内容全部由当前对外
 * 目录动态生成，不会和实际工具清单漂移。
 */
export function buildToolPromptMarkdown(catalog: BridgeTool[], options: ToolPromptOptions = {}): string {
  const base = (options.baseUrl ?? 'http://127.0.0.1:4127/v1').replace(/\/+$/, '')
  const origin = base.endsWith('/v1') ? base.slice(0, -3) : base
  const lines: string[] = []
  lines.push('# 记忆库本地端点 · 外部工具说明书')
  lines.push('')
  lines.push('这是「记忆库」App 本地端点在运行时生成的工具说明书。外部 AI / 应用读完本页后，可以按下面的方式调用记忆库的数据与能力。')
  lines.push('')
  lines.push('## 基本信息')
  lines.push('')
  lines.push(`- Base URL：\`${base}\``)
  lines.push(`- 鉴权：所有请求都必须带请求头 \`Authorization: Bearer <本地端点密钥>\`（密钥在记忆库 App 的「设置 → AI → 本地 AI 端点」里查看）。`)
  lines.push('- 协议：标准 HTTP/1.1，仅监听 `127.0.0.1`，同机其他应用可访问。')
  lines.push(`- 健康检查（免鉴权）：\`GET ${base}\`。`)
  lines.push('')
  lines.push('## 两种用法')
  lines.push('')
  lines.push('### 用法一：让端点自己处理（最省事）')
  lines.push('')
  lines.push(`\`POST ${base}/agent\``)
  lines.push('')
  lines.push('请求体是 OpenAI 风格的 chat 请求，**不需要传 tools**（端点会自动注入本页的工具并自己执行、自己回填结果）：')
  lines.push('')
  lines.push('```json')
  lines.push(JSON.stringify({ messages: [{ role: 'user', content: '帮我搜一下关于学习方法的卡片，然后建一条今晚 9 点的待办提醒我整理' }], stream: false }, null, 2))
  lines.push('```')
  lines.push('')
  lines.push('响应是标准 OpenAI `chat.completion`（`choices[0].message.content` 就是最终答复）；`stream: true` 时返回标准 OpenAI SSE。')
  lines.push('')
  lines.push('### 用法二：标准 MCP（端点当 MCP 服务器）')
  lines.push('')
  lines.push(`- MCP 端点：\`POST ${origin}/mcp\`（也接受 \`POST ${base}/mcp\`），传输为无状态 Streamable HTTP（单次 POST + 直接 JSON 响应）。`)
  lines.push('- 请求头：`Content-Type: application/json`、`Accept: application/json, text/event-stream`、`Authorization: Bearer <密钥>`。')
  lines.push('- 握手：`initialize` → `notifications/initialized` → `tools/list` → `tools/call`。')
  lines.push('')
  lines.push('调用示例（**每次 POST 只发其中一条 JSON-RPC 消息**，不要一次塞多行）：')
  lines.push('')
  lines.push('```json')
  lines.push('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"my-app","version":"1.0.0"}}}')
  lines.push('{"jsonrpc":"2.0","method":"notifications/initialized"}')
  lines.push('{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
  lines.push(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_cards","arguments":{"query":"学习方法","limit":5}}}`)
  lines.push('```')
  lines.push('')
  lines.push('`initialize` 与 `notifications/initialized` 之后就能直接 `tools/list` / `tools/call`（端点无状态，不强制会话）；`notifications/initialized` 会得到 HTTP 202 空响应体。')
  lines.push('')
  lines.push('`tools/call` 的返回是 MCP 标准 `{ content: [{ type: "text", text: "..." }], isError?: boolean }`，其中 `text` 内是 JSON 字符串 `{ "success": true, "data": ... }` 或 `{ "success": false, "error": "..." }`。')
  lines.push('')
  lines.push('## 注意事项')
  lines.push('')
  lines.push('- **删除类工具不对外**：`delete_card`、`delete_todo`、`delete_todo_tag`、`delete_memo`、`delete_ai_memory`、`delete_file`、`delete_work` 已被完全移除；`update_soul` 也不提供 `retire` 字段。需要删除数据时请让用户回到记忆库 App 手动操作。')
  lines.push('- 写入、改写类工具会**直接生效**，没有 App 内确认步骤，请谨慎调用。')
  lines.push('- 作品/文件类工具需要显式传 `work`（作品名）；不确定有哪些作品时先调 `list_works`。')
  lines.push('- 端点不会注入任何人格或长期记忆（Soul），模型看到的上下文只有请求里自己带的内容和工具结果。')
  lines.push('- 所有工具的实际参数以 `tools/list` 或下面工具清单里的 schema 为准。')
  lines.push('')
  lines.push(`## 对外工具清单（共 ${catalog.length} 个）`)
  lines.push('')
  for (const tool of catalog) {
    lines.push(`### ${tool.name}`)
    lines.push('')
    lines.push(tool.description)
    lines.push('')
    lines.push('```json')
    lines.push(JSON.stringify(tool.parameters))
    lines.push('```')
    lines.push('')
  }
  return lines.join('\n')
}
