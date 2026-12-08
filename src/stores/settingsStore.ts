/**
 * 设置状态管理
 */
import { create } from 'zustand';
import type {
  CloudConfig,
  FixedTimeSlot,
  NotifySettings,
  PresenceSettings,
  Settings,
  SiteApiSettings,
  ThemeSettings,
  WidgetSettings,
  WidgetStyle,
  WidgetStyleMap,
  WidgetStyleTarget,
} from '@/types';
import { DEFAULT_SETTINGS, migrateAIConfig, sanitizeSoulFacts } from '@/types';
import { getDatabase } from '@/services/database';
import { sanitizeEntryFilter } from '@/utils/entryFilterState';
import { setTransferConfig } from '@/config/cloudflare';
import { applyTheme, DEFAULT_THEME_ID, normalizeStrength, THEME_PRESETS } from '@/services/themeService';

/** 设置里存的中转站配置 → 注入到运行时的 Cloudflare 客户端 */
export function applyCloudConfig(settings: Settings): void {
  const c = settings.cloud;
  setTransferConfig({
    url: c?.url || undefined,
    token: c?.token || undefined,
    db: c?.db || undefined,
    bucket: c?.bucket || undefined,
    publicDomain: c?.publicDomain || undefined,
  });
}

interface SettingsStore {
  settings: Settings;
  isLoaded: boolean;
  loadSettings: () => Promise<void>;
  setSettings: (settings: Settings) => void;
  updateAIConfig: (config: Partial<Settings['ai']>) => void;
  updateContextConfig: (config: Partial<Settings['context']>) => void;
  updatePushConfig: (config: Partial<Settings['push']>) => void;
  updateRandomConfig: (config: Partial<Settings['random']>) => void;
  updateTodoConfig: (config: Partial<Settings['todo']>) => void;
  /** 记忆来信（v2.12.0，主动触达） */
  updateNotifyConfig: (config: Partial<Settings['notify']>) => void;
  /** 桌面橱窗（v2.14.0） */
  updateWidgetConfig: (config: Partial<Settings['widget']>) => void;
  /** 主题（v5.1.0）：选中即生效，不需要"保存" */
  updateTheme: (config: Partial<ThemeSettings>) => void;
  /** Cloudflare 中转站配置（v2.7.0：密钥手填） */
  updateCloudConfig: (config: Partial<CloudConfig>) => void;
  /** 在线状态（v6.1.0：往自建状态页推「我在干什么」） */
  updatePresenceConfig: (config: Partial<PresenceSettings>) => void;
  /** 网站接口（v6.3.0：网页 → 手机通知） */
  updateSiteApiConfig: (config: Partial<SiteApiSettings>) => void;
  resetSettings: () => void;
}

const STORAGE_KEY = 'yiyan_settings';

/**
 * 深合并 ai 段（浅合并会让 ai 整个被替换，导致新增的 providers 丢失），
 * 并对 AI 配置跑一次迁移，兼容老版本扁平的 apiKey/baseURL/model 结构。
 *
 * 注意：合并时**不能**把 DEFAULT_SETTINGS.ai.providers 带入，
 * 否则老配置会被误判为「已有 providers」而丢失 apiKey/model。
 */
/**
 * 数值兜底工具（全局复用）：防手改 localStorage / 旧版本数据带来越界值。
 */
function clampNum(v: unknown, min: number, max: number, d: number): number {
  return typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.round(v)))
    : d;
}

/**
 * 定时投递列表兜底（v3.1.0）：过滤无效时间格式、截断上限 20 条
 */
function sanitizeFixedTimes(raw: unknown): FixedTimeSlot[] {
  if (!Array.isArray(raw)) return [];
  const result: FixedTimeSlot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id ? obj.id : `ft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const time = typeof obj.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(obj.time) ? obj.time : null;
    if (!time) continue;
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true;
    result.push({ id, time, enabled });
    if (result.length >= 20) break;
  }
  return result;
}

/**
 * 记忆来信配置的数值兜底（防手改 localStorage / 旧版本数据带来越界值，
 * 越界窗口会导致排程时刻计算出错）。
 */
function sanitizeNotify(raw: Partial<NotifySettings> | undefined): NotifySettings {
  const dft = DEFAULT_SETTINGS.notify;
  const r = raw || {};
  const clamp = clampNum;
  const windowStart = clamp(r.windowStart, 0, 23, dft.windowStart);
  const windowEndRaw = clamp(r.windowEnd, 1, 24, dft.windowEnd);
  // v2.14.0：来信候选筛选（标签 / 星标 / 时间）；旧配置无 filter → 校验后回退「不限」
  const filter = sanitizeEntryFilter(r.filter);
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : dft.enabled,
    windowStart,
    // 保证窗口宽度 ≥ 1 小时（end 必须大于 start）
    windowEnd: windowEndRaw > windowStart ? windowEndRaw : Math.min(24, windowStart + 1),
    dailyCount: clamp(r.dailyCount, 1, 3, dft.dailyCount),
    filter,
    fixedTimes: sanitizeFixedTimes(r.fixedTimes),
  };
}

/** 组件样式键（与 types 的 WidgetStyleTarget 对齐，缺一个都会被 sanitize 静默丢掉） */
const WIDGET_STYLE_TARGETS: WidgetStyleTarget[] = [
  'memory', 'memoryRefresh', 'todo', 'today', 'week', 'worry', 'capture', 'niko', 'wheel', 'clock',
];

/** 单个样式值兜底：只认 'blend' / 'ultra'，其余一律 'default' */
function sanitizeWidgetStyle(raw: unknown): WidgetStyle {
  return raw === 'blend' || raw === 'ultra' ? raw : 'default';
}

/**
 * 桌面橱窗配置兜底（v2.14.0）
 * 旧配置无 widget → 校验后回退「不限筛选」+ 全组件默认样式
 */
function sanitizeWidget(raw: Partial<WidgetSettings> | undefined): WidgetSettings {
  const r = raw || {};
  const rs = (r.styles || {}) as Partial<Record<WidgetStyleTarget, unknown>>;
  const styles = {} as WidgetStyleMap;
  for (const key of WIDGET_STYLE_TARGETS) {
    styles[key] = sanitizeWidgetStyle(rs[key]);
  }
  return {
    filter: sanitizeEntryFilter(r.filter),
    styles,
    // v2.16.0：niko 底层时钟开关（非布尔一律回退 false）
    nikoClock: typeof r.nikoClock === 'boolean' ? r.nikoClock : false,
    // v3.1.0：每天自动刷新次数（1-10，默认 3）
    dailyAutoRefresh: clampNum(r.dailyAutoRefresh, 1, 10, 3),
  };
}

/**
 * 主题兜底：预设 id 必须是认识的那几个（或 custom），自定义色必须是 #rrggbb。
 * 手改 localStorage 或从云备份恢复老数据时，坏值只会退回默认，不会让整站变透明。
 */
function sanitizeTheme(raw: Partial<ThemeSettings> | undefined): ThemeSettings {
  const r = raw || {};
  const ids = THEME_PRESETS.map(p => p.id);
  const preset = typeof r.preset === 'string' && (ids.includes(r.preset) || r.preset === 'custom')
    ? r.preset
    : DEFAULT_THEME_ID;
  const customAccent = typeof r.customAccent === 'string' && /^#[0-9a-fA-F]{6}$/.test(r.customAccent)
    ? r.customAccent
    : undefined;
  // v5.2.0：强度坏值退回温柔 —— 老配置没有这个字段时也是这样，升级后界面不变
  const strength = normalizeStrength(r.strength);
  return customAccent ? { preset, customAccent, strength } : { preset, strength };
}

/**
 * 在线状态兜底（v6.1.0）
 *
 * 手改 localStorage 或云备份带回老结构时，坏值只退回默认，不让上报变成乱刷：
 *  - deviceName 限 24 字（服务器页面一行放得下）；
 *  - secret 去空白、限 128 字；
 *  - server 只认 http(s)，并去掉尾部斜杠（拼 /api/device/set 时不能出现 //api）。
 */
function sanitizePresence(raw: Partial<PresenceSettings> | undefined): PresenceSettings {
  const r = raw || {};
  const deviceName = typeof r.deviceName === 'string' ? r.deviceName.trim().slice(0, 24) : '';
  const secret = typeof r.secret === 'string' ? r.secret.trim().slice(0, 128) : '';
  const serverRaw = typeof r.server === 'string' ? r.server.trim() : '';
  return {
    enabled: r.enabled === true,
    watchOthers: r.watchOthers === true,
    deviceName: deviceName || DEFAULT_SETTINGS.presence.deviceName,
    secret,
    server: /^https?:\/\/[^\s/]+/i.test(serverRaw) ? serverRaw.replace(/\/+$/, '') : undefined,
  };
}

/**
 * 网站接口兜底（v6.3.0）
 *
 * 端口只认 1024–65535（越界退回默认）；token 去空白、限 64 字
 * （够 16 字节随机串，又不至于被粘进一整段配置）。
 * `enabled` 必须严格为 true —— 老配置没有这个块时默认全关。
 */
function sanitizeSiteApi(raw: Partial<SiteApiSettings> | undefined): SiteApiSettings {
  const r = raw || {};
  const port = Number(r.port);
  return {
    enabled: r.enabled === true,
    port: Number.isFinite(port) && port >= 1024 && port <= 65535
      ? Math.floor(port)
      : DEFAULT_SETTINGS.siteApi.port,
    token: typeof r.token === 'string' ? r.token.trim().slice(0, 64) : '',
  };
}

function normalizeSettings(raw: Partial<Settings>): Settings {  const rawAi: Partial<Settings['ai']> = raw.ai || {};
  const merged: Settings = {
    ...DEFAULT_SETTINGS,
    ...raw,
    ai: {
      ...DEFAULT_SETTINGS.ai,
      ...rawAi,
      prompts: {
        ...DEFAULT_SETTINGS.ai.prompts,
        ...(rawAi.prompts || {}),
      },
      deepSeekOptions: {
        ...DEFAULT_SETTINGS.ai.deepSeekOptions,
        ...(rawAi.deepSeekOptions || {}),
      },
      // 只有原始数据真的带了 providers 才保留，否则交由 migrateAIConfig 从扁平字段推导
      providers: rawAi.providers,
    },
    // 记忆来信：数值级兜底（旧配置无此块时给默认值）
    notify: sanitizeNotify(raw.notify),
    // 桌面橱窗：筛选兜底（旧配置无此块时给默认值）
    widget: sanitizeWidget(raw.widget),
    // 主题：老配置没有 theme → 回默认珊瑚，界面和升级前一致
    theme: sanitizeTheme(raw.theme),
    // 在线状态：老配置没有 presence → 默认全关（升级后不会偷偷开始上报）
    presence: sanitizePresence(raw.presence),
    // 网站接口：老配置没有 siteApi → 默认关、不监听
    siteApi: sanitizeSiteApi(raw.siteApi),
  };
  merged.ai = migrateAIConfig(merged.ai);
  // v3.4.0: Soul 事实库清洗（只过滤无效项；绝不因缺省清空——坏数据逐项剔除）
  merged.ai = { ...merged.ai, soulFacts: sanitizeSoulFacts(merged.ai.soulFacts) };
  merged.cloud = {
    ...DEFAULT_SETTINGS.cloud,
    ...(raw.cloud || {}),
  };
  return merged;
}

function loadFromLocalStorage(): Settings {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      return normalizeSettings(JSON.parse(stored));
    }
  } catch {
    // ignore
  }
  return normalizeSettings({});
}

function saveToLocalStorage(settings: Settings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

async function saveToDatabase(settings: Settings): Promise<void> {
  try {
    const db = await getDatabase();
    await db.saveSettings(settings);
  } catch {
    // ignore
  }
}

async function loadFromDatabase(): Promise<Settings | null> {
  try {
    const db = await getDatabase();
    return await db.getSettings();
  } catch {
    return null;
  }
}

/** 启动时先注入一次（localStorage 里可能已有用户手填的中转站密钥） */
const initialSettings = loadFromLocalStorage();
applyCloudConfig(initialSettings);
// 首帧就要是用户选的那套主题，否则会先闪一下默认色
applyTheme(initialSettings.theme);

export const useSettingsStore = create<SettingsStore>((set, get) => ({
  settings: initialSettings,
  isLoaded: false,

  loadSettings: async () => {
    const dbSettings = await loadFromDatabase();
    if (dbSettings) {
      const merged = normalizeSettings(dbSettings);
      applyCloudConfig(merged);
      applyTheme(merged.theme);
      saveToLocalStorage(merged);
      set({ settings: merged, isLoaded: true });
      return;
    }
    set({ isLoaded: true });
  },

  setSettings: (settings) => {
    // 云备份恢复可能带回老结构，统一走一次归一化
    const normalized = normalizeSettings(settings);
    applyCloudConfig(normalized);
    applyTheme(normalized.theme);
    saveToLocalStorage(normalized);
    saveToDatabase(normalized);
    set({ settings: normalized });
  },

  updateAIConfig: (config) => {
    const settings = {
      ...get().settings,
      ai: { ...get().settings.ai, ...config },
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updateContextConfig: (config) => {
    const settings = {
      ...get().settings,
      context: { ...get().settings.context, ...config },
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updatePushConfig: (config) => {
    const settings = {
      ...get().settings,
      push: { ...get().settings.push, ...config },
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updateRandomConfig: (config) => {
    const settings = {
      ...get().settings,
      random: { ...get().settings.random, ...config },
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updateTodoConfig: (config) => {
    const settings = {
      ...get().settings,
      todo: { ...get().settings.todo, ...config },
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updateNotifyConfig: (config) => {
    const settings = {
      ...get().settings,
      // 走 sanitize：防止 UI 层传入越界值破坏排程计算
      notify: sanitizeNotify({ ...get().settings.notify, ...config }),
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updateWidgetConfig: (config) => {
    const settings = {
      ...get().settings,
      widget: sanitizeWidget({ ...get().settings.widget, ...config }),
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updateTheme: (config) => {
    const settings = {
      ...get().settings,
      theme: sanitizeTheme({ ...get().settings.theme, ...config }),
    };
    // 选中即生效：点一下预设，整站当场换色，不等"保存"
    applyTheme(settings.theme);
    // v5.3.0：桌面组件也要跟着换。动态 import —— widgetService 反过来依赖本 store，
    // 静态引入会形成循环依赖
    void import('@/services/widgetService').then(m => m.applyWidgetTheme());
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updateCloudConfig: (config) => {
    const settings = {
      ...get().settings,
      cloud: { ...get().settings.cloud, ...config },
    };
    // 立即注入运行时，设置页保存后无需重启
    applyCloudConfig(settings);
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updatePresenceConfig: (config) => {
    const settings = {
      ...get().settings,
      // 走 sanitize：防止 UI 传入超长设备名 / 空白密钥 / 非法地址
      presence: sanitizePresence({ ...get().settings.presence, ...config }),
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  updateSiteApiConfig: (config) => {
    const settings = {
      ...get().settings,
      siteApi: sanitizeSiteApi({ ...get().settings.siteApi, ...config }),
    };
    saveToLocalStorage(settings);
    saveToDatabase(settings);
    set({ settings });
  },

  resetSettings: () => {
    applyCloudConfig(DEFAULT_SETTINGS);
    applyTheme(DEFAULT_SETTINGS.theme);
    saveToLocalStorage(DEFAULT_SETTINGS);
    saveToDatabase(DEFAULT_SETTINGS);
    set({ settings: DEFAULT_SETTINGS });
  },
}));