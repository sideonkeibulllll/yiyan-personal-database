/**
 * 设备互通 · 原生服务端缝合层（v7.7.0）
 *
 * 三块拼起来：
 *   SyncHttpServerPlugin.kt（监听 0.0.0.0、大 body 落文件、文件流式回写、客户端原生 HTTP）
 *   → 本文件（事件 → 协议层 → 写回；缓存文件读写）
 *   → syncProtocol.ts（路由与鉴权，纯逻辑）
 *
 * 与 localServerNative.ts 同一套分工，区别只在绑定地址（这里要暴露给局域网）
 * 与「大包走文件」：请求 / 响应正文都在 Cache/sync-tmp 下落地，桥上来回只传相对路径。
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Filesystem, Directory } from './filesystemAdapter';
import { blobToBase64 } from './backupAssets';
import { handleSyncRequest, type SyncDeps, type SyncResult } from '@/services/syncProtocol';
import type { SyncPartId } from '@/services/syncParts';
import type { SyncPartSummary } from '@/services/syncProtocol';
import { activeSyncKeys } from '@/utils/syncKeys';
import { APP_VERSION } from '@/utils/appVersion';
import { useSettingsStore } from '@/stores/settingsStore';
import { SYNC_DEFAULT_PORT } from '@/types';

/** 缓存目录下放同步临时文件的子目录 */
export const SYNC_CACHE_DIR = 'sync-tmp';

/** 原生推上来的请求 */
interface RawSyncRequest {
  requestId: string;
  method: string;
  path: string;
  query?: string;
  headers?: Record<string, string>;
  bodyFilePath?: string;
  bodyBytes?: number;
  remoteIp?: string;
}

export interface NativeHttpOptions {
  method: string;
  url: string;
  headers?: Record<string, string>;
  /** 小请求体（JSON） */
  body?: string;
  /** 大请求体：缓存目录相对路径（原生流式读取后上传） */
  bodyFilePath?: string;
  /** 响应体是否落盘（大响应）：true 时成功响应只返回 filePath，不返回 body */
  toFile?: boolean;
  timeoutMs?: number;
}

export interface NativeHttpResult {
  /** 0 = 根本没发出去（看 error） */
  status: number;
  headers?: Record<string, string>;
  body?: string;
  filePath?: string;
  bytes?: number;
  error?: string;
}

interface SyncServerPlugin {
  start(options: { port?: number }): Promise<{ port: number }>;
  stop(): Promise<void>;
  status(): Promise<{ running: boolean; port: number; active?: number }>;
  lanIps(): Promise<{ ips: string[] }>;
  respond(options: {
    requestId: string;
    status: number;
    headers?: Record<string, string>;
    body?: string;
  }): Promise<{ ok: boolean }>;
  respondFile(options: {
    requestId: string;
    status: number;
    headers?: Record<string, string>;
    filePath: string;
  }): Promise<{ ok: boolean }>;
  httpRequest(options: NativeHttpOptions): Promise<NativeHttpResult>;
  addListener(
    event: 'syncRequest',
    listener: (event: RawSyncRequest) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const SyncServer = registerPlugin<SyncServerPlugin>('SyncServer');

let listenerHandle: { remove: () => Promise<void> } | null = null;
/** 实际监听端口（0 = 没跑） */
let activePort = 0;

export function hasNativeSyncServer(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('SyncServer');
}

/* ============================================================
 *  缓存文件（Directory.Cache 下的 sync-tmp/）
 * ============================================================ */

function newCachePath(kind: 'export' | 'push' | 'resp'): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${SYNC_CACHE_DIR}/${kind}-${Date.now()}-${rand}.zip`;
}

export async function writeCacheFileBase64(relPath: string, base64: string): Promise<void> {
  await Filesystem.writeFile({
    path: relPath,
    data: base64,
    directory: Directory.Cache,
    recursive: true,
  });
}

export async function readCacheFileBase64(relPath: string): Promise<string> {
  const res = await Filesystem.readFile({ path: relPath, directory: Directory.Cache });
  const data = res.data;
  if (typeof data === 'string') return data;
  return await blobToBase64(data);
}

export async function deleteCacheFile(relPath: string): Promise<void> {
  try {
    await Filesystem.deleteFile({ path: relPath, directory: Directory.Cache });
  } catch {
    /* 已删 / 不存在都无所谓 */
  }
}

/* ============================================================
 *  设备身份（与 backupService 的本地键完全一致）
 * ============================================================ */

function hashStr(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h) + s.charCodeAt(i);
    h = h & h;
  }
  return Math.abs(h).toString(36);
}

function getDeviceId(): string {
  const KEY = 'yiyan_device_id';
  let id = localStorage.getItem(KEY);
  if (!id) {
    const random = `${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    id = hashStr(random).slice(0, 8);
    localStorage.setItem(KEY, id);
  }
  return id;
}

function getDeviceName(): string {
  const KEY = 'yiyan_device_name';
  let name = localStorage.getItem(KEY);
  if (!name) {
    const ua = navigator.userAgent;
    if (/android/i.test(ua)) name = 'Android 设备';
    else if (/iphone|ipad|ipod/i.test(ua)) name = 'iOS 设备';
    else name = 'Web 设备';
    localStorage.setItem(KEY, name);
  }
  return name;
}

/* ============================================================
 *  服务端密钥 lastUsedAt 回写（30 秒节流，冲刷前重读 keys）
 * ============================================================ */

const LAST_USED_FLUSH_MS = 30_000;
const pendingLastUsed = new Map<string, number>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function markSyncKeyUsed(key: string): void {
  pendingLastUsed.set(key, Date.now());
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushSyncKeyUsage();
  }, LAST_USED_FLUSH_MS);
}

function flushSyncKeyUsage(): void {
  if (pendingLastUsed.size === 0) return;
  const snapshot = new Map(pendingLastUsed);
  pendingLastUsed.clear();

  const store = useSettingsStore.getState();
  const config = store.settings.sync;
  const keys = config?.keys;
  if (config === undefined || keys === undefined || keys.length === 0) return;

  let changed = false;
  const nextKeys = keys.map(entry => {
    const at = snapshot.get(entry.key);
    if (at === undefined || (entry.lastUsedAt !== undefined && entry.lastUsedAt >= at)) return entry;
    changed = true;
    return { ...entry, lastUsedAt: at };
  });
  if (!changed) return;
  // 重新走 store 的 sanitize：只改目标条目，别覆盖面板刚改的列表
  store.updateSyncConfig({ keys: nextKeys });
}

/* ============================================================
 *  服务端 deps
 * ============================================================ */

async function collectPartsSummary(): Promise<SyncPartSummary[]> {
  const [{ getDatabase }, { getTodoDatabase }, { loadChatSessions }, assets] = await Promise.all([
    import('./database'),
    import('./todoDatabase'),
    import('./chatSessionService'),
    import('./backupAssets'),
  ]);
  const db = await getDatabase();
  const todoDb = await getTodoDatabase();
  const [entries, todos, sessions, attachments, workFiles, memoRows] = await Promise.all([
    db.getAllEntries(),
    todoDb.getAllTodos({ includeDeleted: true }),
    loadChatSessions(),
    db.getAllAttachments(),
    assets.listDirRecursive('works'),
    assets.listMemoImages(),
  ]);
  let localCount = 0;
  for (const k of assets.LOCAL_DATA_KEYS) {
    try {
      if (localStorage.getItem(k) !== null) localCount++;
    } catch {
      /* 读不到就跳过 */
    }
  }
  return [
    { id: 'entries', count: entries.length },
    { id: 'todos', count: todos.length },
    { id: 'chat', count: sessions.length },
    { id: 'attachments', count: attachments.length },
    { id: 'works', count: workFiles.length },
    { id: 'localData', count: localCount + memoRows.length },
  ];
}

function currentDeps(): SyncDeps {
  return {
    getKeys: () => activeSyncKeys(useSettingsStore.getState().settings.sync),
    onKeyUsed: (key) => markSyncKeyUsed(key),
    getDeviceInfo: () => ({
      deviceId: getDeviceId(),
      deviceName: getDeviceName(),
      appVersion: APP_VERSION,
    }),
    getPartsSummary: collectPartsSummary,
    exportPartsToFile: async (parts: SyncPartId[]) => {
      const { buildSyncZipParts } = await import('./backupService');
      const { base64, filename, bytes } = await buildSyncZipParts(parts);
      const cachePath = newCachePath('export');
      await writeCacheFileBase64(cachePath, base64);
      return { cachePath, filename, bytes };
    },
    importFromFile: async (cachePath: string) => {
      const { restoreFromBase64Zip } = await import('./backupService');
      const { refreshStoresAfterImport } = await import('./syncAfterImport');
      const base64 = await readCacheFileBase64(cachePath);
      const result = await restoreFromBase64Zip(base64);
      // 对方推来的数据已落库；刷新前台 store，切回页面即可看到
      await refreshStoresAfterImport();
      return result;
    },
    cleanupCacheFile: deleteCacheFile,
    getPort: () => (activePort > 0 ? activePort : undefined),
  };
}

/* ============================================================
 *  请求处理 & 写回
 * ============================================================ */

async function writeBack(requestId: string, result: SyncResult): Promise<void> {
  if (result.bodyFile !== undefined) {
    const { cachePath } = result.bodyFile;
    try {
      await SyncServer.respondFile({
        requestId,
        status: result.status,
        headers: result.headers,
        filePath: cachePath,
      });
    } catch {
      /* 对端已断开 / 连接已收摊，缓存文件照样删 */
    } finally {
      await deleteCacheFile(cachePath);
    }
    return;
  }
  await SyncServer.respond({
    requestId,
    status: result.status,
    headers: result.headers,
    body: result.body ?? '',
  }).catch(() => undefined);
}

async function onSyncRequest(raw: RawSyncRequest): Promise<void> {
  let result: SyncResult;
  try {
    result = await handleSyncRequest(
      {
        requestId: raw.requestId,
        method: raw.method,
        path: raw.path,
        query: raw.query ?? '',
        headers: raw.headers ?? {},
        bodyFilePath: raw.bodyFilePath,
        bodyBytes: raw.bodyBytes,
        remoteIp: raw.remoteIp,
      },
      currentDeps(),
    );
  } catch (err) {
    result = {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        ok: false,
        error: 'internal_error',
        message: err instanceof Error ? err.message : String(err),
      }),
    };
  }
  await writeBack(raw.requestId, result);
}

async function ensureListener(): Promise<void> {
  if (listenerHandle !== null) return;
  listenerHandle = await SyncServer.addListener('syncRequest', (event) => {
    // 不 await：HTTP 层并发，一个慢导入不该堵住别的握手
    void onSyncRequest(event);
  });
}

/* ============================================================
 *  对外 API
 * ============================================================ */

/** 起服务端（幂等由原生负责：重复 start 会先清掉旧监听） */
export async function startSyncServer(port: number = SYNC_DEFAULT_PORT): Promise<{ port: number }> {
  if (!hasNativeSyncServer()) {
    throw new Error('设备互通服务只在手机端可用（浏览器预览没有原生服务）');
  }
  await ensureListener();
  const result = await SyncServer.start({ port });
  activePort = result.port;
  return result;
}

export async function stopSyncServer(): Promise<void> {
  if (!hasNativeSyncServer()) return;
  await SyncServer.stop().catch(() => undefined);
  activePort = 0;
}

export async function getSyncServerStatus(): Promise<{ running: boolean; port: number; active?: number }> {
  if (!hasNativeSyncServer()) return { running: false, port: 0 };
  try {
    const next = await SyncServer.status();
    activePort = next.running ? next.port : 0;
    return next;
  } catch {
    return { running: false, port: 0 };
  }
}

/** 取本机局域网 IPv4（原生枚举网卡，不依赖 STUN / WebRTC） */
export async function getLanIps(): Promise<string[]> {
  if (!hasNativeSyncServer()) return [];
  try {
    const res = await SyncServer.lanIps();
    return Array.isArray(res.ips) ? res.ips : [];
  } catch {
    return [];
  }
}

/** 客户端原生 HTTP 请求（绕过 WebView 的 mixed-content / cleartext 限制） */
export async function nativeHttpRequest(options: NativeHttpOptions): Promise<NativeHttpResult> {
  if (!hasNativeSyncServer()) {
    return { status: 0, error: '当前平台不支持原生网络请求（设备互通仅手机端可用）' };
  }
  try {
    return await SyncServer.httpRequest(options);
  } catch (err) {
    return { status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
