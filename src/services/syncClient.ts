/**
 * 设备互通 · 客户端（v7.7.0）
 *
 * 本 App 作为客户端去连别人的「设备互通服务端」：
 *   - 握手：`GET /sync/info`（校验密钥 + 确认对方是记忆库）
 *   - 看对方有什么：`GET /sync/parts`
 *   - 拉取：`GET /sync/export?parts=...` → 本地合并导入
 *   - 推送：本地按勾选打包 → `POST /sync/import?parts=...` → 对方合并导入
 *
 * 所有网络请求都走原生 `httpRequest`（HttpURLConnection），
 * 不在 WebView 里 fetch：页面 origin 是 https://localhost，明文 HTTP 会撞
 * mixed-content / cleartext 限制。大包走 Cache 目录里的临时文件，不跨桥塞 base64。
 */
import {
  deleteCacheFile,
  nativeHttpRequest,
  readCacheFileBase64,
  writeCacheFileBase64,
  type NativeHttpResult,
} from './syncServerNative';
import type { RestoreResult } from './backupTypes';
import type { SyncPartId } from './syncParts';

export interface SyncTarget {
  host: string;
  port: number;
  key: string;
}

export interface SyncServerInfo {
  deviceId: string;
  deviceName: string;
  appVersion: string;
  port?: number;
}

export interface RemoteSyncPart {
  id: SyncPartId;
  label: string;
  desc: string;
  count: number;
}

const CONNECT_TIMEOUT_MS = 8_000;
const TRANSFER_TIMEOUT_MS = 15 * 60_000;

function baseUrl(target: SyncTarget): string {
  // IPv6 字面量需要方括号
  const host = target.host.includes(':') && !target.host.startsWith('[')
    ? `[${target.host}]`
    : target.host;
  return `http://${host}:${target.port}`;
}

function parseJsonBody(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 把原生返回的失败响应翻译成人话 */
function describeFailure(res: NativeHttpResult, target: SyncTarget, fallback: string): Error {
  if (res.error !== undefined || res.status === 0) {
    return new Error(
      `连不上 ${target.host}:${target.port}（${res.error ?? '网络错误'}）· ` +
      '确认双方在同一局域网、对方已开启服务端，且地址端口正确',
    );
  }
  const json = parseJsonBody(res.body);
  const msg = typeof json?.message === 'string' ? json.message : '';
  if (res.status === 401) {
    return new Error(msg || '访问密钥无效或已停用');
  }
  if (res.status === 404) {
    return new Error('对方没有这个接口（可能不是记忆库的同步服务端，或版本太旧）');
  }
  return new Error(msg || `${fallback}（HTTP ${res.status}）`);
}

function authHeaders(key: string): Record<string, string> {
  return { 'X-Sync-Key': key, Accept: 'application/json' };
}

/** 握手：验证地址、密钥、对方身份 */
export async function probeSyncServer(target: SyncTarget): Promise<SyncServerInfo> {
  const res = await nativeHttpRequest({
    method: 'GET',
    url: `${baseUrl(target)}/sync/info`,
    headers: authHeaders(target.key),
    timeoutMs: CONNECT_TIMEOUT_MS,
  });
  if (res.status !== 200) throw describeFailure(res, target, '握手失败');
  const json = parseJsonBody(res.body);
  if (!json || json.app !== 'yiyan-memorydb') {
    throw new Error('对方不是记忆库的同步服务端（地址或端口填错了？）');
  }
  return {
    deviceId: typeof json.deviceId === 'string' ? json.deviceId : '',
    deviceName: typeof json.deviceName === 'string' ? json.deviceName : '未命名设备',
    appVersion: typeof json.appVersion === 'string' ? json.appVersion : '未知',
    port: typeof json.port === 'number' ? json.port : undefined,
  };
}

/** 查询对方各内容类别的数量（给同步内容勾选界面显示） */
export async function fetchSyncParts(target: SyncTarget): Promise<RemoteSyncPart[]> {
  const res = await nativeHttpRequest({
    method: 'GET',
    url: `${baseUrl(target)}/sync/parts`,
    headers: authHeaders(target.key),
    timeoutMs: CONNECT_TIMEOUT_MS,
  });
  if (res.status !== 200) throw describeFailure(res, target, '获取对方内容失败');
  const json = parseJsonBody(res.body);
  const parts = json?.parts;
  if (!Array.isArray(parts)) return [];
  const out: RemoteSyncPart[] = [];
  for (const item of parts) {
    if (typeof item !== 'object' || item === null) continue;
    const it = item as Record<string, unknown>;
    if (typeof it.id !== 'string') continue;
    out.push({
      id: it.id as SyncPartId,
      label: typeof it.label === 'string' ? it.label : it.id,
      desc: typeof it.desc === 'string' ? it.desc : '',
      count: typeof it.count === 'number' ? it.count : 0,
    });
  }
  return out;
}

/** 从对方拉取所选内容并导入本机（只合并，不覆盖） */
export async function pullFromServer(
  target: SyncTarget,
  parts: SyncPartId[],
): Promise<{ result: RestoreResult; bytes: number; filename: string }> {
  if (parts.length === 0) throw new Error('没有勾选任何同步内容');

  const res = await nativeHttpRequest({
    method: 'GET',
    url: `${baseUrl(target)}/sync/export?parts=${encodeURIComponent(parts.join(','))}`,
    headers: authHeaders(target.key),
    toFile: true,
    timeoutMs: TRANSFER_TIMEOUT_MS,
  });
  if (res.status !== 200 || res.filePath === undefined) {
    throw describeFailure(res, target, '拉取失败');
  }

  const cachePath = res.filePath;
  try {
    const base64 = await readCacheFileBase64(cachePath);
    const { restoreFromBase64Zip } = await import('./backupService');
    const { refreshStoresAfterImport } = await import('./syncAfterImport');
    const result = await restoreFromBase64Zip(base64);
    // 拉下来的数据已落库；刷新前台 store，切回页面即可看到
    await refreshStoresAfterImport();
    return {
      result,
      bytes: res.bytes ?? 0,
      filename: res.headers?.['x-sync-filename'] ?? 'sync.zip',
    };
  } finally {
    await deleteCacheFile(cachePath);
  }
}

/** 把本地所选内容推送给对方，由对方合并导入（只合并，不覆盖） */
export async function pushToServer(
  target: SyncTarget,
  parts: SyncPartId[],
): Promise<RestoreResult> {
  if (parts.length === 0) throw new Error('没有勾选任何同步内容');

  const { buildSyncZipParts } = await import('./backupService');
  const { base64, filename } = await buildSyncZipParts(parts);
  const cachePath = `sync-tmp/push-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zip`;
  await writeCacheFileBase64(cachePath, base64);

  try {
    const res = await nativeHttpRequest({
      method: 'POST',
      url: `${baseUrl(target)}/sync/import?parts=${encodeURIComponent(parts.join(','))}`,
      headers: {
        ...authHeaders(target.key),
        'Content-Type': 'application/zip',
        'X-Sync-Filename': encodeURIComponent(filename),
      },
      bodyFilePath: cachePath,
      timeoutMs: TRANSFER_TIMEOUT_MS,
    });
    if (res.status !== 200) throw describeFailure(res, target, '推送失败');
    const json = parseJsonBody(res.body);
    const result = json?.result as RestoreResult | undefined;
    if (!result) throw new Error('对方返回了无法识别的结果');
    return result;
  } finally {
    await deleteCacheFile(cachePath);
  }
}
