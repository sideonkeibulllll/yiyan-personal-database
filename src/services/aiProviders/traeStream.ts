/**
 * TRAE 原生流式 fetch 适配层（v7.0.3）
 *
 * ## 解决的问题
 *
 * TRAE 服务端要求 `User-Agent` + `X-Device-Id` **同时**存在，缺任一个就回
 * 4011「rate limit」（伪装限流）。但：
 *  - `User-Agent` 是浏览器禁止请求头，WebView fetch 设不了
 *  - `X-Device-Id` 不在 CORS 白名单，一加预检就炸 → `Failed to fetch`
 *  - 原生 CapacitorHttp 能带任意头，但一次返回全部，没有增量（聊天会变哑巴）
 *
 * 所以走原生插件 `TraeStream` 自己读 SSE 流，这里把它的 chunk 事件
 * 包成标准 `Response` + `ReadableStream`。上层（trae.ts 的 SSE 解析、
 * chatStream.ts 的调用）完全不用知道自己拿的是原生流还是网络流。
 *
 * 非原生平台（浏览器预览）没有这个插件，直接回落到普通 fetch —— 浏览器里
 * TRAE 本来就过不了 CORS，会在错误提示里说明「请在手机端使用」。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'

/** 原生推上来的增量 */
interface TraeChunkEvent {
  requestId: string
  text: string
}

interface TraeDoneEvent {
  requestId: string
}

interface TraeErrorEvent {
  requestId: string
  message: string
}

interface TraeStreamStartResult {
  /** HTTP 状态码；0 表示连请求都没发出去（此时带 error） */
  status: number
  error?: string
}

interface TraeStreamStartOptions {
  url: string
  body: string
  headers: Record<string, string>
  requestId: string
  connectTimeout?: number
  readTimeout?: number
}

/** 原生加密结果（与 traeAgentTask.sealAgentTaskBody 对齐） */
interface TraeSealResult {
  body: string
  pin: string
  at: string
}

/** 原生图片上传参数 */
export interface TraeUploadImageOptions {
  baseUrl: string
  headers: Record<string, string>
  mime: string
  dataBase64: string
}

interface TraeUploadImageResult {
  id: string
}

interface TraeStreamPlugin {
  stream(options: TraeStreamStartOptions): Promise<TraeStreamStartResult>
  cancel(options: { requestId: string }): Promise<void>
  /** 极老 WebView 没有 WebCrypto 时的加密兜底（AES-256-GCM 同算法） */
  seal(options: { plain: string }): Promise<TraeSealResult>
  /** 图片上传三步（要上传地址 → PUT 字节 → 确认）：PUT 到对象存储只能原生走 */
  uploadImage(options: TraeUploadImageOptions): Promise<TraeUploadImageResult>
  addListener(eventName: string, listener: (data: unknown) => void): Promise<{ remove: () => Promise<void> }>
}

const TraeStream = registerPlugin<TraeStreamPlugin>('TraeStream')

/** 连接超时（与原生默认一致） */
const CONNECT_TIMEOUT_MS = 20_000
/** 读超时：TRAE 思考型模型整段可能跑好几分钟 */
const READ_TIMEOUT_MS = 300_000

/** 原生流式通道是否可用（仅安卓/iOS 有插件） */
export function hasNativeTraeStream(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('TraeStream')
}

/**
 * 调原生加密（WebCrypto 不可用时的兜底）。不可用/未实现返回 null。
 * 注意：插件方法是异步桥调用，方法不存在时会 reject —— 这里吞掉交给调用方抛可读错误。
 */
export async function nativeSealAgentTaskBody(plain: string): Promise<TraeSealResult | null> {
  if (!hasNativeTraeStream()) return null
  try {
    const result = await TraeStream.seal({ plain })
    if (typeof result?.body !== 'string' || typeof result?.pin !== 'string' || typeof result?.at !== 'string') return null
    return result
  } catch {
    return null
  }
}

/** 调原生图片上传，返回资源 id；插件不可用/失败返回 null（交给 JS fetch 兜底） */
export async function nativeUploadTraeImage(options: TraeUploadImageOptions): Promise<string | null> {
  if (!hasNativeTraeStream()) return null
  try {
    const result = await TraeStream.uploadImage(options)
    const id = typeof result?.id === 'string' ? result.id : ''
    return id.length > 0 ? id : null
  } catch {
    return null
  }
}

/** 拼一个不重复的请求 id（取消、事件分流都靠它） */
function nextRequestId(): string {
  return `trae_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 与 `fetch` 同签名的原生流式实现。
 *
 * - 返回的 `Response.body` 是**真增量**流（原生每读到一块就推一次）
 * - `init.signal` 触发时会通知原生断连
 * - 连不上时抛 `TypeError`（与浏览器 Failed to fetch 同类，调用方已有兜底文案）
 */
export async function nativeStreamFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!hasNativeTraeStream()) return fetch(input, init)

  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const rawBody = init?.body
  const body = typeof rawBody === 'string' ? rawBody : ''
  const headers: Record<string, string> = {}
  new Headers(init?.headers).forEach((value, key) => {
    headers[key] = value
  })
  const requestId = nextRequestId()
  const encoder = new TextEncoder()

  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let settled = false
  const disposers: Array<() => void> = []

  const closeQuietly = (): void => {
    if (settled) return
    settled = true
    try {
      controller?.close()
    } catch {
      /* 已关闭 */
    }
  }

  const failQuietly = (error: Error): void => {
    if (settled) return
    settled = true
    try {
      controller?.error(error)
    } catch {
      /* 已关闭 */
    }
  }

  const dispose = (): void => {
    while (disposers.length > 0) {
      const remove = disposers.pop()
      try {
        void remove?.()
      } catch {
        /* 忽略 */
      }
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel() {
      // JS 侧主动取消（reader.cancel）：通知原生断连
      void TraeStream.cancel({ requestId }).catch(() => undefined)
      void dispose()
    },
  })

  // ── 先订阅再启动：原生一开跑就会推 chunk，订阅晚了会丢首帧 ──
  const onChunk = await TraeStream.addListener('chunk', (raw) => {
    const event = raw as TraeChunkEvent
    if (event.requestId !== requestId || settled) return
    try {
      controller?.enqueue(encoder.encode(event.text))
    } catch {
      /* controller 已失效 */
    }
  })
  disposers.push(() => onChunk.remove())

  const onDone = await TraeStream.addListener('done', (raw) => {
    const event = raw as TraeDoneEvent
    if (event.requestId !== requestId) return
    closeQuietly()
    dispose()
  })
  disposers.push(() => onDone.remove())

  const onError = await TraeStream.addListener('error', (raw) => {
    const event = raw as TraeErrorEvent
    if (event.requestId !== requestId) return
    failQuietly(new Error(event.message || '流式连接中断'))
    dispose()
  })
  disposers.push(() => onError.remove())

  // ── 取消信号 ──
  const onAbort = (): void => {
    void TraeStream.cancel({ requestId }).catch(() => undefined)
    failQuietly(new DOMException('Aborted', 'AbortError'))
    dispose()
  }
  if (init?.signal) {
    if (init.signal.aborted) {
      onAbort()
    } else {
      init.signal.addEventListener('abort', onAbort, { once: true })
      disposers.push(() => init.signal?.removeEventListener('abort', onAbort))
    }
  }

  // ── 启动原生请求（拿到响应头就回，正文继续流） ──
  let status = 0
  try {
    const meta = await TraeStream.stream({
      url,
      body,
      headers,
      requestId,
      connectTimeout: CONNECT_TIMEOUT_MS,
      readTimeout: READ_TIMEOUT_MS,
    })
    status = meta.status
    if (status === 0) {
      throw new TypeError(`Failed to fetch：${meta.error ?? '连接失败'}`)
    }
  } catch (error) {
    dispose()
    failQuietly(error instanceof Error ? error : new Error(String(error)))
    throw error instanceof Error ? error : new Error(String(error))
  }

  // 错误响应（4xx/5xx）也照常返回，让上层读正文给出上游原话
  return new Response(stream, { status })
}
