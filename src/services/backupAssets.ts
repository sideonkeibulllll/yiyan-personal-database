/**
 * 备份资产工具（v2.1）
 *
 * 本地索引式备份（backupService）与云端备份（cloudBackupService）共用：
 * 哈希、base64 编解码、递归列目录、备忘录图片（IndexedDB）读写。
 *
 * 抽出来的原因：两套备份都要处理「作品库 / 附件原图 / 聊天图片 / 备忘录图片」，
 * 各写一份会立刻漂移（一边改了 5MB 规则、另一边没改）。
 */
import { Filesystem, Directory } from './filesystemAdapter';

/** v2.1：作品库里的「资源型」文件超过此大小跳过备份（只作用于 works/） */
export const WORK_MEDIA_MAX_BYTES = 5 * 1024 * 1024;

/** v2.1：随备份一起走的 localStorage 业务数据（键 → 原样字符串） */
export const LOCAL_DATA_KEYS = [
  'yiyan_memos_v1',
  'yiyan_memo_last_id',
  'yiyan_wheels_v1',
  'yiyan_wheel_last_id',
  'yiyan_worries_v1',
  'yiyan_ai_memories_v1',
] as const;

/** v2.1：恢复后必须失效的作品类缓存（否则作品墙显示幽灵快照） */
export const POST_RESTORE_CACHE_KEYS = [
  'yiyan_works_snapshot_v1',
  'yiyan_file_meta_cache_v1',
] as const;

/** 备份资产区域 */
export type BlobArea = 'works' | 'attachments' | 'chat-images' | 'memo-images';

/** 备忘录图片所在 IndexedDB（与 memoImageStore.ts 保持一致） */
const MEMO_IMAGE_DB = 'yiyan_memo_images';
const MEMO_IMAGE_STORE = 'images';

/* ============ 哈希 ============ */

/** SHA-256（纯 JS 同步实现，跨平台结果一致；仅作 Web Crypto 不可用时的兜底） */
function sha256Ascii(ascii: string): string {
  const rightRotate = (value: number, amount: number) => (value >>> amount) | (value << (32 - amount));
  const maxWord = Math.pow(2, 32);
  let result = '';
  const words: number[] = [];
  const asciiBitLength = ascii.length * 8;
  const hash: number[] = [];
  const k: number[] = [];
  let primeCounter = 0;
  const isComposite: Record<number, number> = {};
  for (let candidate = 2; primeCounter < 64; candidate++) {
    if (!isComposite[candidate]) {
      for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
      hash[primeCounter] = (Math.pow(candidate, 0.5) * maxWord) | 0;
      k[primeCounter++] = (Math.pow(candidate, 1 / 3) * maxWord) | 0;
    }
  }
  ascii += '\x80';
  while (ascii.length % 64 - 56) ascii += '\x00';
  for (let i = 0; i < ascii.length; i++) {
    const j = ascii.charCodeAt(i);
    if (j >> 8) return '';
    words[i >> 2] |= j << ((3 - i) % 4) * 8;
  }
  words[words.length] = (asciiBitLength / maxWord) | 0;
  words[words.length] = asciiBitLength;
  for (let j = 0; j < words.length;) {
    const w = words.slice(j, (j += 16));
    const oldHash = hash.slice(0);
    for (let i = 0; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const a = hash[0], e = hash[4];
      const temp1 = hash[7]
        + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25))
        + ((e & hash[5]) ^ ((~e) & hash[6]))
        + k[i]
        + (w[i] = (i < 16) ? w[i] : (
            w[i - 16]
            + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3))
            + w[i - 7]
            + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
          ) | 0
        );
      const temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22))
        + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
      hash.unshift((temp1 + temp2) | 0);
      hash.pop();
      hash[4] = (hash[4] + temp1) | 0;
    }
    for (let i = 0; i < 8; i++) {
      hash[i] = (hash[i] + oldHash[i]) | 0;
    }
  }
  for (let i = 0; i < 8; i++) {
    for (let jj = 3; jj + 1; jj--) {
      const b = (hash[i] >> (jj * 8)) & 255;
      result += ((b < 16) ? 0 : '') + b.toString(16);
    }
  }
  return result;
}

/** 对 UTF-8 字符串计算 SHA-256（hex） */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let latin1 = '';
  for (let i = 0; i < bytes.length; i++) latin1 += String.fromCharCode(bytes[i]);
  return sha256Ascii(latin1);
}

/**
 * 二进制块哈希：优先 Web Crypto（原生实现，几 MB 也是毫秒级），
 * 退回纯 JS。base64 → SHA-256 hex，用于文件块池去重。
 */
export async function sha256OfBase64(b64: string): Promise<string> {
  const binary = atob(b64);
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (subtle) {
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const digest = await subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Ascii(binary);
}

/* ============ base64 ============ */

/** UTF-8 文本 → base64 */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** base64 → UTF-8 文本 */
export function base64ToUtf8(b64: string): string {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** base64 字符串对应的字节数（不额外分配内存） */
export function base64ByteLength(b64: string): number {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - pad;
}

/** Blob → base64（备忘录图片导出用） */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const comma = s.indexOf(',');
      resolve(comma >= 0 ? s.slice(comma + 1) : s);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** base64 → Blob（备忘录图片恢复用） */
export function base64ToBlob(b64: string, mime = 'image/jpeg'): Blob {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/* ============ 文件系统 ============ */

/**
 * 递归列出目录下的文件（相对路径 + 字节数 + 修改时间）。
 * 用于把作品库整棵目录树纳入备份。
 *
 * v7.0.0：多带一个 `mtime` —— 备份靠 (path, size, mtime) 三件套判断
 * 「这个文件没变过」，变了才读盘+算哈希。只拿 size 不够：同尺寸不同内容
 * 会被误当没变。
 */
export async function listDirRecursive(root: string): Promise<{ rel: string; size: number; mtime: number }[]> {
  const out: { rel: string; size: number; mtime: number }[] = [];

  const walk = async (dir: string, prefix: string): Promise<void> => {
    let files: { name: string; type?: string; size?: number; mtime?: number }[] = [];
    try {
      const res = await Filesystem.readdir({ path: dir, directory: Directory.Data });
      files = res.files || [];
    } catch {
      return; // 目录不存在（还没建作品库）→ 当作空
    }
    for (const f of files) {
      const rel = prefix ? `${prefix}/${f.name}` : f.name;
      if (f.type === 'directory') {
        await walk(`${dir}/${f.name}`, rel);
        continue;
      }
      // readdir 一般带 size/mtime；个别平台给 0，调用方会退到「读一次」的保守路径
      out.push({ rel, size: f.size || 0, mtime: f.mtime || 0 });
    }
  };

  await walk(root, '');
  return out;
}

/** 递归删除目录下的文件（保留目录本身，删除失败的忽略） */
export async function clearDirFiles(root: string): Promise<number> {
  const files = await listDirRecursive(root);
  let removed = 0;
  for (const f of files) {
    try {
      await Filesystem.deleteFile({ path: `${root}/${f.rel}`, directory: Directory.Data });
      removed++;
    } catch {
      /* 单个文件删不掉不影响其余 */
    }
  }
  return removed;
}

/* ============ 备忘录图片（IndexedDB） ============ */

/** 打开备忘录图片的 IndexedDB（不存在就返回 null，不建库） */
function openMemoImageDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(MEMO_IMAGE_DB);
    } catch {
      return resolve(null);
    }
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MEMO_IMAGE_STORE)) {
        db.close();
        resolve(null);
        return;
      }
      resolve(db);
    };
    // 库不存在时 open 会触发 upgradeneeded（建空库），直接放弃即可
    req.onupgradeneeded = () => { /* 不创建 store */ };
  });
}

/** 列出全部备忘录图片（原始 Blob + 创建时间，不转 base64） */
export async function listMemoImages(): Promise<{ id: string; blob: Blob; createdAt: number }[]> {
  const db = await openMemoImageDb();
  if (!db) return [];
  try {
    const rows = await new Promise<{ id: string; blob: Blob; createdAt?: number }[]>((resolve) => {
      const store = db.transaction(MEMO_IMAGE_STORE, 'readonly').objectStore(MEMO_IMAGE_STORE);
      const req = store.getAll();
      req.onerror = () => resolve([]);
      req.onsuccess = () => resolve((req.result || []) as { id: string; blob: Blob; createdAt?: number }[]);
    });
    return rows
      .filter(row => Boolean(row?.blob))
      .map(row => ({ id: row.id, blob: row.blob, createdAt: row.createdAt ?? 0 }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** 导出全部备忘录图片（id → base64） */
export async function readAllMemoImages(): Promise<{ id: string; base64: string }[]> {
  const rows = await listMemoImages();
  const out: { id: string; base64: string }[] = [];
  for (const row of rows) {
    try {
      out.push({ id: row.id, base64: await blobToBase64(row.blob) });
    } catch {
      /* 单张转换失败不影响其余 */
    }
  }
  return out;
}

/** 写回备忘录图片，返回成功张数 */
export async function writeAllMemoImages(
  rows: { id: string; base64: string; mime?: string }[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const db = await openMemoImageDb();
  if (!db) return 0;
  let ok = 0;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(MEMO_IMAGE_STORE, 'readwrite');
      const store = tx.objectStore(MEMO_IMAGE_STORE);
      for (const row of rows) {
        try {
          store.put({ id: row.id, blob: base64ToBlob(row.base64, row.mime || 'image/jpeg'), createdAt: Date.now() });
          ok++;
        } catch {
          /* 单张失败继续 */
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    /* 整体失败按已写入计数 */
  } finally {
    db.close();
  }
  return ok;
}

export { Directory, Filesystem };
