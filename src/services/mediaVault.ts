/**
 * 媒体库（v6.4.0）—— 内容寻址的图像存储
 *
 * ## 为什么要有这一层
 *
 * 主人说「后续的数据可能都要放图片」。现在的情况是：聊天图片、卡片附件、
 * 作品图片各存一套目录，同一张图出现三次就占三份空间；读图一律走
 * `readFile → base64 → data:URL`，翻两屏历史就重新读一遍文件，没有任何缓存；
 * 也没有任何哈希，备份只能整包搬、出问题只能猜。
 *
 * 这一层把「图」变成**一个 sha256 就是一个 blob**：
 *
 * ```
 * Data/media/blobs/<sha 前两位>/<sha>.<ext>    ← 原图，字节永不改写
 * Data/media/deriv/<sha>/thumb.webp            ← 320 长边小图，列表用
 * ```
 *
 * ## 三条已经定下的规矩（别再改回去）
 *
 * 1. **「原图」只有一份语义**（主人 2026-12-08 定）：≤10MB 原样存；
 *    >10MB 时先压到合理体积，**压过的那份就是原图**。不保留「真原始 + 优化版」
 *    两套 —— 体积翻倍而收益为零。
 * 2. **派生只有 320 一档**（主人 2026-12-08 定）：点开就直接看原图，
 *    不做 1280 / 1568 中间档。发模型时若原图过大，那个「临时压一次」在
 *    发送现场做、不落盘，不属于派生档。
 * 3. **压缩不归这里管**：本层只负责「哈希 / 去重 / 落盘 / 小图 / 索引 /
 *    引用 / 回收 / 校验」。到底压不压、压到多少，仍由调用方按上面第 1 条决定，
 *    这样压缩策略只有一处，不会两边不一致。
 *
 * ## 兼容性
 *
 * blob 的返回路径就是一个普通 `Directory.Data` 相对路径，老的
 * `readImageAsSrc(path)` 照样能读 —— 所以接入新库不会让历史记录变砖，
 * 旧图继续走旧路径，新图走媒体库，迁移可以慢慢来。
 */
import { Filesystem, Directory } from './filesystemAdapter';
import { getDatabase } from './database';

const BLOB_DIR = 'media/blobs';
const DERIV_DIR = 'media/deriv';

/** 小图长边：列表缩略图够用就行，320 已经比原来 720 小一半以上 */
const THUMB_EDGE = 320;
const THUMB_QUALITY = 0.78;

/** blob 在内存里最多缓存多少个 objectURL（超出按 LRU 释放） */
const SRC_CACHE_LIMIT = 120;

export interface MediaRow {
  sha: string;
  bytes: number;
  mime: string;
  ext: string;
  width?: number;
  height?: number;
  source?: string;
  /** 0=未生成 1=已生成 -1=解不了（HEIC 之类，UI 回落到原图） */
  thumbState: number;
  createdAt: number;
  lastUsedAt: number;
}

export interface MediaPutResult {
  sha: string;
  /** blobs 路径（Directory.Data 相对路径），可直接喂给 readImageAsSrc */
  path: string;
  bytes: number;
  mime: string;
  ext: string;
  width?: number;
  height?: number;
  /** true = 这个 sha 早就在库里，本次只加了引用，没再写盘 */
  deduped: boolean;
}

/* ==================== 基础工具 ==================== */

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

/** 内容嗅探（不信任调用方给的 mime，也不要求它是准的） */
export function sniffMime(base64: string): string {
  const head = base64.slice(0, 16);
  if (head.startsWith('/9j/')) return 'image/jpeg';
  if (head.startsWith('iVBOR')) return 'image/png';
  if (head.startsWith('R0lGOD')) return 'image/gif';
  if (head.startsWith('UklGR')) return 'image/webp';
  if (head.startsWith('AAAAIGZ0eXBhdmlm')) return 'image/avif';
  if (head.slice(4, 12).includes('ftypheic') || head.slice(4, 12).includes('ftypheix')) return 'image/heic';
  return 'image/jpeg';
}

export function extOfMime(mime: string): string {
  return MIME_EXT[mime] ?? 'bin';
}

function base64ToBytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * sha256（hex）。算不了就返回 null —— 调用方据此降级成「不哈希、按路径存」，
 * 绝不用一个弱哈希凑数：碰撞意味着**显示成别的图**，比不去重严重得多。
 */
async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const buf = await subtle.digest('SHA-256', bytes as unknown as BufferSource);
    return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function blobPathOf(sha: string, ext: string): string {
  return `${BLOB_DIR}/${sha.slice(0, 2)}/${sha}.${ext}`;
}

function derivPathOf(sha: string, ext = 'webp'): string {
  return `${DERIV_DIR}/${sha}/thumb.${ext}`;
}

/**
 * 从媒体库路径反推 sha。
 *
 * 用途：老的调用方（删附件、导出）手里只有路径，需要判断「这文件是不是
 * 共享的 blob」——是的话只能解引用，不能直接删。
 * 返回 null 有两种情况：老目录的文件（attachments/<id>/…），或者没哈希能力的
 * 降级文件（`raw_xxx`）—— 后者本来就是独一份，直接删是安全的。
 */
export function shaFromPath(path: string): string | null {
  if (!path) return null;
  const blob = /^media\/blobs\/[0-9a-f]{2}\/([0-9a-f]{64})\./.exec(path);
  if (blob) return blob[1];
  const deriv = /^media\/deriv\/([0-9a-f]{64})\//.exec(path);
  if (deriv) return deriv[1];
  return null;
}

/* ==================== 索引（SQLite）==================== */

let indexReady = false;

/**
 * 建表（幂等）。nativeDatabase 的 createTables 里也有一份 DDL —— 那里保证
 * 老用户升级后表就在；这里补一遍是为了「万一没跑到（web/异常）」也能自愈。
 */
async function ensureIndex(): Promise<void> {
  if (indexReady) return;
  try {
    const db = await getDatabase();
    await db.rawRun(`CREATE TABLE IF NOT EXISTS media (
      sha TEXT PRIMARY KEY,
      bytes INTEGER NOT NULL,
      mime TEXT NOT NULL,
      ext TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      source TEXT,
      thumb_state INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL
    )`);
    await db.rawRun(`CREATE TABLE IF NOT EXISTS media_ref (
      sha TEXT NOT NULL,
      owner_kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      path TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (sha, owner_kind, owner_id, path)
    )`);
    indexReady = true;
  } catch (err) {
    console.warn('[mediaVault] 索引初始化失败（将降级为只按路径存）:', err);
  }
}

async function rowOf(sha: string): Promise<MediaRow | null> {
  await ensureIndex();
  try {
    const db = await getDatabase();
    const rows = await db.rawAll<Record<string, unknown>>(
      'SELECT * FROM media WHERE sha = ? LIMIT 1', [sha],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      sha: String(r.sha),
      bytes: Number(r.bytes ?? 0),
      mime: String(r.mime ?? 'image/jpeg'),
      ext: String(r.ext ?? 'jpg'),
      width: r.width == null ? undefined : Number(r.width),
      height: r.height == null ? undefined : Number(r.height),
      source: r.source == null ? undefined : String(r.source),
      thumbState: Number(r.thumb_state ?? 0),
      createdAt: Number(r.created_at ?? 0),
      lastUsedAt: Number(r.last_used_at ?? 0),
    };
  } catch {
    return null;
  }
}

async function upsertTouch(sha: string): Promise<void> {
  try {
    const db = await getDatabase();
    await db.rawRun('UPDATE media SET last_used_at = ? WHERE sha = ?', [Date.now(), sha]);
  } catch { /* 索引不可用就算了，不影响看图 */ }
}

async function setThumbState(sha: string, state: number, w?: number, h?: number): Promise<void> {
  try {
    const db = await getDatabase();
    await db.rawRun(
      'UPDATE media SET thumb_state = ?, width = COALESCE(?, width), height = COALESCE(?, height) WHERE sha = ?',
      [state, w ?? null, h ?? null, sha],
    );
  } catch { /* 忽略 */ }
}

/* ==================== 写入 ==================== */

/**
 * 把一张图收进媒体库（已经压好的字节，压缩不归这里管）。
 *
 * @param base64 不含 `data:` 前缀
 * @param mime   调用方给的类型；与内容不符时以嗅探结果为准
 */
export async function put(
  base64: string,
  mime: string,
  options: { source?: string } = {},
): Promise<MediaPutResult | null> {
  if (!base64) return null;

  const actualMime = mime && mime.startsWith('image/') && mime !== 'image/*' ? mime : sniffMime(base64);
  const ext = extOfMime(actualMime);
  const bytes = base64ToBytes(base64);
  const sha = await sha256Hex(bytes);

  // 没有 WebCrypto：降级为「时间戳命名、不参与去重」，仍然能存能读
  if (!sha) {
    const fallback = `raw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const path = blobPathOf(fallback, ext);
    await Filesystem.writeFile({ path, data: base64, directory: Directory.Data, recursive: true });
    return { sha: fallback, path, bytes: bytes.length, mime: actualMime, ext, deduped: false };
  }

  const existing = await rowOf(sha);
  if (existing) {
    await upsertTouch(sha);
    return {
      sha,
      path: blobPathOf(sha, existing.ext),
      bytes: existing.bytes,
      mime: existing.mime,
      ext: existing.ext,
      width: existing.width,
      height: existing.height,
      deduped: true,
    };
  }

  const path = blobPathOf(sha, ext);
  await Filesystem.writeFile({ path, data: base64, directory: Directory.Data, recursive: true });

  // 元数据（宽高）与 320 小图一起做：解码失败说明这个格式 canvas 吃不下（HEIC），
  // 那就把 thumb_state 标成 -1，UI 回落到直接显示原图，而不是留个破图位。
  const thumb = await generateThumb(base64, sha);

  try {
    const db = await getDatabase();
    const now = Date.now();
    await db.rawRun(
      `INSERT OR REPLACE INTO media
        (sha, bytes, mime, ext, width, height, source, thumb_state, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [sha, bytes.length, actualMime, ext, thumb?.width ?? null, thumb?.height ?? null,
        options.source ?? null, thumb ? 1 : -1, now, now],
    );
  } catch (err) {
    console.warn('[mediaVault] 索引写入失败:', err);
  }

  return {
    sha,
    path,
    bytes: bytes.length,
    mime: actualMime,
    ext,
    width: thumb?.width,
    height: thumb?.height,
    deduped: false,
  };
}

/** 便捷：存一张「已经是最终形态」的图（内部先做一次 320 小图） */
export async function putImage(
  image: { base64: string; mimeType?: string },
  options: { source?: string } = {},
): Promise<MediaPutResult | null> {
  return put(image.base64, image.mimeType ?? '', options);
}

/* ==================== 320 小图 ==================== */

interface ThumbResult {
  width: number;
  height: number;
  /** 实际写出去的派生路径（webp 不被支持时会退成 png/jpeg，按真实类型命名） */
  path: string;
}

function loadImage(base64: string, mime: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = window.setTimeout(() => reject(new Error('图片解码超时')), 8000);
    img.onload = () => { window.clearTimeout(timer); resolve(img); };
    img.onerror = () => { window.clearTimeout(timer); reject(new Error('图片解码失败')); };
    img.src = `data:${mime};base64,${base64}`;
  });
}

async function generateThumb(base64: string, sha: string): Promise<ThumbResult | null> {
  try {
    const img = await loadImage(base64, sniffMime(base64));
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;

    const scale = Math.min(1, THUMB_EDGE / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));

    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // 透明图必须垫不着色 —— webp 带 alpha，转 jpeg 会变黑底
    ctx.drawImage(img, 0, 0, tw, th);

    let dataUrl = canvas.toDataURL('image/webp', THUMB_QUALITY);
    if (!dataUrl.startsWith('data:image/webp')) {
      dataUrl = canvas.toDataURL('image/jpeg', THUMB_QUALITY);   // 老 WebView 不认 webp 编码
    }
    const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
    if (!m) return null;

    const thumbMime = m[1];
    const thumbBase64 = m[2];
    /** 小图不是「原图」，不需要哈希去重 —— 一个 sha 一份就够了 */
    const path = derivPathOf(sha, extOfMime(thumbMime));
    await Filesystem.writeFile({ path, data: thumbBase64, directory: Directory.Data, recursive: true });

    return { width: w, height: h, path };
  } catch (err) {
    console.warn('[mediaVault] 生成 320 小图失败（将回落原图）:', err);
    return null;
  }
}

/** 取（必要时补生成）320 小图的路径；解不了就返回 null */
export async function thumbPath(sha: string): Promise<string | null> {
  const row = await rowOf(sha);
  if (!row) return null;
  if (row.thumbState === -1) return null;
  if (row.thumbState === 1) {
    const p = derivPathOf(sha);
    try {
      await Filesystem.stat({ path: p, directory: Directory.Data });
      return p;
    } catch {
      // 派生图被清了（清缓存/恢复备份）→ 重新生成
    }
  }

  const base64 = await readBase64(blobPathOf(sha, row.ext));
  if (!base64) return null;
  const thumb = await generateThumb(base64, sha);
  if (!thumb) {
    await setThumbState(sha, -1);
    return null;
  }
  await setThumbState(sha, 1);
  return thumb.path;
}

/* ==================== 读取（objectURL + LRU）==================== */

const srcCache = new Map<string, string>();

async function readBase64(path: string): Promise<string> {
  try {
    const { data } = await Filesystem.readFile({ path, directory: Directory.Data });
    return String(data ?? '');
  } catch {
    return '';
  }
}

/**
 * 取可直接塞进 `<img src>` 的 URL。
 *
 * 为什么不像老的 `readImageAsSrc` 那样返回 data:URL：
 * - data:URL 是**字符串**，一张 3MB 的图 base64 后是 4MB 字符串，全留在 JS 堆里；
 * - blob URL 指向浏览器自己管理的 blob，`revokeObjectURL` 能立刻还回去。
 * 再叠一层 LRU，翻上翻下同一个会话时不会反复读盘。
 */
export async function src(sha: string, kind: 'orig' | 'thumb' = 'thumb'): Promise<string> {
  const key = `${kind}:${sha}`;
  const hit = srcCache.get(key);
  if (hit) {
    // 命中就刷新到队尾（Map 迭代顺序 = 插入顺序，删了再塞即为 LRU）
    srcCache.delete(key);
    srcCache.set(key, hit);
    return hit;
  }

  let path: string | null = null;
  if (kind === 'thumb') path = await thumbPath(sha);
  if (!path) {
    const row = await rowOf(sha);
    if (!row) return '';
    path = blobPathOf(sha, row.ext);
  }

  const base64 = await readBase64(path);
  if (!base64) return '';

  const bytes = base64ToBytes(base64);
  const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: sniffMime(base64) }));
  remember(key, url);
  return url;
}

function remember(key: string, url: string): void {
  if (srcCache.size >= SRC_CACHE_LIMIT) {
    const oldest = srcCache.keys().next();
    if (!oldest.done) {
      const oldUrl = srcCache.get(oldest.value);
      srcCache.delete(oldest.value);
      if (oldUrl) URL.revokeObjectURL(oldUrl);
    }
  }
  srcCache.set(key, url);
}

/** 内存吃紧 / 退出聊天页时调：全部释放 */
export function releaseAllSrcs(): void {
  for (const url of srcCache.values()) URL.revokeObjectURL(url);
  srcCache.clear();
}

/* ==================== 引用 ==================== */

export type MediaOwnerKind = 'chat_message' | 'entry' | 'work' | 'prompt' | 'temp';

/** 登记引用（幂等）。path 用于作品内的相对路径场景 */
export async function attach(
  sha: string,
  ownerKind: MediaOwnerKind,
  ownerId: string,
  path = '',
): Promise<void> {
  await ensureIndex();
  try {
    const db = await getDatabase();
    await db.rawRun(
      `INSERT OR IGNORE INTO media_ref (sha, owner_kind, owner_id, path, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [sha, ownerKind, ownerId, path, Date.now()],
    );
  } catch (err) {
    console.warn('[mediaVault] attach 失败:', err);
  }
}

/** 注销引用（一条记录被删时调） */
export async function detach(sha: string, ownerKind: MediaOwnerKind, ownerId: string): Promise<void> {
  try {
    const db = await getDatabase();
    await db.rawRun(
      'DELETE FROM media_ref WHERE sha = ? AND owner_kind = ? AND owner_id = ?',
      [sha, ownerKind, ownerId],
    );
  } catch { /* 忽略 */ }
}

/** 某个 owner 引用了哪些 sha（删除整条会话/条目时批量 detach 用） */
export async function refsOf(ownerKind: MediaOwnerKind, ownerId: string): Promise<string[]> {
  try {
    const db = await getDatabase();
    const rows = await db.rawAll<{ sha: string }>(
      'SELECT sha FROM media_ref WHERE owner_kind = ? AND owner_id = ?',
      [ownerKind, ownerId],
    );
    return rows.map(r => String(r.sha));
  } catch {
    return [];
  }
}

/* ==================== 回收 / 校验 ==================== */

/**
 * 回收：既没人引用、又很久没被访问的 blob 才删。
 * @param keepDays 保留天数（默认 30，和聊天上传副本的口径一致）
 */
export async function gc(keepDays = 30): Promise<{ removed: number; freedBytes: number }> {
  await ensureIndex();
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;

  let rows: Array<{ sha: string; bytes: number; ext: string }> = [];
  try {
    const db = await getDatabase();
    rows = await db.rawAll<{ sha: string; bytes: number; ext: string }>(
      `SELECT m.sha, m.bytes, m.ext FROM media m
        WHERE m.last_used_at < ?
          AND NOT EXISTS (SELECT 1 FROM media_ref r WHERE r.sha = m.sha)`,
      [cutoff],
    );
  } catch {
    return { removed: 0, freedBytes: 0 };
  }

  let removed = 0;
  let freedBytes = 0;
  for (const row of rows) {
    try {
      await Filesystem.deleteFile({ path: blobPathOf(row.sha, row.ext), directory: Directory.Data });
    } catch { /* 文件早没了也算删成功 */ }
    try {
      await Filesystem.deleteFile({ path: derivPathOf(row.sha), directory: Directory.Data });
    } catch { /* 忽略 */ }
    try {
      const db = await getDatabase();
      await db.rawRun('DELETE FROM media WHERE sha = ?', [row.sha]);
    } catch { /* 忽略 */ }
    removed += 1;
    freedBytes += Number(row.bytes ?? 0);
  }
  return { removed, freedBytes };
}

export interface MediaVerifyResult {
  total: number;
  totalBytes: number;
  /** 索引里有、盘上没有 */
  missing: string[];
  /** 索引记的大小和实际不符 */
  sizeMismatch: string[];
}

/**
 * 对账：索引 ↔ 磁盘。相当于媒体版的 `check_work_assets` ——
 * 以后遇到「图在但裂」，先跑这个，别猜。
 */
export async function verify(): Promise<MediaVerifyResult> {
  await ensureIndex();
  let rows: Array<{ sha: string; bytes: number; ext: string }> = [];
  try {
    const db = await getDatabase();
    rows = await db.rawAll<{ sha: string; bytes: number; ext: string }>(
      'SELECT sha, bytes, ext FROM media',
    );
  } catch {
    return { total: 0, totalBytes: 0, missing: [], sizeMismatch: [] };
  }

  const missing: string[] = [];
  const sizeMismatch: string[] = [];
  let totalBytes = 0;

  for (const row of rows) {
    const path = blobPathOf(row.sha, row.ext);
    try {
      const stat = await Filesystem.stat({ path, directory: Directory.Data });
      const size = Number((stat as unknown as { size?: number }).size ?? 0);
      totalBytes += size;
      if (size > 0 && row.bytes > 0 && size !== row.bytes) sizeMismatch.push(row.sha);
    } catch {
      missing.push(row.sha);
    }
  }

  return { total: rows.length, totalBytes, missing, sizeMismatch };
}

/** 库里有多少张图、占多大（设置页/数据管理展示用） */
export async function stats(): Promise<{ count: number; bytes: number }> {
  try {
    const db = await getDatabase();
    const rows = await db.rawAll<{ c: number; b: number }>(
      'SELECT COUNT(*) AS c, COALESCE(SUM(bytes), 0) AS b FROM media',
    );
    const r = rows[0];
    return { count: Number(r?.c ?? 0), bytes: Number(r?.b ?? 0) };
  } catch {
    return { count: 0, bytes: 0 };
  }
}

/** 解析一个普通文件路径对应的 sha（迁移老数据时用） */
export async function shaOfBase64(base64: string): Promise<string | null> {
  if (!base64) return null;
  return sha256Hex(base64ToBytes(base64));
}

/** 把已有文件「收编」进媒体库（不重写字节，只登记 + 建索引 + 出小图） */
export async function adopt(
  path: string,
  ownerKind: MediaOwnerKind,
  ownerId: string,
  options: { source?: string } = {},
): Promise<MediaPutResult | null> {
  const base64 = await readBase64(path);
  if (!base64) return null;
  const result = await put(base64, sniffMime(base64), options);
  if (result) await attach(result.sha, ownerKind, ownerId);
  return result;
}
