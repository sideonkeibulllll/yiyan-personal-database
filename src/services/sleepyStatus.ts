/**
 * 状态页 · 数据层（v6.2.0）
 *
 * 对接 sleepy 服务端的 `GET /api/app/summary?id=<deviceId>`：
 * 一次取全 —— 站点状态、设备列表、访问统计、背景图。
 *
 * 三条原则：
 *  1. **只读、不带密钥**。这是服务器刻意开的公开只读口，页面不碰 secret；
 *     哪怕没开上报，也能看自己的状态页长什么样。
 *  2. **字段全部可缺**。服务端版本会变（5.0 / 5.1 / 5.2），老字段消失不能白屏，
 *     所以这里一律 optional，页面负责降级。
 *  3. **相对路径归一**。`background` 是 `/backdrops/bg-03.jpg` 这种站内路径，
 *     必须拼上服务器地址才能当图片 URL 用。
 *
 * ⚠️ 服务端 CORS 是 `*` 且放行 OPTIONS，WebView / 网页都能直接 fetch，不用 CapacitorHttp。
 */
import { DEFAULT_PRESENCE_SERVER, PRESENCE_DEVICE_ID } from '@/types';
import { useSettingsStore } from '@/stores/settingsStore';

/* ═══════════════ 类型（按接口实际形状，全部可缺） ═══════════════ */

export interface SleepySiteStatus {
  id?: number;
  /** 活着 / 睡了 / 出门了… */
  name: string;
  desc?: string;
  /** awake / sleep / … —— 决定状态点的颜色 */
  color?: string;
}

export interface SleepyDevice {
  id: string;
  /** 服务器上的展示名（show_name） */
  show_name?: string;
  /** 是否「正在使用」 */
  using?: boolean;
  /** 拼好的整串：`记忆库 · 聊天` / `微信` / `未在使用` */
  status?: string;
  /** 新客户端才有：应用名 */
  app?: string;
  /** 新客户端才有：页面 / 功能模块名 */
  page?: string;
  last_updated?: number;
  last_updated_local?: string;
  /** 距上次上报的秒数（服务端算好，别在客户端猜） */
  age_seconds?: number;
  online?: boolean;
}

export interface SleepyMetrics {
  enabled?: boolean;
  visits?: {
    daily?: number;
    weekly?: number;
    monthly?: number;
    yearly?: number;
    total?: number;
  };
  api_calls_today?: number;
}

export interface SleepySummary {
  success?: boolean;
  server?: {
    name?: string;
    title?: string;
    version?: string;
    version_str?: string;
    timezone?: string;
  };
  time_local?: string;
  timezone?: string;
  status?: SleepySiteStatus;
  last_updated_local?: string;
  private_mode?: boolean;
  device_count?: number;
  online_count?: number;
  devices?: SleepyDevice[];
  /** 传了 id 且命中设备时才有 */
  self?: SleepyDevice | null;
  metrics?: SleepyMetrics;
  /** 原始相对路径：`/backdrops/bg-03.jpg` */
  background?: string;
  /** 客户端补的绝对地址（原字段保留，不改服务端语义） */
  backgroundUrl?: string;
}

/* ═══════════════ 服务器地址 ═══════════════ */

/** 与上报器同口径：设置里填了就用填的，留空用内置地址 */
export function resolveSleepyServer(): string {
  const cfg = useSettingsStore.getState().settings.presence;
  const raw = (cfg?.server || '').trim() || DEFAULT_PRESENCE_SERVER;
  return raw.replace(/\/+$/, '');
}

/** 站内相对路径 → 绝对地址；已经是完整 URL 就原样返回 */
function absoluteUrl(path: string | undefined, server: string): string {
  const raw = (path || '').trim();
  if (!raw) return '';
  if (/^(https?:)?\/\//i.test(raw) || raw.startsWith('data:')) return raw;
  try {
    return new URL(raw, `${server}/`).toString();
  } catch {
    return `${server}/${raw.replace(/^\/+/, '')}`;
  }
}

/* ═══════════════ 取数 ═══════════════ */

/** 单次请求超时：状态页是「看一眼」的场景，卡住不如给个重试 */
const REQUEST_TIMEOUT_MS = 9_000;

/**
 * 拉一次汇总。
 *
 * @param deviceId 用来让服务端回 `self`；默认本机固定 id
 * @throws 网络失败 / 非 2xx / 返回不是 JSON —— 由页面转成一句人话
 */
export async function fetchSleepySummary(deviceId: string = PRESENCE_DEVICE_ID): Promise<SleepySummary> {
  const server = resolveSleepyServer();
  const url = `${server}/api/app/summary?id=${encodeURIComponent(deviceId)}`;

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller?.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = (await res.json()) as SleepySummary;
    if (!data || data.success === false) throw new Error('服务器说这条请求没成');

    // 设备列表有可能直接缺失（老版本），统一成空数组，页面少一层判空
    data.devices = Array.isArray(data.devices) ? data.devices : [];

    const bg = absoluteUrl(data.background, server);
    if (bg) data.backgroundUrl = bg;

    return data;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

/* ═══════════════ 展示辅助 ═══════════════ */

/** 秒 → 人话（用服务端给的 age_seconds，避免手机时钟和服务端有偏差） */
export function formatAge(seconds: number | undefined | null): string {
  const s = typeof seconds === 'number' && Number.isFinite(seconds) ? Math.max(0, seconds) : -1;
  if (s < 0) return '';
  if (s < 60) return `${Math.round(s)} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

/**
 * 这台设备「在干什么」—— 只取一层，不要整串 `记忆库 · 聊天`。
 * 新版客户端有 page / app 就用它；老客户端只有拼好的 status，直接显示。
 */
export function deviceActivity(device: SleepyDevice | null | undefined): string {
  if (!device) return '';
  if (device.using === false) return '未在使用';
  const page = (device.page || '').trim();
  if (page) return page;
  const app = (device.app || '').trim();
  if (app) return app;
  const status = (device.status || '').trim();
  if (!status || status === '未在使用') return '未在使用';
  // 老客户端：`记忆库 · 聊天` → 只留后半截
  const parts = status.split('·');
  return (parts.length > 1 ? parts[parts.length - 1] : status).trim() || status;
}

/** 设备的「所属应用」：新版有 app 用 app，老版从拼好的串里取前半截 */
export function deviceApp(device: SleepyDevice | null | undefined): string {
  if (!device) return '';
  const app = (device.app || '').trim();
  if (app) return app;
  const status = (device.status || '').trim();
  const parts = status.split('·');
  if (parts.length > 1) return parts[0].trim();
  // 老客户端上报的是裸窗口标题，没有「应用」这一层 ——
  // 千万不要拿 show_name 顶替，否则会渲染成「Windows 11 · Windows 11」
  return '';
}

/** 状态点的语义档位：只认三个，认不出就当普通 */
export function statusTone(color: string | undefined): 'awake' | 'away' | 'plain' {
  const c = (color || '').toLowerCase();
  if (c === 'awake') return 'awake';
  if (c === 'sleep' || c === 'sleeping' || c === 'away' || c === 'gone') return 'away';
  return 'plain';
}
