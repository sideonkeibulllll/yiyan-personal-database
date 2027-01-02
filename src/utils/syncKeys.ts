/**
 * 设备互通 · 配置与密钥管理（v7.7.0）
 *
 * 「服务器-客户端」模型下有两类秘密：
 *  - 服务端 `keys[]`：其他设备连接本机时要带的访问密钥
 *  - 客户端 `servers[]`：本机连接其他设备时保存的地址 + 对方密钥
 *
 * 本文件是同步配置的唯一清洗 / 脱敏口径，和 localApiKeys.ts 同一套规矩：
 *  - `settingsStore` 读盘 / 云恢复 / 手改 localStorage 时清洗
 *  - `SyncPanel` 列表增删改查
 *  - `backupService` 备份前脱敏（密钥明文不进备份文件）
 *
 * ⚠️ 必须保持纯函数 + 零依赖（只碰 types），否则 settingsStore 引它会成环。
 */
import {
  generateSyncKey,
  SYNC_DEFAULT_PORT,
  type SyncConfig,
  type SyncKeyEntry,
  type SyncServerEntry,
} from '@/types';

/** 最多允许几条服务端密钥 */
export const SYNC_KEY_MAX = 20;
/** 最多保存几台对端设备 */
export const SYNC_SERVER_MAX = 30;
/** 备注名 / 设备名上限 */
const NAME_MAX = 32;
/** 主机名 / IP 上限 */
const HOST_MAX = 253;

function randomId(prefix: string): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj !== undefined && typeof cryptoObj.randomUUID === 'function') {
    return `${prefix}_${cryptoObj.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  return `${prefix}_${Math.random().toString(16).slice(2, 14)}`;
}

function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, NAME_MAX);
}

/* ============================================================
 *  服务端密钥
 * ============================================================ */

/** 新建一条服务端访问密钥（默认启用） */
export function newSyncKeyEntry(name?: string): SyncKeyEntry {
  return {
    id: randomId('ks'),
    name: normalizeName(name),
    key: generateSyncKey(),
    enabled: true,
    createdAt: Date.now(),
  };
}

/** 掩码显示：`sk_sync_…a1b2` */
export function maskSyncKey(key: string): string {
  const text = key.trim();
  if (text.length === 0) return '';
  const tail = text.slice(-4);
  const head = text.startsWith('sk_sync_') ? 'sk_sync_' : '';
  return `${head}…${tail}`;
}

function sanitizeKeyEntry(raw: unknown, seen: Set<string>): SyncKeyEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const key = typeof r.key === 'string' ? r.key.trim() : '';
  // key 为空必须丢：备份里是脱敏版本（key 被抹成空串），留着就是一条永远 401 的幽灵
  if (key.length === 0 || key.length > 200) return null;
  if (seen.has(key)) return null;
  seen.add(key);

  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) && r.createdAt > 0
    ? Math.round(r.createdAt)
    : Date.now();
  const lastUsedAt = typeof r.lastUsedAt === 'number' && Number.isFinite(r.lastUsedAt) && r.lastUsedAt > 0
    ? Math.round(r.lastUsedAt)
    : undefined;

  const entry: SyncKeyEntry = {
    id: typeof r.id === 'string' && r.id.length > 0 ? r.id.slice(0, 40) : randomId('ks'),
    name: normalizeName(r.name),
    key,
    enabled: r.enabled !== false,
    createdAt,
  };
  if (lastUsedAt !== undefined) entry.lastUsedAt = lastUsedAt;
  return entry;
}

export function sanitizeSyncKeys(raw: unknown): SyncKeyEntry[] {
  if (!Array.isArray(raw)) return [];
  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();
  const result: SyncKeyEntry[] = [];
  for (const item of raw) {
    const entry = sanitizeKeyEntry(item, seenKeys);
    if (entry === null) continue;
    if (seenIds.has(entry.id)) entry.id = randomId('ks');
    seenIds.add(entry.id);
    result.push(entry);
    if (result.length >= SYNC_KEY_MAX) break;
  }
  return result;
}

/** 取所有**启用中**的密钥明文（服务端鉴权用；停用的不参与比对） */
export function activeSyncKeys(config: SyncConfig | undefined): string[] {
  if (config === undefined) return [];
  return (config.keys ?? []).filter(entry => entry.enabled).map(entry => entry.key);
}

/**
 * 保证至少**存在**一条密钥，否则补一条。
 *
 * 同 localApiKeys 的约定：判断依据是「一条都没有」而不是「一条启用的都没有」——
 * 把密钥全部停用是主人主动自锁，不能自动补一把把锁撬开。
 */
export function ensureSyncKey(config: SyncConfig): { config: SyncConfig; added: SyncKeyEntry | null } {
  if ((config.keys ?? []).length > 0) return { config, added: null };
  const entry = newSyncKeyEntry('默认密钥');
  return { config: { ...config, keys: [entry] }, added: entry };
}

/* ============================================================
 *  客户端对端设备
 * ============================================================ */

/**
 * 清洗用户输入的主机：去空白、去协议前缀、去路径、去 `:端口`、去 IPv6 方括号。
 * 例：`http://192.168.1.5:4128/` → `192.168.1.5`
 */
export function normalizeSyncHost(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let host = raw.trim();
  host = host.replace(/^https?:\/\//i, '');
  host = host.replace(/\/.*$/, '');
  // IPv6 字面量：[fe80::1]:4128 → fe80::1
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end > 0) host = host.slice(1, end);
  } else {
    // 只有单个冒号时才当作 host:port 拆（多个冒号是 IPv6，不拆）
    const first = host.indexOf(':');
    if (first > 0 && host.indexOf(':', first + 1) === -1) host = host.slice(0, first);
  }
  host = host.trim();
  if (host.length === 0 || host.length > HOST_MAX) return '';
  // 允许 IPv4 / IPv6 / 主机名（localhost、mDNS 名等）
  if (!/^[A-Za-z0-9._:%\-]+$/.test(host)) return '';
  return host;
}

/** 清洗用户输入的端口；非法返回 SYNC_DEFAULT_PORT */
export function normalizeSyncPort(raw: unknown): number {
  const n = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? Number(raw.trim())
      : NaN;
  if (!Number.isFinite(n)) return SYNC_DEFAULT_PORT;
  const port = Math.round(n);
  return port >= 1024 && port <= 65535 ? port : SYNC_DEFAULT_PORT;
}

function sanitizeServerEntry(raw: unknown): SyncServerEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const host = normalizeSyncHost(r.host);
  if (host.length === 0) return null;
  const key = typeof r.key === 'string' ? r.key.trim() : '';
  // 客户端密钥为空 = 连不上，也没法脱敏恢复（跨机恢复时会被 restoreSyncKeys 丢掉）
  if (key.length === 0 || key.length > 200) return null;
  const addedAt = typeof r.addedAt === 'number' && Number.isFinite(r.addedAt) && r.addedAt > 0
    ? Math.round(r.addedAt)
    : Date.now();
  const lastSeenAt = typeof r.lastSeenAt === 'number' && Number.isFinite(r.lastSeenAt) && r.lastSeenAt > 0
    ? Math.round(r.lastSeenAt)
    : undefined;
  const entry: SyncServerEntry = {
    id: typeof r.id === 'string' && r.id.length > 0 ? r.id.slice(0, 40) : randomId('sv'),
    name: normalizeName(r.name),
    host,
    port: normalizeSyncPort(r.port),
    key,
    addedAt,
  };
  if (lastSeenAt !== undefined) entry.lastSeenAt = lastSeenAt;
  return entry;
}

export function sanitizeSyncServers(raw: unknown): SyncServerEntry[] {
  if (!Array.isArray(raw)) return [];
  const seenAddr = new Set<string>();
  const seenIds = new Set<string>();
  const result: SyncServerEntry[] = [];
  for (const item of raw) {
    const entry = sanitizeServerEntry(item);
    if (entry === null) continue;
    // 同一个 host:port 只留一条（同一台设备连两次没有意义）
    const addrKey = `${entry.host.toLowerCase()}:${entry.port}`;
    if (seenAddr.has(addrKey)) continue;
    seenAddr.add(addrKey);
    if (seenIds.has(entry.id)) entry.id = randomId('sv');
    seenIds.add(entry.id);
    result.push(entry);
    if (result.length >= SYNC_SERVER_MAX) break;
  }
  return result;
}

/* ============================================================
 *  整块配置清洗 / 脱敏
 * ============================================================ */

/** 清洗整个 sync 配置；输入缺失/损坏时给默认值（永远返回一个可用对象） */
export function sanitizeSyncConfig(raw: unknown): SyncConfig {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const config: SyncConfig = {
    enabled: r.enabled === true,
    port: normalizeSyncPort(r.port),
  };
  const keys = sanitizeSyncKeys(r.keys);
  if (keys.length > 0) config.keys = keys;
  const servers = sanitizeSyncServers(r.servers);
  if (servers.length > 0) config.servers = servers;
  return config;
}

/**
 * 备份脱敏：把服务端密钥与所有对端设备的密钥明文抹掉，只留「有哪些、叫什么、开没开、地址」。
 * 恢复时 {@link restoreSyncKeys} 会把本机的真密钥塞回去。
 */
export function redactSyncKeysForBackup<T extends { sync?: SyncConfig }>(settings: T): T {
  const sync = settings.sync;
  if (sync === undefined) return settings;
  const hasKeys = (sync.keys?.length ?? 0) > 0;
  const hasServers = (sync.servers?.length ?? 0) > 0;
  if (!hasKeys && !hasServers) return settings;
  return {
    ...settings,
    sync: {
      ...sync,
      ...(hasKeys ? { keys: sync.keys!.map(entry => ({ ...entry, key: '' })) } : {}),
      ...(hasServers ? { servers: sync.servers!.map(entry => ({ ...entry, key: '' })) } : {}),
    },
  };
}

/**
 * 恢复时把**本机**的真密钥塞回备份带回来的配置。
 *
 * 语义同 localApiKeys：
 *  - 服务端密钥：备份负责「有哪些、开没开、叫什么」，本机负责「值是什么」
 *  - 对端设备：按 id 找本机同一条目拿回密钥；找不到（换机恢复）就丢掉这条
 *    —— 旧机器的对端密钥不该跟着备份复活，重新填一次更安全
 */
export function restoreSyncKeys(
  incoming: { sync?: SyncConfig },
  current: SyncConfig | undefined,
): void {
  const sync = incoming.sync;
  if (sync === undefined) return;

  const currentKeys = current?.keys;
  if (currentKeys === undefined || currentKeys.length === 0) {
    delete sync.keys;
  } else {
    sync.keys = currentKeys;
  }

  const currentServers = current?.servers ?? [];
  if (currentServers.length === 0 || !Array.isArray(sync.servers)) {
    delete sync.servers;
    return;
  }
  const byId = new Map(currentServers.map(s => [s.id, s] as const));
  const restored: SyncServerEntry[] = [];
  for (const s of sync.servers) {
    const mine = byId.get(s.id);
    if (mine === undefined) continue;
    restored.push({ ...s, key: mine.key });
  }
  if (restored.length === 0) delete sync.servers;
  else sync.servers = restored;
}
