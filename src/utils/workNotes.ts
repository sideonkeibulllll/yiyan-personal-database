/**
 * 作品笔记三件套的**唯一定义源**（v5.6.1）
 *
 * 为什么要单独一个文件：这些名字原来散在四处各写一遍 ——
 * `workLibrary.NON_ENTRY_FILES`、`workLibrary.NOTE_FILES`、`workLibrary.WORK_NOTE_FILES`、
 * `seedWorkNotes()` 里的硬编码。想多认一个笔记名就得改四处，漏一处口径就分叉。
 *
 * 三个文件的分工（别再混）：
 * - `guide.md`  → 给 AI 的开发细则（资源路径 / yiyanAI 用法 / 记录约定）
 * - `README.md` → 给人的说明（这是什么、怎么用、目录结构）
 * - `memory.md` → 给**未来的 AI** 的进度笔记（做到哪、试过什么不行、坑在哪）
 */

export const WORK_GUIDE_FILE = 'guide.md';
export const WORK_README_FILE = 'README.md';
export const WORK_MEMORY_FILE = 'memory.md';

/** 顺序即详情页折叠组里的展示顺序 */
export const WORK_NOTE_FILES = [WORK_GUIDE_FILE, WORK_README_FILE, WORK_MEMORY_FILE] as const;

const NOTE_SET = new Set<string>(WORK_NOTE_FILES.map(name => name.toLowerCase()));

/**
 * 是不是笔记文件。
 *
 * 只认**作品根目录**的文件名：`assets/readme.md` 是作品自己的素材，不算笔记。
 */
export function isNoteFile(path: string): boolean {
  const p = (path || '').replace(/\\/g, '/').trim().toLowerCase();
  if (!p || p.includes('/')) return false;
  return NOTE_SET.has(p);
}
