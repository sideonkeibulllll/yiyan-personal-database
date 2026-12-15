/**
 * KWM 转换历史（v7.2.0）
 *
 * 存 IndexedDB：元数据与 Blob 分两个表 —— 列表只读元数据，不会为了显示历史把
 * 几百 MB 的音频全拉进内存。
 *
 * 容量口径：最多 20 条、总 Blob ≤ 400MB，超了从最旧的开始淘汰。
 * 数据库名带版本号，以后加字段方便升级。
 */
import type { KwmMp3Bitrate, KwmOutputFormat } from './kwmConvert';

const DB_NAME = 'yiyan_kwm_history_v1';
const DB_VERSION = 1;
const META_STORE = 'meta';
const BLOB_STORE = 'blobs';

const MAX_ITEMS = 20;
const MAX_TOTAL_BYTES = 400 * 1024 * 1024;

export interface KwmHistoryMeta {
  id: string;
  sourceName: string;
  outName: string;
  format: KwmOutputFormat;
  bitrate?: KwmMp3Bitrate;
  size: number;
  createdAt: number;
  title: string;
  artist: string;
}

export interface KwmHistoryItem extends KwmHistoryMeta {
  /** 读取历史 Blob（列表时不预载） */
  getBlob: () => Promise<Blob | null>;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(BLOB_STORE)) {
        db.createObjectStore(BLOB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('打开历史库失败'));
  });
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 操作失败'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'));
  });
}

/** 列出历史（新的在前，不含 Blob） */
export async function listKwmHistory(): Promise<KwmHistoryItem[]> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(META_STORE, 'readonly');
      const rows = await reqToPromise(tx.objectStore(META_STORE).getAll() as IDBRequest<KwmHistoryMeta[]>);
      const sorted = rows.sort((a, b) => b.createdAt - a.createdAt);
      return sorted.map(meta => ({
        ...meta,
        getBlob: async () => {
          try {
            const bdb = await openDb();
            try {
              const btx = bdb.transaction(BLOB_STORE, 'readonly');
              const row = await reqToPromise(btx.objectStore(BLOB_STORE).get(meta.id) as IDBRequest<{ id: string; blob: Blob } | undefined>);
              return row?.blob ?? null;
            } finally {
              bdb.close();
            }
          } catch {
            return null;
          }
        },
      }));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** 按 id 取历史里的 Blob（取不到返回 null） */
export async function getKwmHistoryBlob(id: string): Promise<Blob | null> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(BLOB_STORE, 'readonly');
      const row = await reqToPromise(tx.objectStore(BLOB_STORE).get(id) as IDBRequest<{ id: string; blob: Blob } | undefined>);
      return row?.blob ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** 写入一条历史；返回值表示是否成功（失败不影响转换主流程） */
export async function addKwmHistory(meta: KwmHistoryMeta, blob: Blob): Promise<boolean> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
      tx.objectStore(META_STORE).put(meta);
      tx.objectStore(BLOB_STORE).put({ id: meta.id, blob });
      await txDone(tx);

      // 淘汰超额：按时间从旧到新删
      const rtx = db.transaction(META_STORE, 'readonly');
      const all = await reqToPromise(rtx.objectStore(META_STORE).getAll() as IDBRequest<KwmHistoryMeta[]>);
      all.sort((a, b) => b.createdAt - a.createdAt);
      const toDelete: string[] = [];
      let total = 0;
      all.forEach((row, idx) => {
        total += row.size;
        if (idx >= MAX_ITEMS || total > MAX_TOTAL_BYTES) toDelete.push(row.id);
      });
      if (toDelete.length > 0) {
        const dtx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
        for (const id of toDelete) {
          dtx.objectStore(META_STORE).delete(id);
          dtx.objectStore(BLOB_STORE).delete(id);
        }
        await txDone(dtx);
      }
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** 删除一条历史 */
export async function deleteKwmHistory(id: string): Promise<void> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
      tx.objectStore(META_STORE).delete(id);
      tx.objectStore(BLOB_STORE).delete(id);
      await txDone(tx);
    } finally {
      db.close();
    }
  } catch { /* 忽略 */ }
}

/** 清空历史 */
export async function clearKwmHistory(): Promise<void> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
      tx.objectStore(META_STORE).clear();
      tx.objectStore(BLOB_STORE).clear();
      await txDone(tx);
    } finally {
      db.close();
    }
  } catch { /* 忽略 */ }
}
