/**
 * 缺原图队列（原 syncService 里的一段，v7.7.0 独立出来）
 *
 * 记忆卡片/随机页点开大图时发现本地只有缩略图 → 入队；
 * 下次在「设备互通」里从对端拉取「图片附件」时，会把对方有的原图一并拉回来。
 *
 * ⚠️ 只做队列读写，不再自己发网络请求（旧 mDNS/HTTP 客户端已整体移除）。
 */
import { Filesystem, Directory } from './filesystemAdapter';

const MISSING_ORIGINALS_KEY = 'yiyan_missing_originals';

export interface MissingOriginalEntry {
  /** 附件 id（跨设备一致） */
  attId: string;
  /** 本地存储路径（如 attachments/<entryId>/<attId>_orig.jpg） */
  localFilePath: string;
  /** 入队时间戳 */
  addedAt: number;
}

/** 检查本地是否存在指定附件的原图文件 */
export async function hasLocalOriginal(localFilePath: string): Promise<boolean> {
  try {
    await Filesystem.readFile({ path: localFilePath, directory: Directory.Data });
    return true;
  } catch {
    return false;
  }
}

/** 读取待拉取队列 */
export function getMissingOriginals(): MissingOriginalEntry[] {
  try {
    const stored = localStorage.getItem(MISSING_ORIGINALS_KEY);
    if (stored) return JSON.parse(stored) as MissingOriginalEntry[];
  } catch {
    /* ignore */
  }
  return [];
}

/** 加入待拉取队列（幂等：同 attId 重复入队不会重复） */
export function addMissingOriginal(attId: string, localFilePath: string): void {
  const list = getMissingOriginals();
  if (list.some(item => item.attId === attId)) return;
  list.push({ attId, localFilePath, addedAt: Date.now() });
  localStorage.setItem(MISSING_ORIGINALS_KEY, JSON.stringify(list));
}

/** 从队列移除（拉取成功后调用） */
export function removeMissingOriginal(attId: string): void {
  const list = getMissingOriginals().filter(item => item.attId !== attId);
  localStorage.setItem(MISSING_ORIGINALS_KEY, JSON.stringify(list));
}
