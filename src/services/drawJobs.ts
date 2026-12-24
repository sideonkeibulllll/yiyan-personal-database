/**
 * 后台绘制任务队列（2026-12-24：draw_image 不阻塞 agent loop）
 *
 * ## 为什么要有这一层
 *
 * TRAE 生图一次要 15~40 秒（504 也要等 30 秒）。旧实现 `await drawTraeImage` 堵在工具
 * 执行里，整个 agent loop 要等图出来才能发下一次模型请求，AI 写不了 html、提交不了
 * 下一张，用户看着像卡死。
 *
 * 现在 `draw_image` 只负责把任务塞进这里并立刻返回；出图在后台跑。完成后：
 *  - 若会话还在 agent loop 里：由 loop 在**轮次边界**把回执追加到下一轮请求末尾；
 *  - 若整轮已经结束且会话空闲：由 ChatPage 自动起一轮（只起一次）。
 *
 * ⚠️ 回执只走「尾部追加」，**不改写已经发给模型的 tool 消息** —— 前缀缓存（TRAE
 * 按字节前缀命中）才不会被一次次的图完成打断；多个完成会合并成一条回执。
 *
 * ## 并发与持久化
 *
 * - 最多同时画 2 张（避免一批 12 张同时打 TRAE 网关把 504 概率拉高），其余排队；
 * - 同一 `work + path` 串行（防后写覆盖先写）；
 * - 任务状态写 localStorage；应用重启后残留的 queued/running 任务标记为中断
 *   （网络请求已断、无法续传），且标 delivered 避免下次打开忽然自动起一轮说话。
 */
const STORAGE_KEY = 'yiyan_draw_jobs_v1'
/** 同时进行的生图数（实测单张 15~40s，并发太高容易集体 504） */
const MAX_CONCURRENCY = 2
/** 最多保留多少条历史任务记录（已送达的旧记录优先清理） */
const MAX_KEPT = 120

export type DrawJobStatus = 'queued' | 'running' | 'done' | 'error'

/** 一次成功绘制的产物信息（与旧 draw_image 返回的 data 对齐） */
export interface DrawJobResult {
  name: string
  path: string
  cached: boolean
  uid: string
  bytes: number
  message: string
  guide?: string
}

export interface DrawJob {
  id: string
  sessionId: string
  work: string
  path: string
  prompt: string
  imageSize: string
  status: DrawJobStatus
  createdAt: number
  startedAt?: number
  finishedAt?: number
  result?: DrawJobResult
  error?: string
  /** 回执是否已被带进对话（送进过模型请求或已作为会话消息落库） */
  delivered?: boolean
}

/** 后台执行器：由调用方（chatBridge）注入，包住 TRAE 出图 + 写作品文件 */
type DrawRunner = () => Promise<DrawJobResult>

const jobs = new Map<string, DrawJob>()
const runners = new Map<string, DrawRunner>()
const listeners = new Set<() => void>()
let pumping = false

function hasStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined'
  } catch {
    return false
  }
}

function saveJobs(): void {
  if (!hasStorage()) return
  try {
    const list = [...jobs.values()]
    if (list.length > MAX_KEPT) {
      list.sort((a, b) => a.createdAt - b.createdAt)
      const overflow = list.length - MAX_KEPT
      let removed = 0
      for (const job of list) {
        if (removed >= overflow) break
        if (job.delivered && job.status !== 'queued' && job.status !== 'running') {
          jobs.delete(job.id)
          removed += 1
        }
      }
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...jobs.values()]))
  } catch {
    /* 隐私模式 / 配额满：不持久化也能在本次运行里用 */
  }
}

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      /* 单个订阅者出错不影响别人 */
    }
  }
}

function loadJobs(): void {
  if (!hasStorage()) return
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return
    let dirty = false
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue
      const job = item as DrawJob
      if (typeof job.id !== 'string' || job.id.length === 0) continue
      if (job.status === 'queued' || job.status === 'running') {
        // 进程已经重启，原来的网络请求早断了，续不了
        job.status = 'error'
        job.error = '应用关闭/重载，后台绘制中断，请重新调用 draw_image'
        job.finishedAt = Date.now()
        job.delivered = true
        dirty = true
      }
      jobs.set(job.id, job)
    }
    if (dirty) saveJobs()
  } catch {
    /* 本地数据损坏：从空队列开始 */
  }
}

loadJobs()

function nextJobId(): string {
  return `draw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function targetKey(job: DrawJob): string {
  return `${job.work}\u0000${job.path}`
}

function pump(): void {
  if (pumping) return
  pumping = true
  try {
    const snapshot = [...jobs.values()]
    const runningTargets = new Set<string>()
    let running = 0
    for (const job of snapshot) {
      if (job.status === 'running') {
        running += 1
        runningTargets.add(targetKey(job))
      }
    }
    for (const job of snapshot) {
      if (running >= MAX_CONCURRENCY) break
      if (job.status !== 'queued') continue
      const key = targetKey(job)
      if (runningTargets.has(key)) continue
      const runner = runners.get(job.id)
      if (!runner) {
        job.status = 'error'
        job.error = '后台绘制执行器丢失'
        job.finishedAt = Date.now()
        saveJobs()
        emit()
        continue
      }
      job.status = 'running'
      job.startedAt = Date.now()
      running += 1
      runningTargets.add(key)
      saveJobs()
      emit()
      void (async () => {
        try {
          job.result = await runner()
          job.status = 'done'
        } catch (err) {
          job.status = 'error'
          job.error = err instanceof Error ? err.message : String(err)
        } finally {
          job.finishedAt = Date.now()
          runners.delete(job.id)
          saveJobs()
          emit()
          pump()
        }
      })()
    }
  } finally {
    pumping = false
  }
}

/** 提交一个后台绘制任务：同步返回任务对象（status=queued），真正的出图在后台跑 */
export function startDrawJob(input: {
  sessionId: string
  work: string
  path: string
  prompt: string
  imageSize: string
  run: DrawRunner
}): DrawJob {
  const job: DrawJob = {
    id: nextJobId(),
    sessionId: input.sessionId,
    work: input.work,
    path: input.path,
    prompt: input.prompt,
    imageSize: input.imageSize,
    status: 'queued',
    createdAt: Date.now(),
    delivered: false,
  }
  jobs.set(job.id, job)
  runners.set(job.id, input.run)
  saveJobs()
  emit()
  // 让 startDrawJob 先返回给工具调用方，再开始跑
  queueMicrotask(() => pump())
  return job
}

export function getDrawJob(id: string): DrawJob | undefined {
  return jobs.get(id)
}

/** 某会话的全部已取到 / 在跑任务（调试与测试用） */
export function listDrawJobs(sessionId?: string): DrawJob[] {
  const all = [...jobs.values()]
  return sessionId === undefined ? all : all.filter(job => job.sessionId === sessionId)
}

/** 某会话还有没有排队/进行中的绘制任务 */
export function hasActiveDrawJobs(sessionId?: string): boolean {
  for (const job of jobs.values()) {
    if (job.status !== 'queued' && job.status !== 'running') continue
    if (sessionId === undefined || job.sessionId === sessionId) return true
  }
  return false
}

/** 某会话有没有已完成但还没带进对话的回执 */
export function hasUndeliveredDrawReceipts(sessionId: string): boolean {
  for (const job of jobs.values()) {
    if (job.sessionId !== sessionId || job.delivered) continue
    if (job.status === 'done' || job.status === 'error') return true
  }
  return false
}

/**
 * 取走某会话所有已完成且未送达的回执（标记 delivered）。
 *
 * 调用点只能是「安全边界」：agent loop 的轮次边界、或空闲自动起一轮之前 ——
 * 此时没有正在发送的请求，追加不会打断前缀。
 */
export function takeDrawReceipts(sessionId: string): DrawJob[] {
  const out: DrawJob[] = []
  for (const job of jobs.values()) {
    if (job.sessionId !== sessionId || job.delivered) continue
    if (job.status !== 'done' && job.status !== 'error') continue
    job.delivered = true
    out.push({ ...job })
  }
  if (out.length > 0) {
    saveJobs()
    emit()
  }
  return out
}

/** 订阅任务状态变化（UI 卡片刷新 / 空闲轮次判断用） */
export function subscribeDrawJobs(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 把已完成的任务格式化成一条 append-only 回执文本。
 *
 * 用「回执」而不是伪造 `role:'tool'` 消息：同一 tool_call_id 已经用「已提交」回复过，
 * 事后补第二条 tool 消息既不合协议也会断前缀；这里按纯文本追加在请求最末尾，
 * 内容里带齐路径 / 字节数 / 失败原因，模型照常当工具结果读。
 */
export function formatDrawReceiptMessage(list: DrawJob[]): string {
  const lines: string[] = ['〔后台绘制回执 / draw_image〕']
  lines.push('下面是之前提交的后台绘制任务的最新结果（图已保存进作品，可直接使用 path）：')
  for (const job of list) {
    if (job.status === 'done' && job.result) {
      const r = job.result
      lines.push(
        `- 成功：作品「${r.name || job.work}」→ ${r.path}（${r.bytes} 字节，${r.cached ? '命中缓存未扣积分' : '已生成'}，任务 ${job.id}）${r.message ? `；${r.message}` : ''}`,
      )
    } else {
      lines.push(`- 失败：作品「${job.work}」→ ${job.path}（任务 ${job.id}）：${job.error || '未知错误'}`)
    }
  }
  lines.push('需要用到图时直接用上面的 path（如 set_cover 或写进 html）；已成功的任务不要重复调用 draw_image。')
  return lines.join('\n')
}
