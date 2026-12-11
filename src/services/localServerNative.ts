/**
 * 本地 OpenAI 兼容端点 · 原生缝合层（v7.0.3）
 *
 * 把三块拼起来：
 *   LocalHttpServerPlugin.kt（收发 TCP）
 *   → 本文件（事件 → 请求 → 写回）
 *   → localApiServer.ts（路由与协议翻译，纯逻辑）
 *
 * ## 为什么流式写回要一块一块地等
 *
 * 原生那边是 chunked 写，没写完之前 HTTP 头已经发出去了。每次 `streamChunk`
 * 都会返回 `ok`：一旦客户端（DSH Go）断开，`ok` 立刻变 false —— 这时候必须
 * 顺着 ReadableStream 的 cancel 把上游 TRAE 请求掐掉，否则它还在后台生成，
 * 白白烧掉积分。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import { handleLocalApiRequest, type LocalApiDeps, type LocalApiResult } from '@/services/localApiServer'
import { notifyTraeCredentialRotated } from '@/services/ai'
import { drawTraeImage } from '@/services/traeImage'
import { useSettingsStore } from '@/stores/settingsStore'
import { PROVIDER_PRESETS, LOCAL_API_DEFAULT_PORT } from '@/types'

/** 原生推上来的请求 */
interface RawLocalRequest {
  requestId: string
  method: string
  path: string
  query?: string
  headers?: Record<string, string>
  body?: string
}

interface LocalApiServerPlugin {
  start(options: { port?: number }): Promise<{ port: number; host: string }>
  stop(): Promise<void>
  status(): Promise<{ running: boolean; port: number; active?: number }>
  respond(options: {
    requestId: string
    status: number
    headers?: Record<string, string>
    body?: string
  }): Promise<{ ok: boolean }>
  /**
   * 二进制一次性响应（v7.0.5）：`bodyBase64` 由原生解码成字节再写。
   *
   * 不能拿 `respond` 传图片：那边会把字符串按 UTF-8 编码，图片里 0x80 以上的字节
   * 会被替换成 U+FFFD，最后拿到一张废图。
   */
  respondBase64(options: {
    requestId: string
    status: number
    headers?: Record<string, string>
    bodyBase64: string
  }): Promise<{ ok: boolean }>
  streamStart(options: {
    requestId: string
    status: number
    headers?: Record<string, string>
  }): Promise<{ ok: boolean }>
  streamChunk(options: { requestId: string; text: string }): Promise<{ ok: boolean }>
  streamEnd(options: { requestId: string }): Promise<{ ok: boolean }>
  abort(options: { requestId: string }): Promise<void>
  addListener(event: 'localRequest', listener: (event: RawLocalRequest) => void): Promise<{ remove: () => Promise<void> }>
}

const LocalApiServer = registerPlugin<LocalApiServerPlugin>('LocalApiServer')

/** 默认端口（唯一真源在 types 的 LOCAL_API_DEFAULT_PORT，这里只是别名） */
export const DEFAULT_LOCAL_API_PORT = LOCAL_API_DEFAULT_PORT

/** 事件监听只注册一次（多次 start 不该叠加监听器） */
let listenerHandle: { remove: () => Promise<void> } | null = null

/** 实际监听端口（0 = 没跑）。生成图片时要拿它拼本地图片链 */
let activePort = 0

export function hasNativeLocalApi(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('LocalApiServer')
}

/** 当前设置 → 端点依赖（每次都现取，别缓存，否则改完设置不生效） */
function currentDeps(): LocalApiDeps {
  const ai = useSettingsStore.getState().settings.ai
  const trae = ai?.providers?.trae
  return {
    getTraeCredentialRaw: () => useSettingsStore.getState().settings.ai?.providers?.trae?.apiKey ?? '',
    getTraePreferredUid: () => useSettingsStore.getState().settings.ai?.providers?.trae?.activeCredentialUid,
    saveTraeCredential: (raw) => notifyTraeCredentialRotated(raw),
    getApiKey: () => useSettingsStore.getState().settings.ai?.localApi?.apiKey ?? '',
    getModels: () => {
      const models = useSettingsStore.getState().settings.ai?.providers?.trae?.models
      return models !== undefined && models.length > 0 ? models : [...PROVIDER_PRESETS.trae.models]
    },
    // 生图：直接把 draw_image 的后端接上去（凭据、账号倾向、uri 缓存全由它自己管）
    drawImage: (options) => drawTraeImage(options),
    // 本地图片链的前缀；端口还没拿到就返回 undefined，协议层会回落 TRAE 签名链
    getBaseUrl: () => (activePort > 0 ? `http://127.0.0.1:${activePort}/v1` : undefined),
  }
}

/** 把一次处理结果写回 socket（二进制 / 一次性 / chunked） */
async function writeBack(requestId: string, result: LocalApiResult): Promise<void> {
  const headers = { ...result.headers }

  if (result.stream === undefined && result.bodyBase64 !== undefined) {
    // 图片走这条：原生解 base64 后按字节写，Content-Length 由原生算
    await LocalApiServer.respondBase64({
      requestId,
      status: result.status,
      headers,
      bodyBase64: result.bodyBase64,
    })
    return
  }

  if (result.stream === undefined) {
    await LocalApiServer.respond({
      requestId,
      status: result.status,
      headers,
      body: result.body ?? '',
    })
    return
  }

  const started = await LocalApiServer.streamStart({ requestId, status: result.status, headers })
  if (!started.ok) {
    // 头还没写出去客户端就走了 → 直接放掉上游
    await result.stream.cancel().catch(() => undefined)
    return
  }

  /* 立刻发一个 SSE 注释帧（`: ping`）。
   * OpenAI 客户端会忽略以冒号开头的行，但它能把「首字节超时」重置掉 ——
   * TRAE 处理长上下文时第一帧可能要几十秒（实测 28k token 是 1.2 秒，
   * 但 85k token 会久得多），这段时间一个字节都不发，DSH 会以为连接死了。 */
  await LocalApiServer.streamChunk({ requestId, text: ': ping\n\n' }).catch(() => undefined)

  const reader = result.stream.getReader()
  const decoder = new TextDecoder()
  let closedByPeer = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      if (text.length === 0) continue
      const sent = await LocalApiServer.streamChunk({ requestId, text })
      if (!sent.ok) {
        closedByPeer = true
        break
      }
    }
    const tail = decoder.decode()
    if (!closedByPeer && tail.length > 0) {
      await LocalApiServer.streamChunk({ requestId, text: tail })
    }
  } catch (error) {
    console.warn('[localApi] 转发流出错:', error)
  } finally {
    // 不管正常结束还是被客户端掐断，都要释放这条流：
    // cancel 会一路冒泡到上游 TRAE 请求，能省下没人在看的生成额度
    void reader.cancel().catch(() => undefined)
    await LocalApiServer.streamEnd({ requestId }).catch(() => undefined)
  }
}

/** 收到一个 HTTP 请求 → 交给协议层 → 写回 */
async function onLocalRequest(raw: RawLocalRequest): Promise<void> {
  let result: LocalApiResult
  try {
    result = await handleLocalApiRequest(
      {
        method: raw.method,
        path: raw.path,
        headers: raw.headers ?? {},
        body: raw.body ?? '',
      },
      currentDeps(),
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    result = {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ error: { message, type: 'internal_error' } }),
    }
  }
  await writeBack(raw.requestId, result)
}

async function ensureListener(): Promise<void> {
  if (listenerHandle !== null) return
  listenerHandle = await LocalApiServer.addListener('localRequest', (event) => {
    // 不 await：HTTP 层是并发的，一个慢请求不该堵住别的
    void onLocalRequest(event)
  })
}

/** 起端点（幂等：已在跑就返回当前端口） */
export async function startLocalApiServer(port = DEFAULT_LOCAL_API_PORT): Promise<{ port: number; host: string }> {
  if (!hasNativeLocalApi()) {
    throw new Error('本地 AI 端点只在手机端可用（浏览器预览没有原生服务）')
  }
  await ensureListener()
  const result = await LocalApiServer.start({ port })
  // 记住真实端口：生成图片时要用它拼 `http://127.0.0.1:<port>/v1/images/content/...`
  activePort = result.port
  return result
}

/** 停端点并摘掉监听 */
export async function stopLocalApiServer(): Promise<void> {
  if (!hasNativeLocalApi()) return
  await LocalApiServer.stop().catch(() => undefined)
  activePort = 0
  if (listenerHandle !== null) {
    await listenerHandle.remove().catch(() => undefined)
    listenerHandle = null
  }
}

/** 查询当前是否在监听（设置页展示用） */
export async function getLocalApiStatus(): Promise<{ running: boolean; port: number }> {
  if (!hasNativeLocalApi()) return { running: false, port: 0 }
  try {
    const next = await LocalApiServer.status()
    // 服务是进程级 object，App 重启后 socket 可能还在 —— 顺手把端口捞回来
    activePort = next.running ? next.port : 0
    return { running: next.running, port: next.port }
  } catch {
    return { running: false, port: 0 }
  }
}
