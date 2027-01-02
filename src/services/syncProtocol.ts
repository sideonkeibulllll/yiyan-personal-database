/**
 * 设备互通 · 协议层（v7.7.0，纯逻辑、零 Capacitor / React 依赖）
 *
 * 模型与「本地 AI 端点」完全一致：
 *   对端客户端 ──HTTP──> 本文件（路由 + 鉴权）──> 宿主注入的 deps（打包 / 恢复 / 状态）
 *
 * 路由（全部需要访问密钥：`X-Sync-Key: <key>` 或 `Authorization: Bearer <key>`）：
 *  - `GET  /sync/info`             握手：应用标识、设备名、版本
 *  - `GET  /sync/parts`            对方有哪些内容、各有多少
 *  - `GET  /sync/export?parts=a,b` 按勾选内容打 zip 返回（二进制文件流）
 *  - `POST /sync/import?parts=a,b` 接收对方 zip（请求体）并合并导入
 *  - `OPTIONS *`                   预检（免鉴权，给调试 / 插件用）
 *
 * ⚠️ 真正的网络收发在原生 `SyncHttpServerCore.kt`；
 *    本文件不碰文件系统，文件都由 deps 以「缓存目录相对路径」交接，方便脱离安卓单测。
 */
import type { RestoreResult } from './backupTypes';
import type { SyncPartId } from './syncParts';
import { parseSyncPartsQuery, SYNC_PARTS } from './syncParts';

export interface SyncRequest {
  requestId: string;
  method: string;
  /** 已解码的路径（不含 query） */
  path: string;
  /** 原始 query 串（不含 `?`） */
  query: string;
  headers: Record<string, string>;
  /** 请求体已由原生写到缓存目录的哪个相对路径（无请求体时为空） */
  bodyFilePath?: string;
  /** 请求体字节数（无请求体为 0） */
  bodyBytes?: number;
  remoteIp?: string;
}

export interface SyncResult {
  status: number;
  headers: Record<string, string>;
  /** 一次性文本响应（JSON） */
  body?: string;
  /** 一次性文件响应：相对缓存目录的路径（native 读文件按字节流回写） */
  bodyFile?: { cachePath: string };
}

export interface SyncDeviceInfo {
  deviceId: string;
  deviceName: string;
  appVersion: string;
}

export interface SyncPartSummary {
  id: SyncPartId;
  count: number;
}

export interface SyncDeps {
  /** 当前启用中的访问密钥明文；空数组 = 服务端自锁，一律 401 */
  getKeys: () => string[];
  /** 某个密钥通过鉴权时回调（宿主自行节流落盘 lastUsedAt） */
  onKeyUsed?: (key: string) => void;
  getDeviceInfo: () => SyncDeviceInfo;
  /** 各内容类别的本地数量（`/sync/parts` 用） */
  getPartsSummary: () => Promise<SyncPartSummary[]>;
  /** 按勾选内容打包 zip 并写到缓存目录 → 返回缓存相对路径、文件名、字节数 */
  exportPartsToFile: (parts: SyncPartId[]) => Promise<{ cachePath: string; filename: string; bytes: number }>;
  /** 读取缓存目录里的 zip 文件并合并导入 */
  importFromFile: (cachePath: string) => Promise<RestoreResult>;
  /** 清理缓存文件（best-effort） */
  cleanupCacheFile: (cachePath: string) => Promise<void>;
  /** 监听端口（握手信息里带上，方便客户端确认；不传则省略） */
  getPort?: () => number | undefined;
}

export const SYNC_APP_ID = 'yiyan-memorydb';
export const SYNC_PROTOCOL_VERSION = 1;
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function lowerHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

function parseQuery(query: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!query) return out;
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
    const rawVal = eq >= 0 ? pair.slice(eq + 1) : '';
    try {
      out[decodeURIComponent(rawKey)] = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch {
      out[rawKey] = rawVal;
    }
  }
  return out;
}

/** 从请求头里读客户端带来的密钥（X-Sync-Key 优先，兼容 Authorization: Bearer） */
export function readProvidedKey(headers: Record<string, string>): string {
  const h = lowerHeaders(headers);
  const direct = (h['x-sync-key'] ?? '').trim();
  if (direct.length > 0) return direct;
  const auth = (h['authorization'] ?? '').trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  return '';
}

/** 定长比较，避免逐字符短路泄露密钥前缀（纯 JS，够用即可） */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function okJson(value: unknown, extraHeaders?: Record<string, string>): SyncResult {
  return { status: 200, headers: { ...JSON_HEADERS, ...extraHeaders }, body: JSON.stringify(value) };
}

function errorJson(status: number, error: string, message: string): SyncResult {
  return { status, headers: JSON_HEADERS, body: JSON.stringify({ ok: false, error, message }) };
}

/**
 * 处理一条同步 HTTP 请求。
 * 绝不 throw：任何内部异常都转成 500 JSON（直接断连接对客户端就只表现为「卡死」）。
 */
export async function handleSyncRequest(req: SyncRequest, deps: SyncDeps): Promise<SyncResult> {
  try {
    return await route(req, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorJson(500, 'internal_error', message);
  }
}

async function route(req: SyncRequest, deps: SyncDeps): Promise<SyncResult> {
  const method = req.method.toUpperCase();
  const path = req.path || '/';
  const headers = lowerHeaders(req.headers);

  // 预检：不需要鉴权，方便浏览器插件 / 调试工具探测
  if (method === 'OPTIONS') {
    return {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Sync-Key, Authorization',
      },
      body: '',
    };
  }

  // 未鉴权之前不暴露任何内容：除了 OPTIONS，所有路由都要密钥
  const keys = deps.getKeys();
  const provided = readProvidedKey(req.headers);
  if (keys.length === 0) {
    return errorJson(401, 'locked', '本机服务端没有启用中的访问密钥');
  }
  const matched = keys.find(k => safeEqual(k, provided));
  if (matched === undefined || provided.length === 0) {
    return errorJson(401, 'unauthorized', '访问密钥无效或已停用');
  }
  deps.onKeyUsed?.(matched);

  // ── GET /sync/info ──
  if (path === '/sync/info') {
    if (method !== 'GET') return errorJson(405, 'method_not_allowed', '请用 GET');
    const info = deps.getDeviceInfo();
    const port = deps.getPort?.();
    return okJson({
      ok: true,
      app: SYNC_APP_ID,
      protocol: SYNC_PROTOCOL_VERSION,
      name: 'yiyan-sync',
      deviceId: info.deviceId,
      deviceName: info.deviceName,
      appVersion: info.appVersion,
      ...(port !== undefined ? { port } : {}),
    });
  }

  // ── GET /sync/parts ──
  if (path === '/sync/parts') {
    if (method !== 'GET') return errorJson(405, 'method_not_allowed', '请用 GET');
    let summary: SyncPartSummary[] = [];
    try {
      summary = await deps.getPartsSummary();
    } catch (err) {
      // 某个数据库还没打开等情况不该让整个握手失败：数量按 0 报
      console.warn('[sync] 统计本地内容失败:', err);
    }
    const countById = new Map(summary.map(s => [s.id, s.count] as const));
    return okJson({
      ok: true,
      device: deps.getDeviceInfo().deviceName,
      parts: SYNC_PARTS.map(def => ({ ...def, count: countById.get(def.id) ?? 0 })),
    });
  }

  // ── GET /sync/export?parts=... ──
  if (path === '/sync/export') {
    if (method !== 'GET') return errorJson(405, 'method_not_allowed', '请用 GET');
    const q = parseQuery(req.query);
    const parts = parseSyncPartsQuery(q.parts);
    const file = await deps.exportPartsToFile(parts);
    return {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'X-Sync-Filename': file.filename,
        'X-Sync-Parts': parts.join(','),
        'X-Sync-Bytes': String(file.bytes),
        'X-Sync-Device': encodeURIComponent(deps.getDeviceInfo().deviceName),
      },
      bodyFile: { cachePath: file.cachePath },
    };
  }

  // ── POST /sync/import?parts=... ──
  if (path === '/sync/import') {
    if (method !== 'POST') return errorJson(405, 'method_not_allowed', '请用 POST');
    const q = parseQuery(req.query);
    const declaredParts = parseSyncPartsQuery(q.parts);
    const cachePath = req.bodyFilePath;
    if (!cachePath || (req.bodyBytes ?? 0) === 0) {
      return errorJson(400, 'empty_body', '请求体为空，需要 zip 数据');
    }
    try {
      const result = await deps.importFromFile(cachePath);
      return okJson({ ok: true, parts: declaredParts, result });
    } finally {
      await deps.cleanupCacheFile(cachePath).catch(() => undefined);
    }
  }

  return errorJson(404, 'not_found', `未知接口：${method} ${path}`);
}
