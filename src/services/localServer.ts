/**
 * 本机 HTTP 服务的「唯一实例 + 路由表」（v6.3.0）
 *
 * 背景：@cantoo/capacitor-http-server 是**单例**——再 start 一次会
 * `removeAllListeners()` 把前一个消费者的监听顶掉，端口也会换。
 * 以前只有「数据互通」一个消费者，直接 start 就行；现在多了「网站接口」
 * （网页 → 手机通知），两个都想监听，就必须共享同一个实例。
 *
 * 于是把「起服务」抽到这里：
 * - `registerLocalRoute` 注册一条路由，返回注销函数；
 * - `ensureLocalServer` 懒启动，已启动就复用，返回真实端口；
 * - 分发顺序 = 注册顺序（先注册的先看），没人认领才 404。
 *
 * 路由处理函数返回 `true` 表示「我已回复」，分发器就不再往下走。
 */
import type { HttpRequestEvent } from './capacitorHttpServer';

type RouteHandler = (event: HttpRequestEvent) => Promise<boolean>;

const routes: RouteHandler[] = [];
let started = false;
let currentPort = 0;

/** 统一的 CORS 头（本机网页调用要过 preflight） */
export const LOCAL_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Site-Token',
  'Access-Control-Max-Age': '86400',
};

/** 注册一条本地路由；返回注销函数（组件卸载/关开关时用） */
export function registerLocalRoute(handler: RouteHandler): () => void {
  routes.push(handler);
  return () => {
    const i = routes.indexOf(handler);
    if (i >= 0) routes.splice(i, 1);
  };
}

/** 当前监听端口（未启动为 0） */
export function getLocalServerPort(): number {
  return started ? currentPort : 0;
}

/** 本地服务是否在跑 */
export function isLocalServerRunning(): boolean {
  return started;
}

/** 把请求分发给已注册的路由 */
async function dispatch(event: HttpRequestEvent): Promise<void> {
  const { respondRequest } = await import('./capacitorHttpServer');

  // 预检：任何路由之前统一处理，否则浏览器会判定跨域失败
  if (event.method === 'OPTIONS') {
    await respondRequest(event.requestId, 204, '', LOCAL_CORS_HEADERS);
    return;
  }

  for (const handler of [...routes]) {
    try {
      const handled = await handler(event);
      if (handled) return;
    } catch (err) {
      console.error('[localServer] 路由处理失败:', err);
      await respondRequest(
        event.requestId,
        500,
        JSON.stringify({ ok: false, error: String(err) }),
        { 'Content-Type': 'application/json', ...LOCAL_CORS_HEADERS },
      );
      return;
    }
  }

  await respondRequest(event.requestId, 404, 'Not Found', LOCAL_CORS_HEADERS);
}

/**
 * 确保本机服务在跑（懒启动，幂等）。
 * @param preferPort 首选端口；已启动时忽略（复用现有端口）
 * @param notify 前台服务通知文案（仅首次启动生效）
 * @returns 实际监听端口
 */
export async function ensureLocalServer(
  preferPort: number,
  notify?: { title: string; text: string; channelId?: string; channelName?: string },
): Promise<number> {
  if (started) return currentPort;

  const { startHttpServer, isHttpServerSupported } = await import('./capacitorHttpServer');
  if (!(await isHttpServerSupported())) {
    throw new Error('本机服务器插件不可用（仅安卓端支持）');
  }

  const result = await startHttpServer(
    preferPort || 0,
    (event) => { void dispatch(event); },
    (err) => { console.error('[localServer] 服务器错误:', err); },
    notify ? {
      title: notify.title,
      text: notify.text,
      channelId: notify.channelId ?? 'yiyan-site-api',
      channelName: notify.channelName ?? '网站接口',
    } : undefined,
  );

  started = true;
  currentPort = result.port;
  return currentPort;
}

/** 停掉本机服务（不发通知、不改路由表） */
export async function shutdownLocalServer(): Promise<void> {
  if (!started) return;
  const { stopHttpServer } = await import('./capacitorHttpServer');
  try {
    await stopHttpServer();
  } finally {
    started = false;
    currentPort = 0;
  }
}

/**
 * 没有路由了就停服务（v6.3.0：数据互通关掉后别让前台服务一直挂着）。
 * 还有别的消费者在监听时不动它。
 */
export async function shutdownLocalServerIfIdle(): Promise<void> {
  if (routes.length === 0) await shutdownLocalServer();
}
