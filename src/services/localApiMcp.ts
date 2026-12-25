/**
 * 本地端点 · 标准 MCP 服务器（`POST /mcp` 或 `POST /v1/mcp`，v7.5.0）
 *
 * ## 协议口径
 *
 * 采用 MCP 的 **Streamable HTTP** 传输（无状态子集）：客户端每个 JSON-RPC 消息
 * 单独 POST 过来，服务端直接返回 `application/json`（不开 SSE 会话、不签
 * `Mcp-Session-Id`）。外部 Android 应用用 OkHttp 发普通 POST JSON 就能接上，
 * 官方 MCP 客户端也可以把它当普通无状态服务器用。
 *
 * 支持的方法：
 *  - `initialize`                → 协议版本 + 能力 + serverInfo + 使用说明
 *  - `notifications/initialized` → 通知，回 202 空体
 *  - `ping`                      → {}
 *  - `tools/list`                → 对外工具清单（已扣掉删除类）
 *  - `tools/call`                → 执行工具并返回 MCP 标准 content 数组
 *
 * 鉴权由外层 localApiServer 统一做（`Authorization: Bearer <本地端点密钥>`），
 * 本模块只做协议翻译，同样保持纯逻辑、可脱离安卓测试。
 */
import type { LocalApiDeps, LocalApiRequest, LocalApiResult } from '@/services/localApiServer'
import {
  externalToolBlockReason,
  imageBlockFromDataUrl,
  toMcpTools,
  type ExternalToolResult,
} from '@/services/localApiTools'

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }
const MCP_PROTOCOL_VERSION = '2025-03-26'

type JsonRpcId = string | number | null

function jsonResult(status: number, payload: Record<string, unknown>): LocalApiResult {
  return { status, headers: JSON_HEADERS, body: JSON.stringify(payload) }
}

function okResult(id: JsonRpcId, result: Record<string, unknown>): LocalApiResult {
  return jsonResult(200, { jsonrpc: '2.0', id, result })
}

function errorResult(status: number, id: JsonRpcId, code: number, message: string): LocalApiResult {
  return jsonResult(status, { jsonrpc: '2.0', id, error: { code, message } })
}

/**
 * 处理一条 MCP JSON-RPC 请求。
 *
 * @param scopeId 当前密钥对应的工具作用域（由外层用密钥条目 id 拼出，不含密钥明文）
 */
export async function handleMcpRequest(
  req: LocalApiRequest,
  deps: LocalApiDeps,
  scopeId: string,
): Promise<LocalApiResult> {
  let parsed: unknown
  try {
    parsed = JSON.parse(req.body || '')
  } catch {
    return errorResult(400, null, -32700, 'Parse error：请求体不是合法 JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return errorResult(400, null, -32600, 'Invalid Request：只支持单条 JSON-RPC 消息对象（不支持批量数组）')
  }

  const message = parsed as Record<string, unknown>
  const rawId = message.id
  const hasId = typeof rawId === 'string' || typeof rawId === 'number' || rawId === null
  const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null
  const method = typeof message.method === 'string' ? message.method : ''
  if (method.length === 0) {
    return errorResult(400, id, -32600, 'Invalid Request：缺少 method')
  }

  // 没有 id 的是通知（如 notifications/initialized）：按规范回 202 空体
  if (!hasId) {
    return { status: 202, headers: {}, body: '' }
  }

  const rawParams = message.params
  const params =
    typeof rawParams === 'object' && rawParams !== null && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : {}

  switch (method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      return okResult(id, {
        // 服务端只声明自己支持的版本：客户端若请求了别的版本，按规范回我们支持的这一版
        protocolVersion: requested.length > 0 && requested === '2024-11-05' ? requested : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: 'yiyan-memory-db',
          version: deps.getServerVersion?.() ?? '1.0.0',
        },
        instructions:
          '这是「记忆库」App 的本地 MCP 工具端点。用 tools/list 查看可用工具，用 tools/call 调用。'
          + '注意：删除类工具（delete_*）不对外提供，update_soul 也不支持废除事实；'
          + '写入类工具会直接生效，没有确认步骤。',
      })
    }

    case 'ping':
      return okResult(id, {})

    case 'tools/list': {
      const catalog = deps.getExternalTools?.()
      if (catalog === undefined) {
        return errorResult(200, id, -32603, '内部错误：对外工具目录未接入')
      }
      return okResult(id, { tools: toMcpTools(catalog) })
    }

    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name.trim() : ''
      if (name.length === 0) {
        return errorResult(200, id, -32602, 'Invalid params：缺少工具名 name')
      }

      const catalog = deps.getExternalTools?.()
      if (catalog === undefined) {
        return errorResult(200, id, -32603, '内部错误：对外工具目录未接入')
      }
      if (!catalog.some((tool) => tool.name === name)) {
        return errorResult(200, id, -32602, `未知工具：${name}（不在对外工具清单中，或属于已移除的删除类工具）`)
      }

      const rawArgs = params.arguments
      const args =
        typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {}

      const blocked = externalToolBlockReason(name, args)
      if (blocked !== undefined) {
        return okResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ success: false, error: blocked }) }],
          isError: true,
        })
      }

      const execute = deps.executeExternalTool
      if (execute === undefined) {
        return errorResult(200, id, -32603, '内部错误：对外的工具执行器未接入')
      }

      let result: ExternalToolResult
      try {
        result = await execute(name, args, scopeId)
      } catch (error) {
        result = { success: false, error: error instanceof Error ? error.message : '工具执行失败' }
      }

      const content: Array<Record<string, unknown>> = []
      if (result.success) {
        content.push({ type: 'text', text: JSON.stringify({ success: true, data: result.data }) })
      } else {
        content.push({
          type: 'text',
          text: JSON.stringify({ success: false, error: result.error ?? '工具执行失败' }),
        })
      }
      if (result.media !== undefined) {
        for (const item of result.media) {
          const imageBlock = imageBlockFromDataUrl(item.dataUrl)
          if (imageBlock !== undefined) {
            content.push(imageBlock)
          } else {
            content.push({
              type: 'text',
              text: `[图片${item.label ? `：${item.label}` : ''}无法解析为 base64 data URL]`,
            })
          }
        }
      }

      return okResult(id, {
        content,
        ...(result.success ? {} : { isError: true }),
      })
    }

    default:
      return errorResult(200, id, -32601, `Method not found：${method}`)
  }
}

/** `GET` / `DELETE` 打 /mcp 时的统一 405（无状态服务器不开 SSE 流、也没有会话可销毁） */
export function mcpMethodNotAllowed(method: string): LocalApiResult {
  return {
    status: 405,
    headers: { ...JSON_HEADERS, Allow: 'POST, OPTIONS' },
    body: JSON.stringify({
      error: {
        message: `MCP 端点只接受 POST（收到 ${method}）；本服务为无状态实现，不开 GET SSE 流，也没有会话可 DELETE`,
        type: 'invalid_request_error',
        code: 405,
      },
    }),
  }
}
