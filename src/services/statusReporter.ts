/**
 * 在线状态 · 服务门面（v6.1.0）
 *
 * ═══════════════════════════════════════════════════════════════════
 *  对外契约（设置面板与 App 入口都从这里走，禁止绕过门面直连插件）
 * ═══════════════════════════════════════════════════════════════════
 *
 * 用途：把本应用当成一个 sleepy 客户端，往自建状态页推「我在干什么」，
 * 让主人的状态页显示「记忆库 · 聊天 / 微信 / 未在使用」这类实时状态。
 *
 * 两条上报通道（互不重叠，避免两边抢着写同一个设备）：
 *  - 本应用页面：**前端**负责（路由变化立即报，可见时 60s 心跳）。
 *    A 模块级粒度：只报功能模块（聊天 / 待办 / 文件与作品…），
 *    不带会话名、记录标题、作品名 —— 这是经主人确认的隐私边界。
 *  - 其他应用：**原生前台服务**负责（只在「监听所有其他应用」勾上时启动）。
 *    Android UsageStats 的上限就是包名 → 应用名，拿不到对方的页面。
 *
 * 状态格式：`记忆库 · 聊天` / `微信` / `未在使用`。
 * 服务器只渲染一个 status 字符串（theme/aurora），所以前缀由客户端拼好。
 *
 * 隐私要点：
 *  - 默认全关，不打开一个字都不发；
 *  - 密钥手填（同 CloudConfig 策略），不打包、不进仓库，防止拿包冒名；
 *  - 未填密钥 / 未开总开关 / 非安卓端 → 一律不发。
 *
 * 原生实现：android/app/src/main/java/com/yiyan/memorydb/status/
 *   StatusReporterPlugin.kt（桥）、StatusReportService.kt（前台服务）、StatusPrefs.kt（键名）
 *   ⚠️ 改 SharedPreferences 键名必须两边同步。
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { useSettingsStore } from '@/stores/settingsStore';
import { DEFAULT_PRESENCE_SERVER, PRESENCE_DEVICE_ID } from '@/types';
import type { PresenceSettings } from '@/types';

/* ═══════════════ 原生桥（与 StatusReporterPlugin.kt 对齐） ═══════════════ */

interface YiyanPresencePlugin {
  /** 下发布置并启停前台服务（enabled && watchOthers 才真正常驻） */
  configure(options: {
    enabled: boolean;
    watchOthers: boolean;
    deviceName: string;
    secret: string;
    server: string;
  }): Promise<void>;
  /** 同步当前页面名给原生（服务在「本应用在前台」时不动作，但会保存最近页面） */
  setPage(options: { page: string }): Promise<void>;
  /** 是否已授予「使用情况访问权限」 */
  hasUsageAccess(): Promise<{ granted: boolean }>;
  /** 跳系统「使用情况访问」设置页 */
  openUsageAccess(): Promise<void>;
  /** 运行时快照（设置面板显示服务是否在跑） */
  getRuntime(): Promise<{ running: boolean; watchOthers: boolean; lastStatus: string; lastError: string }>;
}

const Presence = registerPlugin<YiyanPresencePlugin>('YiyanPresence');

/* ═══════════════ 页面映射（A 模块级） ═══════════════ */

/** 应用名（与 strings.xml 的 app_name 一致，状态前缀用） */
const APP_LABEL = '记忆库';

/**
 * 路由 → 模块名。
 * 顺序有意义：子路径必须排在父路径前面（/chat-file 要先于 /chat）。
 */
const PAGE_RULES: Array<[RegExp, string]> = [
  [/^\/chat-file(\/|$)/, '聊天附件'],
  [/^\/chat(\/|$)/, '聊天'],
  [/^\/links(\/|$)/, '连线'],
  [/^\/entry(\/|$)/, '记忆库'],
  [/^\/files(\/|$)/, '文件与作品'],
  [/^\/todo(\/|$)/, '待办'],
  [/^\/wheel(\/|$)/, '幸运转盘'],
  [/^\/memo(\/|$)/, '备忘录'],
  [/^\/worries(\/|$)/, '怕了么'],
  [/^\/tags(\/|$)/, '标签管理'],
  [/^\/data-manager(\/|$)/, '数据管理'],
  [/^\/export(\/|$)/, '导出'],
  [/^\/search(\/|$)/, '搜索'],
  [/^\/settings(\/|$)/, '设置'],
  [/^\/sleepy(\/|$)/, '状态页'],
  [/^\/random(\/|$)/, '随机浏览'],
  [/^\/$/, '首页'],
];

/** 把 pathname 翻成模块名（认不出的就当「首页」，绝不把原始路径推上去） */
export function resolvePageLabel(pathname: string): string {
  const path = pathname || '/';
  for (const [re, label] of PAGE_RULES) {
    if (re.test(path)) return label;
  }
  return '首页';
}

/* ═══════════════ 上报节奏 ═══════════════ */

/** 心跳间隔：可见但页面没变时，也给服务器递一次，避免 last_updated 显示几小时前 */
const HEARTBEAT_MS = 60_000;
/** 切到后台多久后才报「未在使用」（避免下拉通知栏、切一下输入法就闪离线） */
const HIDDEN_GRACE_MS = 20_000;
/** 单次请求超时（断网时不要堆一堆 pending） */
const REQUEST_TIMEOUT_MS = 8_000;

/**
 * 下线时显式清空 fields：
 * 服务端用 deepMerge 合并字段，不传是删不掉旧 page 的（会一直显示最后那个页面）。
 */
const EMPTY_FIELDS: Record<string, string> = { app: '', page: '' };

/* ═══════════════ 内部状态 ═══════════════ */

let initialized = false;
let currentPage = '首页';
let heartbeatTimer: number | null = null;
let hiddenTimer: number | null = null;
let lastPayloadKey = '';
let lastSentAt = 0;
let lastConfigJson = '';
/** 最近一次上报的结局，供设置面板显示（不持久化） */
let lastResult: { ok: boolean; at: number; message: string } | null = null;

function isNative(): boolean {
  return Capacitor.isNativePlatform();
}

function currentConfig(): PresenceSettings {
  return useSettingsStore.getState().settings.presence;
}

/** 能不能发：安卓端 + 总开关 + 密钥（三个都满足才发） */
function canSend(cfg: PresenceSettings): boolean {
  return isNative() && cfg.enabled && cfg.secret.length > 0;
}

function resolveServer(cfg: PresenceSettings): string {
  return (cfg.server && cfg.server.trim()) || DEFAULT_PRESENCE_SERVER;
}

/**
 * 发一次 device/set。
 *
 * fields 是给服务端「两行排版」用的增量信息（app / page）；
 * 不传服务端也能只看 status —— 拼好的那串本来就是人眼可读的。
 * 清空页面时要显式发空串：服务端用 deepMerge 合并，不传是删不掉旧值的。
 *
 * 失败不重试、不抛错：状态这东西晚 60 秒补上下一次心跳就够了，
 * 为一句话失败去堆重试队列反而更吵。
 */
async function sendStatus(
  status: string,
  using: boolean,
  force = false,
  fields?: Record<string, string>,
): Promise<void> {
  const cfg = currentConfig();
  if (!canSend(cfg)) return;

  const key = `${status}|${using}`;
  const now = Date.now();
  if (!force && key === lastPayloadKey && now - lastSentAt < HEARTBEAT_MS - 1_000) {
    return;
  }

  const url = `${resolveServer(cfg)}/api/device/set`;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: cfg.secret,
        id: PRESENCE_DEVICE_ID,
        show_name: cfg.deviceName || APP_LABEL,
        using,
        status,
        fields: fields || undefined,
      }),
      signal: controller ? controller.signal : undefined,
      // 切后台/杀进程瞬间也尽量把这句送出去
      keepalive: true,
    });
    const ok = res.ok;
    lastResult = {
      ok,
      at: now,
      message: ok ? '已上报' : `服务器返回 ${res.status}`,
    };
    if (ok) {
      lastPayloadKey = key;
      lastSentAt = now;
    }
  } catch (error) {
    lastResult = {
      ok: false,
      at: now,
      message: error instanceof Error && error.name === 'AbortError' ? '请求超时' : '网络不可达',
    };
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

/** 报当前页面（本应用的「我在干什么」） */
function reportPage(force = false): void {
  void sendStatus(`${APP_LABEL} · ${currentPage}`, true, force, {
    app: APP_LABEL,
    page: currentPage,
  });
}

/** 把页面名同步给原生（原生服务在自己前台时以它为准，避免和前端抢写） */
function pushPageToNative(page: string): void {
  if (!isNative()) return;
  Presence.setPage({ page }).catch(() => {
    // 插件未注册（老安装包）时静默，不影响页面
  });
}

/**
 * 把设置同步给原生：决定前台服务启停。
 *
 * 三个条件缺一不可：
 *  - 总开关打开（否则 stopService）；
 *  - 勾了「监听所有其他应用」（不勾就没有常驻的理由，前端足够）；
 *  - 密钥已填（服务没密钥发不出去，白挂着通知）。
 */
function syncNative(): void {
  if (!isNative()) return;
  const cfg = currentConfig();
  const shouldRun = cfg.enabled && cfg.watchOthers && cfg.secret.length > 0;
  Presence.configure({
    enabled: cfg.enabled,
    watchOthers: shouldRun,
    deviceName: cfg.deviceName || APP_LABEL,
    secret: cfg.secret,
    server: resolveServer(cfg),
  }).catch(() => {
    // 老安装包没有这个插件：保持前端可用即可
  });
}

/** 设置变了（打开 / 关闭 / 换密钥）后重新对齐状态 */
function applyConfig(next: PresenceSettings): void {
  const nextJson = JSON.stringify(next);
  if (nextJson === lastConfigJson) return;

  const prevEnabled = lastConfigJson.includes('"enabled":true');
  lastConfigJson = nextJson;

  if (!next.secret || !next.enabled) {
    // 收起尾：告诉服务器「我下线了」，然后彻底静默（不再有心跳）
    stopTimers();
    if (prevEnabled && next.secret) {
      void sendStatus('未在使用', false, true, EMPTY_FIELDS);
    }
    if (!next.secret) lastPayloadKey = '';
  } else {
    startTimers();
    reportPage(true);
  }

  pushPageToNative(currentPage);
  syncNative();
}

/* ═══════════════ 计时器 ═══════════════ */

function stopTimers(): void {
  if (heartbeatTimer !== null) {
    window.clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (hiddenTimer !== null) {
    window.clearTimeout(hiddenTimer);
    hiddenTimer = null;
  }
}

function startTimers(): void {
  if (heartbeatTimer === null) {
    heartbeatTimer = window.setInterval(() => {
      const cfg = currentConfig();
      if (!canSend(cfg)) return;
      if (document.visibilityState !== 'visible') return;
      reportPage();
    }, HEARTBEAT_MS);
  }
}

/** 页面可见性变化：可见立即报；不可见等一会儿报「未在使用」（勾了监听则交给原生） */
function handleVisibility(): void {
  const cfg = currentConfig();
  if (!canSend(cfg)) return;

  if (document.visibilityState === 'visible') {
    if (hiddenTimer !== null) {
      window.clearTimeout(hiddenTimer);
      hiddenTimer = null;
    }
    reportPage(true);
    return;
  }

  // 勾了「监听所有其他应用」：切走后由原生前台服务报真实前台应用，
  // 这里再补一句「未在使用」反而会把刚报的应用覆盖掉。
  if (cfg.watchOthers) return;

  if (hiddenTimer !== null) window.clearTimeout(hiddenTimer);
  hiddenTimer = window.setTimeout(() => {
    hiddenTimer = null;
    if (document.visibilityState === 'visible') return;
    void sendStatus('未在使用', false, true, EMPTY_FIELDS);
  }, HIDDEN_GRACE_MS);
}

/* ═══════════════ 启动入口 ═══════════════ */

/** 路由实例的最小形状（避免为一个方法引入 remix 的类型依赖） */
interface RouterLike {
  subscribe(listener: (state: { location: { pathname: string } }) => void): () => void;
}

/**
 * 启动上报器（App 入口调用一次，幂等）。
 *
 * 为什么放在 router.tsx 里调用：订阅需要 router 实例，
 * 而 useLocation 只能在 RouterProvider 内部用 —— TabShell 只覆盖 4 个 tab，不够全。
 */
export function initStatusReporter(router: RouterLike): void {
  if (initialized) return;
  initialized = true;

  const cfg = currentConfig();
  lastConfigJson = JSON.stringify(cfg);

  currentPage = resolvePageLabel(routerBridgePath());
  pushPageToNative(currentPage);
  syncNative();
  if (canSend(cfg)) {
    startTimers();
    reportPage(true);
  }

  router.subscribe(state => {
    const nextPage = resolvePageLabel(state.location.pathname);
    if (nextPage === currentPage) return;
    currentPage = nextPage;
    pushPageToNative(currentPage);
    reportPage(true);
  });

  document.addEventListener('visibilitychange', handleVisibility);

  // 设置变化 → 重新对齐（zustand 无 selector 时任何更新都会进来，所以自己比 json）
  useSettingsStore.subscribe(() => {
    applyConfig(currentConfig());
  });
}

/** 启动那一刻的 hash 路由（createHashRouter 下 location.pathname 就是它） */
function routerBridgePath(): string {
  if (typeof window === 'undefined') return '/';
  const hash = window.location.hash || '';
  const path = hash.replace(/^#/, '').split('?')[0];
  return path || '/';
}

/* ═══════════════ 给设置面板用的查询 ═══════════════ */

export interface PresenceRuntime {
  /** 本端是否安卓（web 不上报，面板据此提示） */
  native: boolean;
  /** 前台服务是否在跑 */
  serviceRunning: boolean;
  /** 是否已授予使用情况访问权限（监听其他应用的前提） */
  usageAccess: boolean;
  /** 最近一次上报结局 */
  lastResult: { ok: boolean; at: number; message: string } | null;
}

export async function getPresenceRuntime(): Promise<PresenceRuntime> {
  if (!isNative()) {
    return { native: false, serviceRunning: false, usageAccess: false, lastResult };
  }
  let serviceRunning = false;
  let usageAccess = false;
  try {
    const [runtime, usage] = await Promise.all([
      Presence.getRuntime(),
      Presence.hasUsageAccess(),
    ]);
    serviceRunning = runtime.running;
    usageAccess = usage.granted;
  } catch {
    // 插件未注册：按未运行处理
  }
  return { native: true, serviceRunning, usageAccess, lastResult };
}

/** 跳系统「使用情况访问」设置页（勾选监听时的必要引导） */
export async function openUsageAccessSettings(): Promise<void> {
  if (!isNative()) return;
  try {
    await Presence.openUsageAccess();
  } catch {
    // 打不开就算了，面板会显示「未授权」
  }
}

/** 手动戳一次上报（面板上的「立即试一下」用） */
export function testPresenceReport(): void {
  reportPage(true);
}
