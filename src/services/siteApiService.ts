/**
 * 网站接口（v6.3.0）
 *
 * 目标：主人在手机浏览器里打开自己的博客/网页时，那个页面能给这台手机
 * 发一条本地通知（「今天还没写日记」这种提醒由网页侧决定何时发）。
 *
 * ## 端点
 *
 * | 方法 | 路径 | 说明 |
 * | --- | --- | --- |
 * | GET  | `/notify/ping` | 探活：返回应用名与版本，不需要口令 |
 * | POST | `/notify`      | 发通知，body `{ title, body, token? }` |
 *
 * 鉴权：请求头 `X-Site-Token` 或 body 里的 `token`，必须与设置里的口令一致。
 * 没设口令时**直接拒绝**——@cantoo/capacitor-http-server 没有「绑定地址」
 * 参数，服务实际对整个局域网开放，任何设备都能打这个端口；
 * 没有口令等于给整个 WiFi 一个「往你通知栏塞字」的发射器。
 * （`/notify/ping` 故意免口令：网页需要先判断应用在不在，它只回应用名。）
 *
 * ## 浏览器侧的现实约束
 *
 * - 网页若是 https，调 `http://127.0.0.1:port` 属于 mixed content；
 *   Chrome 把 loopback 视为可信来源，通常放行，但首次可能弹
 *   「允许访问本地网络」的权限询问；
 * - 如果网页强制要求 https 资源，那就只能走局域网 IP + 反向代理，本轮不做。
 */
import { useSettingsStore } from '@/stores/settingsStore';
import { fireCustomNotification } from '@/services/notifyService';
import {
  ensureLocalServer,
  getLocalServerPort,
  registerLocalRoute,
  shutdownLocalServerIfIdle,
  LOCAL_CORS_HEADERS,
} from '@/services/localServer';
import type { HttpRequestEvent } from '@/services/capacitorHttpServer';

let routeOff: (() => void) | null = null;

export interface SiteApiStatus {
  ok: boolean;
  port?: number;
  message: string;
}

/** 接口是否在监听 */
export function isSiteApiRunning(): boolean {
  return routeOff !== null && getLocalServerPort() > 0;
}

/** 当前实际端口（没跑就是 0；可能被「数据互通」先占了别的端口） */
export function getSiteApiPort(): number {
  return isSiteApiRunning() ? getLocalServerPort() : 0;
}

/** 读 body（插件可能给 text / base64 / 临时文件三种形态之一） */
async function readJsonBody(event: HttpRequestEvent): Promise<Record<string, unknown> | null> {
  let text = event.bodyText;
  if (!text && event.bodyBase64) {
    try { text = atob(event.bodyBase64); } catch { text = undefined; }
  }
  if (!text && event.bodyFilePath) {
    try {
      const resp = await fetch(`file://${event.bodyFilePath}`);
      text = await resp.text();
    } catch {
      return null;
    }
  }
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function headerToken(event: HttpRequestEvent): string {
  const headers = event.headers || {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'x-site-token') return String(value || '').trim();
  }
  return '';
}

async function handleSiteRoute(event: HttpRequestEvent): Promise<boolean> {
  const path = String(event.path || '').split('?')[0];
  if (path !== '/notify' && path !== '/notify/ping') return false;

  const { respondRequest } = await import('./capacitorHttpServer');
  const cfg = useSettingsStore.getState().settings.siteApi;

  if (!cfg.enabled) {
    await respondRequest(event.requestId, 403, JSON.stringify({ ok: false, error: '网站接口未开启' }), {
      'Content-Type': 'application/json', ...LOCAL_CORS_HEADERS,
    });
    return true;
  }

  // 探活：不需要口令（网页先 ping 一下判断应用在不在）
  if (path === '/notify/ping') {
    await respondRequest(event.requestId, 200, JSON.stringify({
      ok: true,
      app: '记忆库',
      api: 1,
    }), {
      'Content-Type': 'application/json', ...LOCAL_CORS_HEADERS,
    });
    return true;
  }

  if (event.method !== 'POST') {
    await respondRequest(event.requestId, 405, JSON.stringify({ ok: false, error: '只接受 POST' }), {
      'Content-Type': 'application/json', ...LOCAL_CORS_HEADERS,
    });
    return true;
  }

  const payload = await readJsonBody(event);
  const token = headerToken(event) || (typeof payload?.token === 'string' ? payload.token.trim() : '');
  if (!cfg.token || token !== cfg.token) {
    await respondRequest(event.requestId, 401, JSON.stringify({ ok: false, error: '口令不对' }), {
      'Content-Type': 'application/json', ...LOCAL_CORS_HEADERS,
    });
    return true;
  }

  const title = typeof payload?.title === 'string' ? payload.title : '';
  const body = typeof payload?.body === 'string' ? payload.body : '';
  if (!title.trim() && !body.trim()) {
    await respondRequest(event.requestId, 400, JSON.stringify({ ok: false, error: 'title / body 至少要有一个' }), {
      'Content-Type': 'application/json', ...LOCAL_CORS_HEADERS,
    });
    return true;
  }

  const result = await fireCustomNotification(title, body);
  await respondRequest(event.requestId, result.ok ? 200 : 500, JSON.stringify(result), {
    'Content-Type': 'application/json', ...LOCAL_CORS_HEADERS,
  });
  return true;
}

/**
 * 按当前设置启动网站接口。
 *
 * - 开关关着 → 顺手停掉（幂等）；
 * - 开关开着但没口令 → 不启动，返回明确提示（UI 直接显示这句）；
 * - 已经在同一个端口上监听 → 直接返回，不重复注册路由；
 * - 设置页改端口后重启 → 先注销再重新登记（ensureLocalServer 已启动时会复用
 *   现有端口，所以必须先停；若「设备互通」还占着服务，端口改不动，
 *   返回的 message 会如实说明）。
 *
 * 并发保护：面板交互与 settingsStore 订阅可能同时触发，双次进入会注册两条
 * 路由（第一条命中后第二条永不执行，且 routeOff 被覆盖 → 泄漏）。用
 * in-flight promise 合并。
 */
export async function startSiteApi(): Promise<SiteApiStatus> {
  if (starting) return starting;
  starting = runStart();
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

let starting: Promise<SiteApiStatus> | null = null;

async function runStart(): Promise<SiteApiStatus> {
  const cfg = useSettingsStore.getState().settings.siteApi;

  if (!cfg.enabled) {
    await stopSiteApi();
    return { ok: false, message: '网站接口已关闭' };
  }
  if (!cfg.token) {
    await stopSiteApi();
    return { ok: false, message: '先设一个口令（token），否则任何网页都能往通知栏塞字' };
  }
  if (routeOff && getLocalServerPort() === cfg.port) {
    return { ok: true, port: cfg.port, message: '已在监听' };
  }
  // 端口变了（或服务没了）：先注销，让 ensureLocalServer 有机会重开
  if (routeOff) await stopSiteApi();

  routeOff = registerLocalRoute(handleSiteRoute);
  try {
    const port = await ensureLocalServer(cfg.port, {
      title: '网站接口已开启',
      text: `端口 ${cfg.port} 正在等待网页调用`,
      channelId: 'yiyan-site-api',
      channelName: '网站接口',
    });
    return {
      ok: true,
      port,
      message: port === cfg.port
        ? `已监听端口 ${port}`
        : `已监听端口 ${port}（${cfg.port} 被占用，用了插件分配的端口）`,
    };
  } catch (err) {
    routeOff();
    routeOff = null;
    return { ok: false, message: err instanceof Error ? err.message : '启动失败' };
  }
}

/** 停掉网站接口（注销路由；没别的消费者时服务一起停） */
export async function stopSiteApi(): Promise<void> {
  routeOff?.();
  routeOff = null;
  try {
    await shutdownLocalServerIfIdle();
  } catch {
    /* ignore */
  }
}

/** 读设置并同步一次运行状态（改设置 / 冷启动都走它） */
export async function syncSiteApiWithSettings(): Promise<SiteApiStatus> {
  return startSiteApi();
}
