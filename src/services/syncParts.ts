/**
 * 设备互通 · 「同步内容」分项定义（v7.7.0）
 *
 * 同步不再是「整包备份」：双方都可以自己勾要传哪几类内容。
 * 这里只放元数据与解析（纯函数、零依赖），zip 打包在 backupService，协议在 syncProtocol。
 *
 * ⚠️ 顺序就是界面里的勾选顺序，也是导出时写进 `X-Sync-Parts` 的顺序。
 */

export type SyncPartId = 'entries' | 'todos' | 'chat' | 'attachments' | 'works' | 'localData';

export interface SyncPartDef {
  id: SyncPartId;
  label: string;
  desc: string;
}

export const SYNC_PARTS: SyncPartDef[] = [
  { id: 'entries', label: '条目与标签', desc: '条目正文、星标、标签、分组、条目关联链接' },
  { id: 'todos', label: '待办', desc: '待办事项、待办标签、模板与模板项' },
  { id: 'chat', label: '聊天记录', desc: '对话历史与聊天图片' },
  { id: 'attachments', label: '图片附件', desc: '附件缩略图与本地原图（对方已有附件缺原图时会补齐）' },
  { id: 'works', label: '文件与作品', desc: '作品目录下的全部文件（单个超过 5MB 的资源文件不传）' },
  { id: 'localData', label: '备忘录等本地数据', desc: '备忘录、转盘、怕了么、AI 记忆与备忘录图片' },
];

export const ALL_SYNC_PARTS: SyncPartId[] = SYNC_PARTS.map(p => p.id);

export function isSyncPartId(raw: unknown): raw is SyncPartId {
  return typeof raw === 'string' && (ALL_SYNC_PARTS as string[]).includes(raw);
}

/** 清洗勾选结果：去重、去未知项、按 SYNC_PARTS 顺序排列 */
export function sanitizeSyncParts(raw: unknown): SyncPartId[] {
  if (!Array.isArray(raw)) return [];
  const picked = new Set<SyncPartId>();
  for (const item of raw) {
    if (isSyncPartId(item)) picked.add(item);
  }
  return ALL_SYNC_PARTS.filter(id => picked.has(id));
}

/**
 * 解析 query 里的 `parts=entries,todos`。
 * 空 / `all` → 全部（「整包」语义）；非法单项静默丢弃；结果为空时返回全部，避免
 * 客户端拼错参数就变成「传了个空壳」。
 */
export function parseSyncPartsQuery(raw: string | null | undefined): SyncPartId[] {
  if (raw === null || raw === undefined) return [...ALL_SYNC_PARTS];
  const text = raw.trim();
  if (text === '' || text.toLowerCase() === 'all') return [...ALL_SYNC_PARTS];
  const picked = sanitizeSyncParts(text.split(','));
  return picked.length > 0 ? picked : [...ALL_SYNC_PARTS];
}

/** 给界面 / 日志用的一行摘要：`条目与标签、待办` */
export function describeSyncParts(parts: SyncPartId[]): string {
  return SYNC_PARTS.filter(p => parts.includes(p.id)).map(p => p.label).join('、');
}
