/**
 * 备份与恢复服务（v2 索引式架构）
 *
 * 核心思想：备份逻辑与备份文件分离
 * - 数据按内容哈希存入共享块池（backup-store/），相同内容只存一份
 * - 每次备份只生成一个轻量「清单」（backups/<type>_<date>.json），
 *   记录该快照引用了哪些块
 * - 删除某个备份 = 删除清单；没有任何清单引用的块会被垃圾回收
 *
 * 目录约定（Directory.Documents）：
 * - backups/            清单目录（新格式 .json；旧格式 .zip 兼容展示/恢复）
 * - backup-store/data/  数据块（单条 entry/todo/... 的 JSON，按 sha256 命名）
 * - backup-store/att/   附件缩略图块（jpg 二进制，按内容 sha256 命名）
 *
 * 旧版全量 zip 格式仍用于：导出到 Download、局域网同步发送、接收外部 zip 恢复
 */
import JSZip from 'jszip';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from './filesystemAdapter';
import { getDatabase } from './database';
import { getTodoDatabase } from './todoDatabase';
import { loadChatSessions } from './chatSessionService';
import { invalidateAllWorksCache } from './workLibrary';
import { redactLocalApiKeysForBackup, restoreLocalApiKeys } from '@/utils/localApiKeys';
import { redactSyncKeysForBackup, restoreSyncKeys } from '@/utils/syncKeys';
import { contentHash } from '@/features/datamanager/types';
import {
  LOCAL_DATA_KEYS,
  POST_RESTORE_CACHE_KEYS,
  WORK_MEDIA_MAX_BYTES,
  base64ByteLength,
  base64ToUtf8,
  blobToBase64,
  listDirRecursive,
  listMemoImages,
  readAllMemoImages,
  sha256Hex,
  sha256OfBase64,
  utf8ToBase64,
  writeAllMemoImages,
} from './backupAssets';
import type { BlobArea } from './backupAssets';
import type { SyncPartId } from './syncParts';
import type { Entry, Tag, Group, Link, Settings, Attachment, Todo, TodoTag, TodoTemplate, TodoTemplateItem } from '@/types';
import type {
  BackupManifest,
  BackupItem,
  BackupType,
  RestoreResult,
} from './backupTypes';

const BACKUP_DIR = 'backups';
const STORE_DATA_DIR = 'backup-store/data';
const STORE_ATT_DIR = 'backup-store/att';
/** v2.1：文件块池（works / 附件原图 / 聊天图片 / 备忘录图片，按内容哈希去重） */
const STORE_BLOB_DIR = 'backup-store/blob';
const APP_VERSION = '2.1.4';

/**
 * 文件大小上限 / localStorage 键清单 / 恢复后要清的缓存键
 * 统一放在 backupAssets.ts（云端备份也用同一套，避免两边漂移）。
 */

/** 索引式备份保留策略 */
const PRUNE_LIMIT: Record<BackupType, number> = { auto: 14, manual: 10 };

/** ============================================================
 *  基础工具
 *  ============================================================ */

/** 设备 ID 哈希（从 localStorage 取，没有则生成） */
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

/** 设备名称 */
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

/** 简单字符串哈希 */
function hashStr(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h) + s.charCodeAt(i);
    h = h & h;
  }
  return Math.abs(h).toString(36);
}

/** 格式化时间戳为文件名：20260723_162200 */
function formatTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * v2.1：清单文件名精确到毫秒。
 * 原来只到秒 —— 恢复前的自动备份若和刚创建的手动备份落在同一秒，
 * 空清单会把真实清单覆盖掉（实测会把备份清成空）。
 */
function formatTimestampMs(ts: number): string {
  return `${formatTimestamp(ts)}_${String(ts % 1000).padStart(3, '0')}`;
}

/** 确保目录存在 */
async function ensureDir(path: string, directory: Directory): Promise<void> {
  try {
    await Filesystem.mkdir({
      path,
      directory,
      recursive: true,
    });
  } catch {
    // 目录已存在或无权限，忽略
  }
}

/** 读取目录下所有文件 */
async function readDir(path: string, directory: Directory): Promise<{ name: string; uri: string; size: number }[]> {
  try {
    const result = await Filesystem.readdir({ path, directory });
    return result.files.map(f => ({
      name: f.name,
      uri: f.uri || '',
      size: f.size || 0,
    }));
  } catch {
    return [];
  }
}

/** 删除文件 */
async function deleteFile(path: string, directory: Directory): Promise<void> {
  try {
    await Filesystem.deleteFile({
      path,
      directory,
    });
  } catch {
    // 文件已不存在或无权限，忽略
  }
}

/** 稳定序列化：对象 key 排序，保证相同内容哈希一致 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    return '[' + value.map(v => stableStringify(v === undefined ? null : v)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

/** 并发批处理执行（限制并发数，避免一次性发起过多 I/O） */
async function runBatch<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = new Array(Math.min(limit, items.length || 1)).fill(0).map(async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** ============================================================
 *  索引式备份：清单与块
 *  ============================================================ */

/** 一条文件引用（v2.1）：按 sha 指向共享块池 */
interface BlobRef {
  area: BlobArea;
  /** 相对 Directory.Data 的路径（memo-images 例外：值是图片 id） */
  path: string;
  /** 内容 SHA-256（块池文件名） */
  sha: string;
  /** 原始字节数 */
  size: number;
}

/** 索引式清单（v2 备份格式；v2.1 增加文件块与 localStorage 快照） */
interface IndexedManifest {
  format: 'indexed';
  version: '2.0' | '2.1';
  timestamp: number;
  type: BackupType;
  deviceId: string;
  deviceName: string;
  appVersion: string;
  counts: {
    entries: number; tags: number; groups: number; links: number;
    todos: number; todoTags: number; templates: number;
    attachments: number; chatSessions: number;
    /** v2.1 */
    works?: number;
    workFiles?: number;
    chatImages?: number;
    memoImages?: number;
    blobBytes?: number;
    localDataKeys?: number;
    /** v7.0.0：新增/复用的文件块数 + 耗时 */
    newFileCount?: number;
    reusedFileCount?: number;
    durationMs?: number;
  };
  refs: {
    entries: string[];
    tags: string[];
    groups: string[];
    links: string[];
    settings: string | null;
    todos: string[];
    todoTags: string[];
    templates: string[];
    chatSessions: string[];
    attachments: string[];
    thumbs: string[];
    /** v2.1：文件块（老清单没有该字段，读时按空数组兜底） */
    blobs?: BlobRef[];
    /** v2.1：localStorage 业务数据快照块哈希 */
    localData?: string | null;
    /** v2.1：因超过大小上限被跳过的作品资源文件 */
    skipped?: { path: string; size: number }[];
  };
}

/** 清单文件名：auto_20260901_120000_123.json（v2.1 起带毫秒） */
function indexedFilename(type: BackupType, ts: number): string {
  return `${type}_${formatTimestampMs(ts)}.json`;
}

/** 解析清单文件名：{ type, yyyymmdd }，非清单返回 null（兼容 v2.0 无毫秒格式） */
function parseIndexedFilename(name: string): { type: BackupType; yyyymmdd: string; ts: number } | null {
  const m = /^(auto|manual)_(\d{8})_(\d{6})(?:_(\d{3}))?\.json$/.exec(name);
  if (!m) return null;
  const [, type, ymd, hms, ms] = m;
  const ts = new Date(
    Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8)),
    Number(hms.slice(0, 2)), Number(hms.slice(2, 4)), Number(hms.slice(4, 6)),
    Number(ms || 0),
  ).getTime();
  return { type: type as BackupType, yyyymmdd: ymd, ts };
}

/** 读取索引式清单 */
async function readIndexedManifest(filename: string): Promise<IndexedManifest> {
  const result = await Filesystem.readFile({
    path: `${BACKUP_DIR}/${filename}`,
    directory: Directory.Documents,
  });
  return JSON.parse(base64ToUtf8(result.data as string)) as IndexedManifest;
}

/** 索引式清单 → 兼容 UI 的 BackupManifest */
function indexedToCompatManifest(m: IndexedManifest): BackupManifest {
  return {
    version: m.version,
    timestamp: m.timestamp,
    type: m.type,
    deviceId: m.deviceId,
    deviceName: m.deviceName,
    entryCount: m.counts.entries,
    todoCount: m.counts.todos,
    tagCount: m.counts.tags,
    groupCount: m.counts.groups,
    appVersion: m.appVersion,
    chatSessionCount: m.counts.chatSessions,
    // v2.1 资产统计（老清单没有 → 0）
    workCount: m.counts.works ?? 0,
    fileCount: (m.refs.blobs ?? []).length,
    chatImageCount: m.counts.chatImages ?? 0,
    memoImageCount: m.counts.memoImages ?? 0,
    blobBytes: m.counts.blobBytes ?? 0,
    skippedFileCount: (m.refs.skipped ?? []).length,
    localDataKeys: m.counts.localDataKeys ?? 0,
    newFileCount: m.counts.newFileCount ?? 0,
    reusedFileCount: m.counts.reusedFileCount ?? 0,
    durationMs: m.counts.durationMs ?? 0,
  };
}

/** 读取块池现有块名集合（不含扩展名） */
async function listStoredChunks(): Promise<{ data: Set<string>; att: Set<string>; blob: Set<string> }> {
  const [dataFiles, attFiles, blobFiles] = await Promise.all([
    readDir(STORE_DATA_DIR, Directory.Documents),
    readDir(STORE_ATT_DIR, Directory.Documents),
    readDir(STORE_BLOB_DIR, Directory.Documents),
  ]);
  return {
    data: new Set(dataFiles.map(f => f.name.replace(/\.json$/, ''))),
    att: new Set(attFiles.map(f => f.name.replace(/\.jpg$/, ''))),
    blob: new Set(blobFiles.map(f => f.name)),
  };
}

/* ============ 文件指纹索引（v7.0.0） ============
 *
 * 为什么要它：
 * 备份本来就「只存一份块」（内容寻址），空间不会翻倍；慢的是一份备份都要
 * 把 works / chat-images / 附件原图 / 备忘录图 **全部从磁盘读出来再算一遍 sha256**
 * —— 903 个文件、66MB，一次 15 秒，而这 15 秒里真正变过的往往只有几条。
 *
 * 做法：`(path, size, mtime)` 三件套当指纹，指纹一致就直接沿用上次算出的 sha，
 * 连读盘都省掉；只有真变过的文件才读 + 算 + 写块。索引本身是一个小 JSON，
 * 放在 backup-store/ 下（不进清单、不进备份）。
 *
 * 失效策略：
 * - 任何字段对不上 → 重读重算（宁可多算一次，不可漏备份）
 * - 文件消失后，下一次备份会把它的条目从索引里剪掉（避免索引无限长）
 */
const FILE_INDEX_PATH = 'backup-store/file-index.json';

interface FileFingerprint {
  size: number;
  mtime: number;
  sha: string;
}

interface FileIndex {
  version: 1;
  files: Record<string, FileFingerprint>;
  memo: Record<string, { key: string; sha: string }>;
}

async function loadFileIndex(): Promise<FileIndex> {
  try {
    const res = await Filesystem.readFile({ path: FILE_INDEX_PATH, directory: Directory.Documents });
    const parsed = JSON.parse(base64ToUtf8(res.data as string)) as Partial<FileIndex>;
    return {
      version: 1,
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
      memo: parsed.memo && typeof parsed.memo === 'object' ? parsed.memo : {},
    };
  } catch {
    return { version: 1, files: {}, memo: {} };
  }
}

async function saveFileIndex(index: FileIndex): Promise<void> {
  try {
    await Filesystem.writeFile({
      path: FILE_INDEX_PATH,
      data: utf8ToBase64(JSON.stringify(index)),
      directory: Directory.Documents,
      recursive: true,
    });
  } catch {
    /* 索引写不进去只是下次慢一点，不影响备份正确性 */
  }
}

/** 取文件 stat（拿不到 size/mtime 就返回 null → 走保守的全读路径） */
async function statDataFile(path: string): Promise<{ size: number; mtime: number } | null> {
  try {
    const st = await Filesystem.stat({ path, directory: Directory.Data });
    const size = typeof st.size === 'number' ? st.size : 0;
    const mtime = typeof st.mtime === 'number' ? st.mtime : 0;
    if (size <= 0 || mtime <= 0) return null;
    return { size, mtime };
  } catch {
    return null;
  }
}

/**
 * 收集全部备份数据（批量查询，无 N+1）
 */
async function collectBackupData(): Promise<{
  entries: Entry[];
  tags: Tag[];
  groups: Group[];
  links: Link[];
  settings: Settings | null;
  allTodos: Todo[];
  allTodoTags: TodoTag[];
  templatesWithItems: { template: TodoTemplate; items: TodoTemplateItem[] }[];
  allAttachments: Attachment[];
  chatSessions: Awaited<ReturnType<typeof loadChatSessions>>;
}> {
  const db = await getDatabase();
  const todoDb = await getTodoDatabase();

  await (db as any).ensureConnection?.();
  await (todoDb as any).ensureConnection?.();

  const [entries, tags, groups, settings, allTodos, allTodoTags, allTemplates, allTemplateItems, allAttachments, chatSessions, links] = await Promise.all([
    db.getAllEntries(),
    db.getAllTags(),
    db.getAllGroups(),
    db.getSettings(),
    // v2.1：回收站里的待办也要备份（原来默认排除已删，恢复后回收站内容凭空消失）
    todoDb.getAllTodos({ includeDeleted: true }),
    todoDb.getAllTodoTags(),
    todoDb.getAllTemplates(),
    todoDb.getAllTemplateItems(),
    db.getAllAttachments(),
    loadChatSessions(),
    db.getAllLinks(),
  ]);

  // 模板与条目内存分组（代替逐模板查询）
  const itemsByTemplate = new Map<string, TodoTemplateItem[]>();
  for (const item of allTemplateItems) {
    const list = itemsByTemplate.get(item.templateId) || [];
    list.push(item);
    itemsByTemplate.set(item.templateId, list);
  }
  const templatesWithItems = allTemplates.map(t => ({ template: t, items: itemsByTemplate.get(t.id) || [] }));

  return { entries, tags, groups, links, settings, allTodos, allTodoTags, templatesWithItems, allAttachments, chatSessions };
}
/**
 * 创建索引式备份（v2 主路径）
 * 数据写入共享块池（去重），再生成轻量清单
 */
export async function createBackup(type: BackupType = 'manual'): Promise<BackupManifest> {
  const startedAt = Date.now();
  const ts = startedAt;
  const { entries, tags, groups, links, settings, allTodos, allTodoTags, templatesWithItems, allAttachments, chatSessions } = await collectBackupData();

  // 现有块集合（一次 readdir，避免重复写已有块）
  const stored = await listStoredChunks();
  const newChunks: string[] = [];

  /* v7.0.0：文件指纹索引 —— 没变过的文件不读盘、不算哈希 */
  const fileIndex = await loadFileIndex();
  const seenFileKeys = new Set<string>();
  const seenMemoIds = new Set<string>();
  let indexDirty = false;
  let newFileCount = 0;
  let reusedFileCount = 0;

  /** 写入一个数据块（已存在则跳过），返回块哈希 */
  const writeDataChunk = async (obj: unknown): Promise<string> => {
    const text = stableStringify(obj);
    const hash = sha256Hex(text);
    if (!stored.data.has(hash)) {
      await Filesystem.writeFile({
        path: `${STORE_DATA_DIR}/${hash}.json`,
        data: utf8ToBase64(text),
        directory: Directory.Documents,
        recursive: true,
      });
      stored.data.add(hash);
      newChunks.push(hash);
    }
    return hash;
  };

  /** 写入一个文件块（base64 原样存），返回 sha 与字节数 */
  const writeBlobChunk = async (base64: string): Promise<{ sha: string; size: number }> => {
    const sha = await sha256OfBase64(base64);
    const size = base64ByteLength(base64);
    if (!stored.blob.has(sha)) {
      await Filesystem.writeFile({
        path: `${STORE_BLOB_DIR}/${sha}`,
        data: base64,
        directory: Directory.Documents,
        recursive: true,
      });
      stored.blob.add(sha);
      newChunks.push(sha);
    }
    return { sha, size };
  };

  // === 文件块（v2.1）：作品库 / 附件原图 / 聊天图片 / 备忘录图片 ===
  const blobRefs: BlobRef[] = [];
  const skipped: { path: string; size: number }[] = [];
  let blobBytes = 0;

  /**
   * 纳入一个数据文件。
   *
   * `hint` 来自 readdir / stat 的 (size, mtime)：和索引里的指纹一致就直接沿用
   * 上次的 sha —— 不读盘、不哈希。对不上才走「读 → 算 → 写块」的完整路径。
   */
  const addBlobFile = async (
    area: BlobArea,
    dataPath: string,
    maxBytes?: number,
    hint?: { size: number; mtime: number } | null,
  ): Promise<void> => {
    const key = `${area}|${dataPath}`;
    seenFileKeys.add(key);

    if (hint && hint.size > 0 && hint.mtime > 0) {
      const cached = fileIndex.files[key];
      if (cached && cached.size === hint.size && cached.mtime === hint.mtime && cached.sha) {
        blobRefs.push({ area, path: dataPath, sha: cached.sha, size: hint.size });
        blobBytes += hint.size;
        reusedFileCount += 1;
        return;
      }
    }

    try {
      const res = await Filesystem.readFile({ path: dataPath, directory: Directory.Data });
      const base64 = res.data as string;
      const realBytes = base64ByteLength(base64);
      // readdir 拿不到大小（部分平台给 0）时，这里用真实字节数兜底判断上限
      if (maxBytes !== undefined && realBytes > maxBytes) {
        skipped.push({ path: dataPath, size: realBytes });
        return;
      }
      const { sha, size } = await writeBlobChunk(base64);
      blobRefs.push({ area, path: dataPath, sha, size });
      blobBytes += size;
      newFileCount += 1;
      fileIndex.files[key] = {
        size: hint?.size && hint.size > 0 ? hint.size : size,
        mtime: hint?.mtime ?? 0,
        sha,
      };
      indexDirty = true;
    } catch {
      // 文件读不出来（已被删 / 权限）→ 跳过，不阻断整个备份
    }
  };

  // 作品库：整棵目录树；单个超 5MB 的资源文件（wav/mp4 等）跳过并记录
  const workFiles = await listDirRecursive('works');
  const workNames = new Set<string>();
  await runBatch(workFiles, 4, async (wf) => {
    const rel = `works/${wf.rel}`;
    workNames.add(wf.rel.split('/')[0]);
    if (wf.size > WORK_MEDIA_MAX_BYTES) {
      skipped.push({ path: rel, size: wf.size });
      return;
    }
    await addBlobFile('works', rel, WORK_MEDIA_MAX_BYTES, { size: wf.size, mtime: wf.mtime });
  });

  // 附件原图（数据资产，不设大小限制）：先用 stat 拿指纹，能命中就不读
  await runBatch(allAttachments, 4, async (att) => {
    if (!att?.filePath) return;
    const hint = await statDataFile(att.filePath);
    await addBlobFile('attachments', att.filePath, undefined, hint);
  });

  // 聊天图片（整目录：覆盖历史残留文件，避免只认会话里引用的）
  const chatImgFiles = await listDirRecursive('chat-images');
  await runBatch(chatImgFiles, 4, async (cf) => {
    await addBlobFile('chat-images', `chat-images/${cf.rel}`, undefined, { size: cf.size, mtime: cf.mtime });
  });

  // 备忘录图片（IndexedDB → 文件块）
  // v7.0.0：按 id + createdAt 记指纹，没改过的图连 base64 都不转（转换是纯 CPU 活）
  const memoRows = await listMemoImages();
  for (const row of memoRows) {
    seenMemoIds.add(row.id);
    const key = String(row.createdAt ?? 0);
    const cached = fileIndex.memo[row.id];
    if (cached && cached.key === key && cached.sha) {
      const size = fileIndex.files[`memo-images|${row.id}`]?.size ?? 0;
      blobRefs.push({ area: 'memo-images', path: row.id, sha: cached.sha, size });
      blobBytes += size;
      reusedFileCount += 1;
      continue;
    }
    try {
      const base64 = await blobToBase64(row.blob);
      const { sha, size } = await writeBlobChunk(base64);
      blobRefs.push({ area: 'memo-images', path: row.id, sha, size });
      blobBytes += size;
      newFileCount += 1;
      fileIndex.memo[row.id] = { key, sha };
      fileIndex.files[`memo-images|${row.id}`] = { size, mtime: row.createdAt ?? 0, sha };
      indexDirty = true;
    } catch {
      /* 单张转换失败不影响其余 */
    }
  }

  // localStorage 业务数据（备忘录 / 转盘 / 怕了么 / AI 记忆）
  const localSnapshot: Record<string, string> = {};
  for (const k of LOCAL_DATA_KEYS) {
    try {
      const v = localStorage.getItem(k);
      if (v !== null) localSnapshot[k] = v;
    } catch {
      /* 隐私模式等读不到就跳过 */
    }
  }
  const localDataChunk = Object.keys(localSnapshot).length > 0
    ? await writeDataChunk(localSnapshot)
    : null;

  // === 附件元数据块（含缩略图哈希）+ 缩略图内容块 ===
  // v7.0.0：缩略图也走指纹索引 —— stat 一致就直接用上次的 hash，不读盘不算哈希
  const thumbHashes = await runBatch(allAttachments, 4, async (att) => {
    const key = `thumbs|${att.thumbPath}`;
    seenFileKeys.add(key);
    const hint = await statDataFile(att.thumbPath);
    if (hint) {
      const cached = fileIndex.files[key];
      if (cached && cached.size === hint.size && cached.mtime === hint.mtime && cached.sha) {
        reusedFileCount += 1;
        return cached.sha;
      }
    }
    try {
      const res = await Filesystem.readFile({ path: att.thumbPath, directory: Directory.Data });
      const thumbBase64 = res.data as string;
      const thumbHash = await sha256OfBase64(thumbBase64);
      if (!stored.att.has(thumbHash)) {
        await Filesystem.writeFile({
          path: `${STORE_ATT_DIR}/${thumbHash}.jpg`,
          data: thumbBase64,
          directory: Directory.Documents,
          recursive: true,
        });
        stored.att.add(thumbHash);
        newChunks.push(thumbHash);
      }
      fileIndex.files[key] = { size: hint?.size ?? base64ByteLength(thumbBase64), mtime: hint?.mtime ?? 0, sha: thumbHash };
      indexDirty = true;
      newFileCount += 1;
      return thumbHash;
    } catch {
      return null; // 缩略图缺失（可能已被删除），跳过
    }
  });

  const attachmentChunks: string[] = [];
  const thumbChunks: string[] = [];
  for (let i = 0; i < allAttachments.length; i++) {
    const att = allAttachments[i];
    const thumbHash = thumbHashes[i] ?? undefined;
    if (thumbHash) thumbChunks.push(thumbHash);
    // 元数据块（附 thumbHash，恢复时据此找回缩略图）
    const meta: Record<string, unknown> = {
      id: att.id, entryId: att.entryId, filePath: att.filePath, thumbPath: att.thumbPath,
      mimeType: att.mimeType, sortOrder: att.sortOrder, createdAt: att.createdAt,
    };
    if (thumbHash) meta.thumbHash = thumbHash;
    attachmentChunks.push(await writeDataChunk(meta));
  }

  // === 各类数据块 ===
  const entryChunks: string[] = [];
  for (const entry of entries) {
    const { attachments: _drop, ...rest } = entry;
    entryChunks.push(await writeDataChunk(rest));
  }
  const tagChunks: string[] = [];
  for (const tag of tags) tagChunks.push(await writeDataChunk(tag));
  const groupChunks: string[] = [];
  for (const group of groups) groupChunks.push(await writeDataChunk(group));
  const linkChunks: string[] = [];
  for (const link of links) linkChunks.push(await writeDataChunk(link));
  /**
   * v7.1.0：本地端点密钥**不进备份**。
   * 备份文件躺在 Documents 里，很容易被网盘同步出去；密钥是这台机器的凭据，不该跟着走。
   * 只抹 key 值，保留「有哪些客户端、开没开、叫什么」，恢复时由 restoreLocalApiKeys
   * 把本机的真密钥塞回去。
   */
  const settingsChunk = settings
    ? await writeDataChunk(redactSyncKeysForBackup(redactLocalApiKeysForBackup(settings)))
    : null;
  const todoChunks: string[] = [];
  for (const todo of allTodos) {
    const { tags: _dropTags, attachments: _dropAtts, ...rest } = todo;
    todoChunks.push(await writeDataChunk(rest));
  }
  const todoTagChunks: string[] = [];
  for (const tt of allTodoTags) todoTagChunks.push(await writeDataChunk(tt));
  const templateChunks: string[] = [];
  for (const twi of templatesWithItems) templateChunks.push(await writeDataChunk(twi));
  const chatChunks: string[] = [];
  for (const cs of chatSessions) chatChunks.push(await writeDataChunk(cs));

  // === 写清单 ===
  const manifest: IndexedManifest = {
    format: 'indexed',
    version: '2.1',
    timestamp: ts,
    type,
    deviceId: getDeviceId(),
    deviceName: getDeviceName(),
    appVersion: APP_VERSION,
    counts: {
      entries: entries.length, tags: tags.length, groups: groups.length, links: links.length,
      todos: allTodos.length, todoTags: allTodoTags.length, templates: templatesWithItems.length,
      attachments: allAttachments.length, chatSessions: chatSessions.length,
      works: workNames.size,
      workFiles: blobRefs.filter(b => b.area === 'works').length,
      chatImages: blobRefs.filter(b => b.area === 'chat-images').length,
      memoImages: blobRefs.filter(b => b.area === 'memo-images').length,
      blobBytes,
      localDataKeys: Object.keys(localSnapshot).length,
      newFileCount,
      reusedFileCount,
      durationMs: Date.now() - startedAt,
    },
    refs: {
      entries: entryChunks, tags: tagChunks, groups: groupChunks, links: linkChunks,
      settings: settingsChunk, todos: todoChunks, todoTags: todoTagChunks,
      templates: templateChunks, chatSessions: chatChunks,
      attachments: attachmentChunks, thumbs: thumbChunks,
      blobs: blobRefs,
      localData: localDataChunk,
      skipped,
    },
  };

  await ensureDir(BACKUP_DIR, Directory.Documents);
  await Filesystem.writeFile({
    path: `${BACKUP_DIR}/${indexedFilename(type, ts)}`,
    data: utf8ToBase64(JSON.stringify(manifest)),
    directory: Directory.Documents,
    recursive: true,
  });

  // 清理超限清单 + 回收孤儿块
  await pruneIndexedBackups(type);

  /* v7.0.0：剪掉已经不存在的文件的指纹，索引才不会越滚越长。
   * 只留本次真正扫到过的键（works / chat-images / attachments / thumbs / memo）。 */
  let prunedIndex = false;
  for (const key of Object.keys(fileIndex.files)) {
    if (!seenFileKeys.has(key) && !key.startsWith('memo-images|')) {
      delete fileIndex.files[key];
      prunedIndex = true;
    }
  }
  for (const key of Object.keys(fileIndex.files)) {
    if (key.startsWith('memo-images|') && !seenMemoIds.has(key.slice('memo-images|'.length))) {
      delete fileIndex.files[key];
      prunedIndex = true;
    }
  }
  for (const id of Object.keys(fileIndex.memo)) {
    if (!seenMemoIds.has(id)) {
      delete fileIndex.memo[id];
      prunedIndex = true;
    }
  }
  if (indexDirty || prunedIndex) await saveFileIndex(fileIndex);

  return indexedToCompatManifest(manifest);
}

/** 清理超限的索引式备份（按文件名时间戳，无需读文件内容） */
async function pruneIndexedBackups(type: BackupType): Promise<void> {
  const files = await readDir(BACKUP_DIR, Directory.Documents);
  const sameType = files
    .map(f => ({ name: f.name, parsed: parseIndexedFilename(f.name) }))
    .filter(x => x.parsed && x.parsed.type === type)
    .sort((a, b) => a.parsed!.ts - b.parsed!.ts);

  const limit = PRUNE_LIMIT[type];
  if (sameType.length > limit) {
    const toDelete = sameType.slice(0, sameType.length - limit);
    for (const item of toDelete) {
      await deleteFile(`${BACKUP_DIR}/${item.name}`, Directory.Documents);
    }
    await gcOrphanChunks();
  }
}

/** 垃圾回收：删除没有任何清单引用的块 */
export async function gcOrphanChunks(): Promise<number> {
  // 收集全部清单的引用
  const files = await readDir(BACKUP_DIR, Directory.Documents);
  const referenced = new Set<string>();
  const manifests = files.filter(f => f.name.endsWith('.json'));

  await runBatch(manifests, 4, async (f) => {
    try {
      const m = await readIndexedManifest(f.name);
      for (const list of [
        m.refs.entries, m.refs.tags, m.refs.groups, m.refs.links,
        m.refs.todos, m.refs.todoTags, m.refs.templates,
        m.refs.chatSessions, m.refs.attachments, m.refs.thumbs,
      ]) {
        for (const h of list) referenced.add(h);
      }
      if (m.refs.settings) referenced.add(m.refs.settings);
      // v2.1：文件块 + localStorage 快照块也要算引用，否则会被误回收
      if (m.refs.localData) referenced.add(m.refs.localData);
      for (const b of (m.refs.blobs ?? [])) referenced.add(b.sha);
    } catch {
      // 坏清单跳过（保守起见不清理其块）
    }
  });

  // 删除未引用块
  let removed = 0;
  const chunkDirs: { dir: string; strip: RegExp }[] = [
    { dir: STORE_DATA_DIR, strip: /\.json$/ },
    { dir: STORE_ATT_DIR, strip: /\.jpg$/ },
    // 文件块没有扩展名，直接用文件名作为哈希
    { dir: STORE_BLOB_DIR, strip: /(?:)/ },
  ];
  for (const { dir, strip } of chunkDirs) {
    const chunks = await readDir(dir, Directory.Documents);
    for (const c of chunks) {
      const hash = c.name.replace(strip, '');
      if (!referenced.has(hash)) {
        await deleteFile(`${dir}/${c.name}`, Directory.Documents);
        removed++;
      }
    }
  }
  return removed;
}

/** ============================================================
 *  备份列表 / 删除 / 自动备份判断
 *  ============================================================ */

/**
 * 列出所有备份（索引式 + 旧 zip 合并）
 * 索引式清单是小文件，读取很快；旧 zip 较慢但已不在启动路径
 */
export async function listBackups(): Promise<BackupItem[]> {
  await ensureDir(BACKUP_DIR, Directory.Documents);
  const files = await readDir(BACKUP_DIR, Directory.Documents);
  const items: BackupItem[] = [];

  // 索引式清单（快）
  const jsonFiles = files.filter(f => f.name.endsWith('.json'));
  const indexed = await runBatch(jsonFiles, 6, async (f): Promise<BackupItem | null> => {
    try {
      const m = await readIndexedManifest(f.name);
      return {
        filename: f.name,
        path: `${BACKUP_DIR}/${f.name}`,
        manifest: indexedToCompatManifest(m),
        size: f.size,
        format: 'indexed',
      };
    } catch {
      return null; // 无法解析的文件跳过
    }
  });
  for (const item of indexed) if (item) items.push(item);

  // 旧 zip 备份（兼容展示）
  const zipFiles = files.filter(f => f.name.endsWith('.zip'));
  const legacy = await runBatch(zipFiles, 3, async (f): Promise<BackupItem | null> => {
    try {
      const result = await Filesystem.readFile({
        path: `${BACKUP_DIR}/${f.name}`,
        directory: Directory.Documents,
      });
      const zipData = result.data as string;
      const zip = await JSZip.loadAsync(zipData, { base64: true });
      const manifestFile = zip.file('manifest.json');
      if (!manifestFile) return null;
      const manifest = JSON.parse(await manifestFile.async('string')) as BackupManifest;
      return {
        filename: f.name,
        path: `${BACKUP_DIR}/${f.name}`,
        manifest,
        size: f.size,
        format: 'zip',
      };
    } catch {
      return null;
    }
  });
  for (const item of legacy) if (item) items.push(item);

  // 按时间戳降序
  items.sort((a, b) => b.manifest.timestamp - a.manifest.timestamp);
  return items;
}

/**
 * 检查今天是否已自动备份
 * 只看清单文件名（auto_YYYYMMDD_*.json），不读任何文件内容 —— 启动零开销
 */
export async function shouldAutoBackup(): Promise<boolean> {
  const files = await readDir(BACKUP_DIR, Directory.Documents);
  const today = new Date();
  const pad = (n: number) => n.toString().padStart(2, '0');
  const ymd = `${today.getFullYear()}${pad(today.getMonth() + 1)}${pad(today.getDate())}`;

  return !files.some(f => {
    const parsed = parseIndexedFilename(f.name);
    return parsed !== null && parsed.type === 'auto' && parsed.yyyymmdd === ymd;
  });
}

/**
 * 删除指定备份
 * 索引式：删清单 + 垃圾回收（无人引用的块随之消失）
 * 旧 zip：直接删除文件
 */
export async function deleteBackup(filename: string): Promise<void> {
  if (filename.endsWith('.json')) {
    await deleteFile(`${BACKUP_DIR}/${filename}`, Directory.Documents);
    await gcOrphanChunks();
  } else {
    await deleteFile(`${BACKUP_DIR}/${filename}`, Directory.Documents);
  }
}

/** ============================================================
 *  恢复
 *  ============================================================ */

/**
 * 从备份恢复（自动分发索引式 / 旧 zip）
 * 恢复前自动创建当前数据的备份
 */
export async function restoreFromBackup(filename: string): Promise<RestoreResult> {
  // 1. 自动备份当前数据（v2.1：用 auto 类型，不挤占用户 10 份手动备份的配额）
  await createBackup('auto');

  if (filename.endsWith('.json')) {
    return await restoreFromIndexed(filename);
  }

  // 2. 旧 zip 路径
  const result = await Filesystem.readFile({
    path: `${BACKUP_DIR}/${filename}`,
    directory: Directory.Documents,
  });
  const zipData = result.data as string;
  const zip = await JSZip.loadAsync(zipData, { base64: true });

  // 3. 清空当前数据库并重新导入
  return await restoreFromZip(zip, true);
}

/**
 * 从索引式清单恢复（覆盖式，保留原始 id 保证块哈希稳定）
 */
async function restoreFromIndexed(filename: string): Promise<RestoreResult> {
  const result: RestoreResult = {
    entriesImported: 0, entriesSkipped: 0,
    todosImported: 0, todosSkipped: 0,
    tagsImported: 0, tagsSkipped: 0,
    groupsImported: 0, groupsSkipped: 0,
    errors: [],
  };

  const manifest = await readIndexedManifest(filename);
  const db = await getDatabase();
  const todoDb = await getTodoDatabase();

  // 并发读块
  const readChunk = async (hash: string): Promise<any | null> => {
    try {
      const res = await Filesystem.readFile({
        path: `${STORE_DATA_DIR}/${hash}.json`,
        directory: Directory.Documents,
      });
      return JSON.parse(base64ToUtf8(res.data as string));
    } catch {
      result.errors.push(`数据块缺失: ${hash.slice(0, 12)}...`);
      return null;
    }
  };

  const [entries, tags, groups, links, settings, todos, todoTags, templates, chatSessions, attachments] = await Promise.all([
    runBatch(manifest.refs.entries, 8, readChunk),
    runBatch(manifest.refs.tags, 8, readChunk),
    runBatch(manifest.refs.groups, 8, readChunk),
    runBatch(manifest.refs.links, 8, readChunk),
    manifest.refs.settings ? readChunk(manifest.refs.settings) : Promise.resolve(null),
    runBatch(manifest.refs.todos, 8, readChunk),
    runBatch(manifest.refs.todoTags, 8, readChunk),
    runBatch(manifest.refs.templates, 8, readChunk),
    runBatch(manifest.refs.chatSessions, 8, readChunk),
    runBatch(manifest.refs.attachments, 8, readChunk),
  ]);

  // === 清空现有数据（覆盖式） ===
  const existingEntries = await db.getAllEntries();
  for (const e of existingEntries) await db.deleteEntry(e.id);
  const existingTags = await db.getAllTags();
  for (const t of existingTags) await db.deleteTag(t.id);
  const existingGroups = await db.getAllGroups();
  for (const g of existingGroups) await db.deleteGroup(g.id);
  const existingLinks = await db.getAllLinks();
  for (const l of existingLinks) await db.deleteLink(l.id);
  const existingAttachments = await db.getAllAttachments();
  for (const a of existingAttachments) await db.deleteAttachment(a.id);
  await db.deleteAllChatSessions();

  const existingTodos = await todoDb.getAllTodos({ includeDeleted: true });
  for (const t of existingTodos) await todoDb.permanentDeleteTodo(t.id);
  const existingTodoTags = await todoDb.getAllTodoTags();
  for (const t of existingTodoTags) await todoDb.deleteTodoTag(t.id);
  const existingTemplates = await todoDb.getAllTemplates();
  for (const t of existingTemplates) await todoDb.deleteTemplate(t.id);

  // === 清空将被备份覆盖的文件区域（v2.1，覆盖式语义） ===
  // 只清「备份里确实有该类文件」的区域：
  // 老清单（v2.0）没有 blobs，一律不清，避免把现在的作品/原图删了却恢复不回来。
  const blobs = manifest.refs.blobs ?? [];
  const areasInBackup = new Set(blobs.map(b => b.area));
  for (const area of ['works', 'chat-images', 'attachments'] as const) {
    if (!areasInBackup.has(area)) continue;
    const areaFiles = await listDirRecursive(area);
    for (const f of areaFiles) {
      await deleteFile(`${area}/${f.rel}`, Directory.Data);
    }
    try {
      const fsAny = Filesystem as unknown as {
        rmdir?: (opts: { path: string; directory: Directory; recursive?: boolean }) => Promise<void>;
      };
      if (typeof fsAny.rmdir === 'function') {
        await fsAny.rmdir({ path: area, directory: Directory.Data, recursive: true });
      }
    } catch {
      /* 空目录留着不影响（列表会跳过空目录） */
    }
  }

  // === 导入标签（保留原 id） ===
  for (const tag of tags) {
    if (!tag) { result.tagsSkipped++; continue; }
    try {
      await db.createTag(tag.name, {
        id: tag.id,
        isSmart: tag.isSmart,
        searchCriteria: tag.searchCriteria,
      });
      result.tagsImported++;
    } catch (err) {
      result.errors.push(`标签导入失败 ${tag.name}: ${String(err)}`);
    }
  }

  // === 导入组（保留原 id） ===
  for (const group of groups) {
    if (!group) { result.groupsSkipped++; continue; }
    try {
      await db.createGroup(group.name, { id: group.id });
      result.groupsImported++;
    } catch (err) {
      result.errors.push(`组导入失败 ${group.name}: ${String(err)}`);
    }
  }

  // === 导入条目（保留原 id + 标签关联） ===
  for (const entry of entries) {
    if (!entry) { result.entriesSkipped++; continue; }
    try {
      await db.createEntry({
        id: entry.id,
        content: entry.content,
        source: entry.source,
        groupId: entry.groupId,
        supplement: entry.supplement,
        isStarred: entry.isStarred ?? false,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        lastUsedAt: entry.lastUsedAt,
        copyCount: entry.copyCount ?? 0,
      });
      if (Array.isArray(entry.tags)) {
        for (const tag of entry.tags) {
          if (tag?.id) await db.addTagToEntry(entry.id, tag.id);
        }
      }
      result.entriesImported++;
    } catch (err) {
      result.errors.push(`条目导入失败 ${entry.id}: ${String(err)}`);
    }
  }

  // === 导入链接（保留原 id） ===
  for (const link of links) {
    if (!link) continue;
    try {
      await db.createLink(link.sourceId, link.targetId, link.description, { id: link.id });
    } catch (err) {
      result.errors.push(`链接导入失败 ${link.id}: ${String(err)}`);
    }
  }

  // === 导入设置 ===
  if (settings) {
    try {
      // v7.1.0：备份里的密钥是脱敏的，本机现有的密钥必须保留（否则恢复完客户端全 401）
      const current = await db.getSettings().catch(() => null);
      restoreLocalApiKeys(settings as Settings, current?.ai?.localApi?.keys);
      restoreSyncKeys(settings as Settings, current?.sync);
      await db.saveSettings(settings as Settings);
    } catch (err) {
      result.errors.push(`设置导入失败: ${String(err)}`);
    }
  }

  // === 导入待办标签（保留原 id） ===
  for (const tt of todoTags) {
    if (!tt) continue;
    try {
      await todoDb.createTodoTag(tt.name, tt.color, { id: tt.id });
    } catch (err) {
      result.errors.push(`待办标签导入失败 ${tt.name}: ${String(err)}`);
    }
  }

  // === 导入待办（保留原 id + 标签关联） ===
  for (const todo of todos) {
    if (!todo) { result.todosSkipped++; continue; }
    try {
      await todoDb.createTodo({
        id: todo.id,
        title: todo.title,
        note: todo.note,
        status: todo.status || 'pending',
        startTime: todo.startTime,
        endTime: todo.endTime,
        isToday: todo.isToday ?? false,
        tagIds: todo.tagIds,
        createdAt: todo.createdAt,
        updatedAt: todo.updatedAt,
        completedAt: todo.completedAt,
        deletedAt: todo.deletedAt,
        folderDate: todo.folderDate,
      } as any);
      result.todosImported++;
    } catch (err) {
      result.errors.push(`待办导入失败 ${todo.title}: ${String(err)}`);
    }
  }

  // === 导入模板 + 条目（保留原 id） ===
  for (const twi of templates) {
    if (!twi?.template) continue;
    try {
      await todoDb.createTemplate(twi.template.name, { id: twi.template.id });
      // v3.5.0: 恢复「自动应用」周几规则（旧备份无该字段 → 跳过）
      if (twi.template.autoWeekdays) {
        await todoDb.updateTemplate(twi.template.id, { autoWeekdays: twi.template.autoWeekdays });
      }
      if (Array.isArray(twi.items)) {
        for (const item of twi.items) {
          await todoDb.addTemplateItem({
            id: item.id,
            templateId: twi.template.id,
            title: item.title,
            note: item.note,
            startTime: item.startTime,
            endTime: item.endTime,
            isToday: item.isToday,
            tagIds: item.tagIds,
            sortOrder: item.sortOrder,
          } as any);
        }
      }
    } catch (err) {
      result.errors.push(`模板导入失败 ${twi.template.name}: ${String(err)}`);
    }
  }

  // === 导入对话历史 ===
  if (chatSessions && Array.isArray(chatSessions)) {
    for (const session of chatSessions) {
      if (!session) continue;
      try {
        await db.saveChatSession({
          id: session.id,
          title: session.title || '未命名对话',
          messages: session.messages || [],
          // v2.1：补回摘要条数与思考设置（原来恢复后这三个字段静默丢失）
          messageCount: session.messageCount,
          createdAt: session.createdAt || Date.now(),
          updatedAt: session.updatedAt || Date.now(),
          model: session.model,
          mcpEnabledTools: session.mcpEnabledTools,
          mcpSearchResults: session.mcpSearchResults,
          thinkingEnabled: session.thinkingEnabled,
          thinkingEffort: session.thinkingEffort,
        });
        result.chatSessionsImported = (result.chatSessionsImported ?? 0) + 1;
      } catch (err) {
        result.errors.push(`对话恢复失败 id=${session.id}: ${String(err)}`);
      }
    }
  }

  // === 导入附件（写缩略图文件 + 元数据，保留原 id） ===
  for (const att of attachments) {
    if (!att) continue;
    try {
      // 从块池恢复缩略图
      if (att.thumbHash) {
        try {
          const thumbRes = await Filesystem.readFile({
            path: `${STORE_ATT_DIR}/${att.thumbHash}.jpg`,
            directory: Directory.Documents,
          });
          await Filesystem.writeFile({
            path: att.thumbPath,
            data: thumbRes.data as string,
            directory: Directory.Data,
            recursive: true,
          });
        } catch (err) {
          result.errors.push(`缩略图恢复失败 att=${att.id}: ${String(err)}`);
        }
      }
      await db.addAttachment({
        id: att.id,
        entryId: att.entryId,
        filePath: att.filePath,
        thumbPath: att.thumbPath,
        mimeType: att.mimeType || 'image/jpeg',
        sortOrder: att.sortOrder ?? 0,
        createdAt: att.createdAt || Date.now(),
      });
    } catch (err) {
      result.errors.push(`附件元数据导入失败 att=${att.id}: ${String(err)}`);
    }
  }

  // === 恢复文件块（v2.1）：作品库 / 附件原图 / 聊天图片 / 备忘录图片 ===
  if (blobs.length > 0) {
    let restored = 0;
    let missing = 0;
    const memoImageRows: { id: string; base64: string }[] = [];

    await runBatch(blobs, 4, async (b) => {
      try {
        const res = await Filesystem.readFile({
          path: `${STORE_BLOB_DIR}/${b.sha}`,
          directory: Directory.Documents,
        });
        const base64 = res.data as string;
        if (b.area === 'memo-images') {
          memoImageRows.push({ id: b.path, base64 });
        } else {
          await Filesystem.writeFile({
            path: b.path,
            data: base64,
            directory: Directory.Data,
            recursive: true,
          });
        }
        restored++;
      } catch {
        missing++;
        result.errors.push(`文件块缺失: ${b.path}`);
      }
    });

    if (memoImageRows.length > 0) {
      result.memoImagesRestored = await writeAllMemoImages(memoImageRows);
    }
    result.filesRestored = restored;
    result.filesSkipped = missing;
  }
  // 备份时因超 5MB 被跳过的作品资源文件，也要在结果里如实告知
  for (const s of (manifest.refs.skipped ?? [])) {
    result.errors.push(`因超过 5MB 未备份: ${s.path}（${(s.size / 1024 / 1024).toFixed(1)}MB）`);
  }

  // === 恢复 localStorage 业务数据（备忘录 / 转盘 / 怕了么 / AI 记忆） ===
  if (manifest.refs.localData) {
    const snapshot = await readChunk(manifest.refs.localData) as Record<string, string> | null;
    if (snapshot && typeof snapshot === 'object') {
      let n = 0;
      for (const [k, v] of Object.entries(snapshot)) {
        if (typeof v !== 'string') continue;
        try {
          localStorage.setItem(k, v);
          n++;
        } catch {
          result.errors.push(`本地数据写入失败: ${k}`);
        }
      }
      result.localDataRestored = n;
    }
  }

  // === 恢复后失效作品缓存（否则作品墙显示恢复前的幽灵快照） ===
  for (const k of POST_RESTORE_CACHE_KEYS) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* 忽略 */
    }
  }
  invalidateAllWorksCache();

  return result;
}

/** ============================================================
 *  全量 zip 备份（导出 / 局域网同步发送用）
 *  ============================================================ */

/**
 * 构建全量备份 zip（不落盘到备份目录）
 *
 * 原图策略：本地备份不打包原图；同步发送时通过 includeOrigIds 指定
 * 要打包的原图（接收方没有的），实现增量
 *
 * @param includeOrigIds 要打包原图的附件 id 集合（同步场景）；不传=不打包原图
 */
export async function buildBackupZip(
  type: BackupType = 'manual',
  includeOrigIds?: Set<string>,
): Promise<{ zip: JSZip; manifest: BackupManifest; filename: string }> {
  const ts = Date.now();
  const { entries, tags, groups, links, settings, allTodos, allTodoTags, templatesWithItems, allAttachments, chatSessions } = await collectBackupData();

  const manifest: BackupManifest = {
    version: '1.0',
    timestamp: ts,
    type,
    deviceId: getDeviceId(),
    deviceName: getDeviceName(),
    entryCount: entries.length,
    todoCount: allTodos.length,
    tagCount: tags.length,
    groupCount: groups.length,
    appVersion: APP_VERSION,
    chatSessionCount: chatSessions.length,
  };

  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('entries.json', JSON.stringify(
    entries.map(e => { const { attachments, ...rest } = e; return rest; }),
    null,
    2
  ));
  zip.file('tags.json', JSON.stringify(tags, null, 2));
  zip.file('groups.json', JSON.stringify(groups, null, 2));
  zip.file('links.json', JSON.stringify(links, null, 2));
  // 导出 zip 同样不带密钥明文（本地端点 / 设备互通的 key 都抹掉）
  zip.file(
    'settings.json',
    JSON.stringify(settings ? redactSyncKeysForBackup(redactLocalApiKeysForBackup(settings)) : settings, null, 2)
  );
  zip.file('todos.json', JSON.stringify(allTodos, null, 2));
  zip.file('todoTags.json', JSON.stringify(allTodoTags, null, 2));
  zip.file('templates.json', JSON.stringify(templatesWithItems, null, 2));

  // 附件元数据（全量）+ 缩略图（全量）+ 原图（增量：接收方没有的）
  zip.file('attachments.json', JSON.stringify(allAttachments, null, 2));
  zip.file('chatSessions.json', JSON.stringify(chatSessions, null, 2));

  /* === 聊天图片（v3.5.3）===
   * 消息 JSON 里只存路径，文件本体在这里单独打包。
   * zip 内路径沿用磁盘相对路径（chat-images/<sessionId>/xxx_orig.jpg），
   * 恢复时无需任何 id 映射，按原路径写回即可；缺失文件静默跳过。
   */
  const chatImagePaths = new Set<string>();
  for (const cs of chatSessions) {
    for (const m of (cs.messages || [])) {
      const imgs = (m as { images?: { path?: string; thumbPath?: string }[] }).images;
      if (!Array.isArray(imgs)) continue;
      for (const img of imgs) {
        if (img?.path) chatImagePaths.add(img.path);
        if (img?.thumbPath) chatImagePaths.add(img.thumbPath);
      }
    }
  }
  if (chatImagePaths.size > 0) {
    const chatImgResults = await runBatch(Array.from(chatImagePaths), 4, async path => {
      try {
        const res = await Filesystem.readFile({ path, directory: Directory.Data });
        return { path, data: res.data as string };
      } catch {
        return null; // 文件缺失（换机 / 被清理），跳过
      }
    });
    for (const item of chatImgResults) {
      if (item) zip.file(item.path, item.data, { base64: true });
    }
  }

  // 并发读缩略图（I/O 批处理）
  const thumbResults = await runBatch(allAttachments, 4, async (att) => {
    try {
      const thumbRes = await Filesystem.readFile({
        path: att.thumbPath,
        directory: Directory.Data,
      });
      return { att, data: thumbRes.data as string };
    } catch {
      return null; // 缩略图缺失，跳过
    }
  });
  for (const item of thumbResults) {
    if (item) zip.file(`attachments/${item.att.id}_thumb.jpg`, item.data, { base64: true });
  }

  // 原图：仅打包 includeOrigIds 指定的（同步增量场景）
  if (includeOrigIds && includeOrigIds.size > 0) {
    const origAtts = allAttachments.filter(a => includeOrigIds.has(a.id));
    const origResults = await runBatch(origAtts, 4, async (att) => {
      try {
        const origRes = await Filesystem.readFile({
          path: att.filePath,
          directory: Directory.Data,
        });
        return { att, data: origRes.data as string };
      } catch {
        return null; // 原图缺失，跳过
      }
    });
    for (const item of origResults) {
      if (item) zip.file(`attachments/${item.att.id}_orig.jpg`, item.data, { base64: true });
    }
  }

  return { zip, manifest, filename: `${formatTimestamp(ts)}.zip` };
}

/**
 * 设备互通 · 按勾选内容打包 zip（v7.7.0）
 *
 * 与 {@link buildBackupZip} 的区别：
 *  - 只打勾选的那几类内容（见 syncParts.ts 的 SyncPartId），其他一律不塞
 *  - **不带 settings.json**：同步不该把本机设置（含模型 / 密钥配置）推给对方
 *  - 附件原图全量按需带（选了 attachments 才带）
 *  - 额外支持 works（作品文件）与 localData（备忘录等）+ 备忘录图片
 *
 * 返回 base64 方便宿主直接写缓存文件交给原生发送。
 */
export async function buildSyncZipParts(parts: SyncPartId[]): Promise<{
  base64: string;
  filename: string;
  bytes: number;
  manifest: BackupManifest;
}> {
  const selected = new Set<SyncPartId>(parts);
  if (selected.size === 0) throw new Error('未选择任何同步内容');

  const ts = Date.now();
  const {
    entries, tags, groups, links,
    allTodos, allTodoTags, templatesWithItems,
    allAttachments, chatSessions,
  } = await collectBackupData();

  const manifest: BackupManifest = {
    version: '1.0',
    timestamp: ts,
    type: 'manual',
    deviceId: getDeviceId(),
    deviceName: getDeviceName(),
    appVersion: APP_VERSION,
    entryCount: selected.has('entries') ? entries.length : 0,
    todoCount: selected.has('todos') ? allTodos.length : 0,
    tagCount: selected.has('entries') ? tags.length : 0,
    groupCount: selected.has('entries') ? groups.length : 0,
    chatSessionCount: selected.has('chat') ? chatSessions.length : 0,
    workCount: 0,
  };

  const zip = new JSZip();
  const writeManifest = (extra?: Partial<BackupManifest>) => {
    zip.file('manifest.json', JSON.stringify({ ...manifest, ...extra, syncParts: Array.from(selected) }, null, 2));
  };

  // === 条目与标签 ===
  if (selected.has('entries')) {
    zip.file('entries.json', JSON.stringify(
      entries.map(e => { const { attachments, ...rest } = e; return rest; }),
      null,
      2
    ));
    zip.file('tags.json', JSON.stringify(tags, null, 2));
    zip.file('groups.json', JSON.stringify(groups, null, 2));
    zip.file('links.json', JSON.stringify(links, null, 2));
  }

  // === 待办 ===
  if (selected.has('todos')) {
    zip.file('todos.json', JSON.stringify(allTodos, null, 2));
    zip.file('todoTags.json', JSON.stringify(allTodoTags, null, 2));
    zip.file('templates.json', JSON.stringify(templatesWithItems, null, 2));
  }

  // === 聊天记录（含聊天图片文件）===
  if (selected.has('chat')) {
    zip.file('chatSessions.json', JSON.stringify(chatSessions, null, 2));
    const chatImagePaths = new Set<string>();
    for (const cs of chatSessions) {
      for (const m of (cs.messages || [])) {
        const imgs = (m as { images?: { path?: string; thumbPath?: string }[] }).images;
        if (!Array.isArray(imgs)) continue;
        for (const img of imgs) {
          if (img?.path) chatImagePaths.add(img.path);
          if (img?.thumbPath) chatImagePaths.add(img.thumbPath);
        }
      }
    }
    if (chatImagePaths.size > 0) {
      const chatImgResults = await runBatch(Array.from(chatImagePaths), 4, async path => {
        try {
          const res = await Filesystem.readFile({ path, directory: Directory.Data });
          return { path, data: res.data as string };
        } catch {
          return null;
        }
      });
      let restored = 0;
      for (const item of chatImgResults) {
        if (!item) continue;
        // 路径安全：只接受 chat-images/ 下的文件，防止畸形数据写到别处
        if (!item.path.startsWith('chat-images/') || item.path.includes('..')) continue;
        zip.file(item.path, item.data, { base64: true });
        restored++;
      }
      manifest.chatImageCount = restored;
    }
  }

  // === 图片附件（元数据 + 缩略图 + 原图）===
  if (selected.has('attachments')) {
    zip.file('attachments.json', JSON.stringify(allAttachments, null, 2));
    const thumbResults = await runBatch(allAttachments, 4, async att => {
      try {
        const thumbRes = await Filesystem.readFile({ path: att.thumbPath, directory: Directory.Data });
        return { att, data: thumbRes.data as string };
      } catch {
        return null;
      }
    });
    for (const item of thumbResults) {
      if (item) zip.file(`attachments/${item.att.id}_thumb.jpg`, item.data, { base64: true });
    }
    // 原图：全量带给对方（对方已有的会按 id 跳过；缺原图的会补齐）
    const origResults = await runBatch(allAttachments, 4, async att => {
      if (!att.filePath) return null;
      try {
        const origRes = await Filesystem.readFile({ path: att.filePath, directory: Directory.Data });
        return { att, data: origRes.data as string };
      } catch {
        return null;
      }
    });
    let origCount = 0;
    for (const item of origResults) {
      if (!item) continue;
      zip.file(`attachments/${item.att.id}_orig.jpg`, item.data, { base64: true });
      origCount++;
    }
    manifest.fileCount = origCount;
  }

  // === 文件与作品（works/**，与本地备份同样的 5MB 单文件上限）===
  if (selected.has('works')) {
    const workFiles = await listDirRecursive('works');
    const workNames = new Set<string>();
    for (const wf of workFiles) {
      const top = wf.rel.split('/')[0];
      if (top) workNames.add(top);
    }
    manifest.workCount = workNames.size;

    const results = await runBatch(workFiles, 4, async wf => {
      if (wf.size > WORK_MEDIA_MAX_BYTES) return { rel: wf.rel, skipped: true as const };
      try {
        const res = await Filesystem.readFile({ path: `works/${wf.rel}`, directory: Directory.Data });
        const data = res.data as string;
        return { rel: wf.rel, data, bytes: base64ByteLength(data), skipped: false as const };
      } catch {
        return null;
      }
    });
    let skipped = 0;
    for (const item of results) {
      if (!item) continue;
      if (item.skipped || item.bytes > WORK_MEDIA_MAX_BYTES) {
        skipped++;
        continue;
      }
      // 防止畸形相对路径越界写到 Data 其他目录
      if (item.rel.includes('..')) continue;
      zip.file(`works/${item.rel}`, item.data, { base64: true });
    }
    if (skipped > 0) manifest.skippedFileCount = skipped;
  }

  // === 备忘录等本地数据（localStorage 业务键 + 备忘录图片）===
  if (selected.has('localData')) {
    const snapshot: Record<string, string> = {};
    for (const k of LOCAL_DATA_KEYS) {
      try {
        const v = localStorage.getItem(k);
        if (v !== null) snapshot[k] = v;
      } catch {
        /* 读不到就跳过 */
      }
    }
    if (Object.keys(snapshot).length > 0) {
      zip.file('localData.json', JSON.stringify(snapshot, null, 2));
    }
    const memoRows = await readAllMemoImages();
    let memoCount = 0;
    for (const row of memoRows) {
      // id 直接当 zip 内文件名用，限制字符集防止路径穿越
      if (!/^[A-Za-z0-9_-]+$/.test(row.id)) continue;
      zip.file(`memo-images/${row.id}`, row.base64, { base64: true });
      memoCount++;
    }
    manifest.memoImageCount = memoCount;
    manifest.localDataKeys = Object.keys(snapshot).length;
  }

  writeManifest();

  const base64 = await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
  return {
    base64,
    filename: `sync_${formatTimestamp(ts)}.zip`,
    bytes: base64ByteLength(base64),
    manifest,
  };
}

/**
 * 导出备份到公共 Download 目录（全量 zip 快照）
 */
export async function exportToDownload(type: BackupType = 'manual'): Promise<BackupManifest> {
  const { zip, manifest, filename } = await buildBackupZip(type);

  // 生成 zip 为 Blob，通过 <a download> 方式触发浏览器/WebView 下载
  // 这种方式在所有平台都能正常工作：
  // - Web: 保存到 Downloads 目录
  // - Android APK: WebView 下载管理器保存到 /storage/emulated/0/Download/
  // - 不需要任何存储权限
  const zipBlobBytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  const outName = `${filename.replace(/\.zip$/, '')}_${getDeviceId()}.zip`;

  const blob = new Blob([new Uint8Array(zipBlobBytes)], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = outName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // 延迟释放 URL，确保下载已触发
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  return manifest;
}

/** ============================================================
 *  旧 zip 恢复逻辑（接收外部 zip / 恢复旧备份，保持兼容）
 *  ============================================================ */

/**
 * 从 zip 文件增量恢复
 */
export async function restoreFromZipFile(file: File): Promise<RestoreResult> {
  const arrayBuffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(arrayBuffer);
  return await restoreFromZip(zip, false);
}

/**
 * 内部：从 zip 恢复数据
 * @param overwrite true=覆盖式，false=增量式
 */
async function restoreFromZip(zip: JSZip, overwrite: boolean): Promise<RestoreResult> {
  const result: RestoreResult = {
    entriesImported: 0, entriesSkipped: 0,
    todosImported: 0, todosSkipped: 0,
    tagsImported: 0, tagsSkipped: 0,
    groupsImported: 0, groupsSkipped: 0,
    errors: [],
  };

  const db = await getDatabase();
  const todoDb = await getTodoDatabase();

  // 读取各 JSON
  const readJson = async <T>(name: string): Promise<T | null> => {
    const f = zip.file(name);
    if (!f) return null;
    try {
      return JSON.parse(await f.async('string')) as T;
    } catch {
      result.errors.push(`${name} 解析失败`);
      return null;
    }
  };

  const entries = await readJson<any[]>('entries.json');
  const tags = await readJson<any[]>('tags.json');
  const groups = await readJson<any[]>('groups.json');
  const links = await readJson<any[]>('links.json');
  const settings = await readJson<any>('settings.json');
  const todos = await readJson<any[]>('todos.json');
  const todoTags = await readJson<any[]>('todoTags.json');
  const templates = await readJson<any[]>('templates.json');
  const chatSessions = await readJson<any[]>('chatSessions.json');

  // 覆盖式：先清空数据库
  if (overwrite) {
    // 清空条目
    const allEntries = await db.getAllEntries();
    for (const e of allEntries) {
      await db.deleteEntry(e.id);
    }
    // 清空标签
    const allTags = await db.getAllTags();
    for (const t of allTags) {
      await db.deleteTag(t.id);
    }
    // 清空组
    const allGroups = await db.getAllGroups();
    for (const g of allGroups) {
      await db.deleteGroup(g.id);
    }
    // 注意：不直接清空待办数据库，通过增量导入覆盖
  }

  // === 导入标签 ===
  const tagIdMap = new Map<string, string>(); // 旧ID -> 新ID
  if (tags) {
    const existingTags = await db.getAllTags();
    const existingNames = new Set(existingTags.map(t => t.name));

    for (const tag of tags) {
      if (existingNames.has(tag.name)) {
        const existing = existingTags.find(t => t.name === tag.name)!;
        tagIdMap.set(tag.id, existing.id);
        result.tagsSkipped++;
      } else {
        const newTag = await db.createTag(tag.name, {
          isSmart: tag.isSmart,
          searchCriteria: tag.searchCriteria,
        });
        tagIdMap.set(tag.id, newTag.id);
        result.tagsImported++;
      }
    }
  }

  // === 导入组 ===
  const groupIdMap = new Map<string, string>();
  if (groups) {
    const existingGroups = await db.getAllGroups();
    const existingNames = new Set(existingGroups.map(g => g.name));

    for (const group of groups) {
      if (existingNames.has(group.name)) {
        const existing = existingGroups.find(g => g.name === group.name)!;
        groupIdMap.set(group.id, existing.id);
        result.groupsSkipped++;
      } else {
        const newGroup = await db.createGroup(group.name);
        groupIdMap.set(group.id, newGroup.id);
        result.groupsImported++;
      }
    }
  }

  // === 导入条目 ===
  const existingHashes = overwrite ? new Set<string>() : await db.getAllContentHashes();
  // 旧 entryId -> 新 entryId 映射（供附件导入使用）
  const entryIdMap = new Map<string, string>();

  if (entries) {
    for (const entry of entries) {
      const hash = contentHash(entry.content || '');
      if (existingHashes.has(hash)) {
        result.entriesSkipped++;
        continue;
      }

      const now = Date.now();
      const newId = `${now.toString(36)}_${Math.random().toString(36).slice(2, 11)}`;

      await db.createEntry({
        id: newId,
        content: entry.content,
        source: entry.source,
        supplement: entry.supplement,
        isStarred: entry.isStarred ?? false,
        createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : now,
        updatedAt: now,
        copyCount: entry.copyCount ?? 0,
      });

      // 记录映射（旧 id -> 新 id）
      if (entry.id) entryIdMap.set(entry.id, newId);

      // 关联标签
      if (entry.tagIds && Array.isArray(entry.tagIds)) {
        for (const oldTagId of entry.tagIds) {
          const newTagId = tagIdMap.get(oldTagId);
          if (newTagId) {
            await db.addTagToEntry(newId, newTagId);
          }
        }
      }

      existingHashes.add(hash);
      result.entriesImported++;
    }
  }

  // === 导入链接 ===
  if (links && !overwrite) {
    // 增量模式下暂不导入链接（需要条目ID映射，复杂度高，暂跳过）
    // 覆盖模式下已在上面清空数据库，这里重建链接
  }

  // === 导入设置 ===
  if (settings && overwrite) {
    // v7.1.0：备份里的密钥是脱敏的（key 为空），保留本机现有的密钥值
    const current = await db.getSettings().catch(() => null);
    restoreLocalApiKeys(settings, current?.ai?.localApi?.keys);
    restoreSyncKeys(settings, current?.sync);
    await db.saveSettings(settings);
  }

  // === 导入待办标签 ===
  const todoTagIdMap = new Map<string, string>();
  if (todoTags) {
    const existingTodoTags = await todoDb.getAllTodoTags();
    const existingNames = new Set(existingTodoTags.map(t => t.name));

    for (const tag of todoTags) {
      if (existingNames.has(tag.name)) {
        const existing = existingTodoTags.find(t => t.name === tag.name)!;
        todoTagIdMap.set(tag.id, existing.id);
      } else {
        const newTag = await todoDb.createTodoTag(tag.name, tag.color);
        todoTagIdMap.set(tag.id, newTag.id);
      }
    }
  }

  // === 导入待办 ===
  if (todos) {
    // 获取现有待办的内容哈希
    const existingTodos = await todoDb.getAllTodos();
    const existingTodoHashes = new Set<string>();
    for (const t of existingTodos) {
      existingTodoHashes.add(contentHash(t.title + '|' + (t.note || '')));
    }

    for (const todo of todos) {
      const hash = contentHash((todo.title || '') + '|' + (todo.note || ''));
      if (existingTodoHashes.has(hash)) {
        result.todosSkipped++;
        continue;
      }

      const now = Date.now();
      const newId = `${now.toString(36)}_${Math.random().toString(36).slice(2, 11)}`;

      await todoDb.createTodo({
        id: newId,
        title: todo.title,
        note: todo.note,
        folderDate: todo.folderDate,
        time: todo.time,
        isDone: todo.isDone ?? false,
        isToday: todo.isToday ?? false,
        createdAt: todo.createdAt || now,
        updatedAt: now,
        completedAt: todo.completedAt,
        tagIds: todo.tagIds,
      } as any);

      existingTodoHashes.add(hash);
      result.todosImported++;
    }
  }

  // === 导入模板 ===
  if (templates) {
    const existingTemplates = await todoDb.getAllTemplates();
    const existingTplNames = new Set(existingTemplates.map(t => t.name));

    for (const item of templates) {
      const tpl = item.template;
      if (!tpl || existingTplNames.has(tpl.name)) continue;

      const newTpl = await todoDb.createTemplate(tpl.name);
      // v3.5.0: 恢复「自动应用」周几规则（旧备份无该字段 → 跳过）
      if (tpl.autoWeekdays) {
        await todoDb.updateTemplate(newTpl.id, { autoWeekdays: tpl.autoWeekdays });
      }
      if (item.items && Array.isArray(item.items)) {
        for (const tplItem of item.items) {
          await todoDb.addTemplateItem({
            templateId: newTpl.id,
            title: tplItem.title,
            note: tplItem.note,
            time: tplItem.time,
            startTime: tplItem.startTime,
            endTime: tplItem.endTime,
            isToday: tplItem.isToday,
            sortOrder: tplItem.sortOrder,
          } as any);
        }
      }
    }
  }

  // === 导入附件（元数据 + 缩略图全量；原图从 zip 写入或补齐） ===
  const attachmentsJson = await readJson<any[]>('attachments.json');
  if (attachmentsJson && Array.isArray(attachmentsJson)) {
    // 本地已有附件 id 集合 + attId -> 本地附件映射（用于补原图）
    const existingAtts = await db.getAllAttachments();
    const existingAttIds = new Set(existingAtts.map(a => a.id));
    const existingAttMap = new Map(existingAtts.map(a => [a.id, a] as const));

    for (const att of attachmentsJson) {
      // 跨设备来的 id 会拼进文件路径，挡掉带路径分隔符的畸形 / 恶意值
      if (typeof att?.id !== 'string' || att.id.length === 0 || att.id.includes('/') || att.id.includes('..')) {
        result.errors.push('附件 id 非法，已跳过');
        continue;
      }
      // 尝试从 zip 读取原图（本地备份 zip 不含原图，同步 zip 才有）
      const origFile = zip.file(`attachments/${att.id}_orig.jpg`);

      if (!existingAttIds.has(att.id)) {
        // === 新附件：写缩略图 + 原图（如有）+ 写 DB ===
        // 通过 entryId 映射找到新 entryId
        // 覆盖式恢复下 entryIdMap 可能为空（旧 id 已不可考），此时跳过附件
        const newEntryId = entryIdMap.get(att.entryId);
        if (!newEntryId) continue;

        const thumbFile = zip.file(`attachments/${att.id}_thumb.jpg`);
        if (!thumbFile) continue;

        let thumbBase64: string;
        try {
          thumbBase64 = await thumbFile.async('base64');
        } catch {
          continue;
        }

        // 用源附件 id 作为文件名，跨设备一致
        const dir = `attachments/${newEntryId}`;
        const thumbPath = `${dir}/${att.id}_thumb.jpg`;
        const filePath = `${dir}/${att.id}_orig.jpg`;

        // 写缩略图
        try {
          await Filesystem.writeFile({
            path: thumbPath,
            data: thumbBase64,
            directory: Directory.Data,
            recursive: true,
          });
        } catch (err) {
          result.errors.push(`附件缩略图写入失败 att=${att.id}: ${String(err)}`);
          continue;
        }

        // 写原图（如果 zip 里有）
        if (origFile) {
          try {
            const origBase64 = await origFile.async('base64');
            await Filesystem.writeFile({
              path: filePath,
              data: origBase64,
              directory: Directory.Data,
              recursive: true,
            });
          } catch (err) {
            result.errors.push(`附件原图写入失败 att=${att.id}: ${String(err)}`);
          }
        }

        // 写 DB（复用源附件 id，保证跨设备一致）
        try {
          await db.addAttachment({
            id: att.id,
            entryId: newEntryId,
            filePath,
            thumbPath,
            mimeType: att.mimeType || 'image/jpeg',
            sortOrder: att.sortOrder ?? 0,
            createdAt: att.createdAt || Date.now(),
          });
          existingAttIds.add(att.id);
        } catch (err) {
          result.errors.push(`附件写入数据库失败 att=${att.id}: ${String(err)}`);
        }
      } else {
        // === 已有附件：补原图（本地没有但 zip 有） ===
        if (!origFile) continue;
        const localAtt = existingAttMap.get(att.id);
        if (!localAtt) continue;

        // 检查本地是否已有原图（内联检查，避免反向依赖调用方）
        let hasOrig = true;
        try {
          await Filesystem.readFile({
            path: localAtt.filePath,
            directory: Directory.Data,
          });
        } catch {
          hasOrig = false;
        }

        if (!hasOrig) {
          try {
            const origBase64 = await origFile.async('base64');
            await Filesystem.writeFile({
              path: localAtt.filePath,
              data: origBase64,
              directory: Directory.Data,
              recursive: true,
            });
          } catch (err) {
            result.errors.push(`附件原图补齐失败 att=${att.id}: ${String(err)}`);
          }
        }
      }
    }
  }

  // v2.0.0: 恢复对话历史
  if (chatSessions && Array.isArray(chatSessions)) {
    const existingSessions = await db.getAllChatSessions();
    const existingIds = new Set(existingSessions.map(s => s.id));
    for (const session of chatSessions) {
      if (existingIds.has(session.id)) {
        result.chatSessionsSkipped = (result.chatSessionsSkipped ?? 0) + 1;
        continue;
      }
      try {
        await db.saveChatSession({
          id: session.id,
          title: session.title || '未命名对话',
          messages: session.messages || [],
          createdAt: session.createdAt || Date.now(),
          updatedAt: session.updatedAt || Date.now(),
          model: session.model,
          mcpEnabledTools: session.mcpEnabledTools,
          mcpSearchResults: session.mcpSearchResults,
        });
        result.chatSessionsImported = (result.chatSessionsImported ?? 0) + 1;
      } catch (err) {
        result.errors.push(`对话恢复失败 id=${session.id}: ${String(err)}`);
      }
    }
  }

  /* === 恢复聊天图片（v3.5.3）===
   * 文件名与路径都带 sessionId + 随机串，直接按 zip 内路径写回，
   * 不需要 id 映射；已存在的同名文件覆盖也无害（内容一致）。
   */
  const chatImageKeys = Object.keys(zip.files).filter(
    p => p.startsWith('chat-images/') && !zip.files[p].dir && !p.includes('..')
  );
  for (const relPath of chatImageKeys) {
    try {
      const data = await zip.files[relPath].async('base64');
      await Filesystem.writeFile({
        path: relPath,
        data,
        directory: Directory.Data,
        recursive: true,
      });
      result.chatImagesRestored = (result.chatImagesRestored ?? 0) + 1;
    } catch (err) {
      result.errors.push(`聊天图片写入失败 ${relPath}: ${String(err)}`);
    }
  }

  /* === 恢复作品文件（v7.7.0 同步 zip 扩展）===
   * zip 内路径即 Data 相对路径（works/<作品名>/...），按原路径写回；
   * 单个文件缺失/写失败只记错误，不阻断其它内容。
   */
  const workKeys = Object.keys(zip.files).filter(
    p => p.startsWith('works/') && !zip.files[p].dir && !p.includes('..') && !p.startsWith('/')
  );
  if (workKeys.length > 0) {
    let restoredWorks = 0;
    for (const relPath of workKeys) {
      try {
        const data = await zip.files[relPath].async('base64');
        await Filesystem.writeFile({
          path: relPath,
          data,
          directory: Directory.Data,
          recursive: true,
        });
        restoredWorks++;
      } catch (err) {
        result.errors.push(`作品文件写入失败 ${relPath}: ${String(err)}`);
      }
    }
    result.filesRestored = (result.filesRestored ?? 0) + restoredWorks;
  }

  /* === 恢复本地数据（v7.7.0 同步 zip 扩展）：备忘录 / 转盘 / 怕了么 / AI 记忆 === */
  const localData = await readJson<Record<string, string>>('localData.json');
  if (localData && typeof localData === 'object') {
    let n = 0;
    for (const [k, v] of Object.entries(localData)) {
      if (typeof v !== 'string') continue;
      // 只接受本地业务键，防止手改 zip 往 localStorage 塞任意键
      if (!(LOCAL_DATA_KEYS as readonly string[]).includes(k)) continue;
      try {
        localStorage.setItem(k, v);
        n++;
      } catch {
        result.errors.push(`本地数据写入失败: ${k}`);
      }
    }
    result.localDataRestored = n;
  }

  /* === 恢复备忘录图片（v7.7.0 同步 zip 扩展）：zip 内 memo-images/<id> === */
  const memoImageKeys = Object.keys(zip.files).filter(
    p => p.startsWith('memo-images/') && !zip.files[p].dir
  );
  if (memoImageKeys.length > 0) {
    const rows: { id: string; base64: string }[] = [];
    for (const relPath of memoImageKeys) {
      const id = relPath.slice('memo-images/'.length);
      if (!id || id.includes('/')) continue;
      try {
        rows.push({ id, base64: await zip.files[relPath].async('base64') });
      } catch {
        /* 单张读不出就跳过 */
      }
    }
    if (rows.length > 0) {
      result.memoImagesRestored = await writeAllMemoImages(rows);
    }
  }

  // 恢复后失效作品 / 文件缓存，避免界面显示恢复前的幽灵快照
  for (const k of POST_RESTORE_CACHE_KEYS) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* 忽略 */
    }
  }
  if (workKeys.length > 0) invalidateAllWorksCache();

  return result;
}

/**
 * 读取 zip 文件并解析 manifest（用于选择文件时预览）
 */
export async function readZipManifest(file: File): Promise<BackupManifest | null> {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(arrayBuffer);
    const manifestFile = zip.file('manifest.json');
    if (!manifestFile) return null;
    return JSON.parse(await manifestFile.async('string')) as BackupManifest;
  } catch {
    return null;
  }
}

/**
 * 保存接收到的 zip 数据到备份目录
 * @param base64Data zip 的 base64 数据
 * @param filename 文件名
 */
export async function saveReceivedZip(base64Data: string, filename: string): Promise<string> {
  await ensureDir(BACKUP_DIR, Directory.Documents);
  await Filesystem.writeFile({
    path: `${BACKUP_DIR}/${filename}`,
    data: base64Data,
    directory: Directory.Documents,
    recursive: true,
  });
  return `${BACKUP_DIR}/${filename}`;
}

/**
 * 从 base64 zip 数据恢复
 */
export async function restoreFromBase64Zip(base64Data: string): Promise<RestoreResult> {
  const zip = await JSZip.loadAsync(base64Data, { base64: true });
  return await restoreFromZip(zip, false);
}
