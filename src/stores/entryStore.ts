/**
 * 条目状态管理
 *
 * v5.4.0：store 持有的是「瘦索引」（EntryIndex），只含列表/筛选字段 + 160 字预览。
 * 正文/附件路径不再常驻内存，随机页抽中或详情页打开时再按 id 取完整 Entry。
 */
import { create } from 'zustand';
import type { Attachment, Entry, EntryIndex, Tag } from '@/types';
import { getDatabase } from '@/services/database';

/**
 * 渐进加载的取消令牌（v6.1.0）
 * 后台补全可能持续几秒，期间刷新/重新登录会发起新一轮加载；
 * 旧循环必须自己退出，否则会把旧快照 set 回去。
 */
let entryIndexGeneration = 0;

/** 后台补全每页条数 */
const INDEX_PAGE_SIZE = 1000;
/** 中间结果每累计多少条 set 一次（避免几千次无谓渲染） */
const INDEX_FLUSH_EVERY = 5000;

/** 让出一帧：优先 requestIdleCallback，老 WebView 回落 setTimeout */
function nextIdle(): Promise<void> {
  return new Promise(resolve => {
    const ric = (globalThis as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }).requestIdleCallback;
    if (typeof ric === 'function') ric(() => resolve(), { timeout: 200 });
    else setTimeout(resolve, 16);
  });
}

/** 完整条目 → 瘦索引（新增条目时用） */
function toEntryIndex(entry: Entry): EntryIndex {
  return {
    id: entry.id,
    preview: (entry.content || '').slice(0, 160),
    source: entry.source,
    groupId: entry.groupId,
    isStarred: entry.isStarred,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    lastUsedAt: entry.lastUsedAt,
    copyCount: entry.copyCount,
    tags: entry.tags || [],
    attachmentCount: entry.attachments?.length || 0,
  };
}

/** 把 Partial<Entry> 的更新合并进瘦索引 */
function patchEntryIndex(index: EntryIndex, updates: Partial<Entry>): EntryIndex {
  return {
    ...index,
    preview: updates.content !== undefined ? updates.content.slice(0, 160) : index.preview,
    source: updates.source !== undefined ? updates.source : index.source,
    groupId: updates.groupId !== undefined ? updates.groupId : index.groupId,
    isStarred: updates.isStarred !== undefined ? updates.isStarred : index.isStarred,
    updatedAt: updates.updatedAt !== undefined ? updates.updatedAt : index.updatedAt,
    lastUsedAt: updates.lastUsedAt !== undefined ? updates.lastUsedAt : index.lastUsedAt,
    copyCount: updates.copyCount !== undefined ? updates.copyCount : index.copyCount,
    tags: updates.tags !== undefined ? updates.tags : index.tags,
    attachmentCount: updates.attachments !== undefined ? updates.attachments.length : index.attachmentCount,
  };
}

interface EntryStore {
  /** 瘦索引列表（不是完整正文） */
  entries: EntryIndex[];
  /** 是否已经完成一次全量索引加载（渐进式加载的第一批 50 条不算） */
  isFullyLoaded: boolean;
  currentEntry: Entry | null;
  isLoading: boolean;
  error: string | null;

  // 操作
  loadEntries: () => Promise<void>;
  /** 启动优化：先取最近 N 条索引，剩余全量索引在后台补齐 */
  loadEntriesProgressive: (firstBatch?: number) => Promise<void>;
  addEntry: (content: string, options?: { source?: string; groupId?: string; supplement?: string }) => Promise<Entry>;
  updateEntry: (id: string, updates: Partial<Entry>) => Promise<void>;
  deleteEntry: (id: string) => Promise<void>;
  toggleStar: (id: string) => Promise<void>;
  markAsUsed: (id: string) => Promise<void>;
  /** 仅同步 store 里的附件数量（编辑页加/删图片后调用，不重复写库） */
  setEntryAttachments: (id: string, attachments: Attachment[]) => void;
  /** 仅同步 store 里的标签列表（就地打标签后调用，不重复写库） */
  setEntryTags: (id: string, tags: Tag[]) => void;
  setCurrentEntry: (entry: Entry | null) => void;
  search: (keyword: string, options?: { tagIds?: string[]; isStarred?: boolean; hasAttachment?: boolean; modifiedAfter?: number; modifiedBefore?: number; limit?: number; offset?: number }) => Promise<Entry[]>;
  importEntries: (jsonText: string) => Promise<{ imported: number; skipped: number; total: number; errors: string[] }>;
}

export const useEntryStore = create<EntryStore>((set, get) => ({
  entries: [],
  isFullyLoaded: false,
  currentEntry: null,
  isLoading: false,
  error: null,

  loadEntries: async () => {
    entryIndexGeneration++;
    set({ isLoading: true, error: null });
    try {
      const db = await getDatabase();
      const entries = await db.getEntryIndexes();
      set({ entries, isFullyLoaded: true, isLoading: false });
    } catch (error) {
      set({ error: (error as Error).message, isLoading: false });
    }
  },

  /**
   * 两段式加载：
   * 1. 最近 N 条瘦索引（几十 KB），随机页第一屏先有牌；
   * 2. 后台按 1000 条/页补齐全量瘦索引（20k 条约 8~10MB），
   *    每页之间让出空闲帧，界面滚动/输入不被长任务卡住。
   */
  loadEntriesProgressive: async (firstBatch = 50) => {
    const generation = ++entryIndexGeneration;
    set({ isLoading: true, error: null });
    try {
      const db = await getDatabase();

      const recent = await db.getEntryIndexes(firstBatch);
      if (generation !== entryIndexGeneration) return;
      set({ entries: recent, isLoading: false });

      let all = recent;
      let offset = recent.length;
      let flushedAt = recent.length;
      // 首批都没填满，说明总共就这么多条
      while (recent.length >= firstBatch) {
        await nextIdle();
        if (generation !== entryIndexGeneration) return;
        const page = await db.getEntryIndexes(INDEX_PAGE_SIZE, offset);
        if (generation !== entryIndexGeneration) return;
        if (page.length === 0) break;
        all = all.concat(page);
        offset += page.length;
        if (page.length < INDEX_PAGE_SIZE) break;
        if (all.length - flushedAt >= INDEX_FLUSH_EVERY) {
          set({ entries: all });
          flushedAt = all.length;
        }
      }
      if (generation !== entryIndexGeneration) return;
      // 补全期间用户可能新建了条目：把快照里没有的实时条目并回最前面，别覆盖掉
      const seen = new Set(all.map(item => item.id));
      const live = get().entries.filter(item => !seen.has(item.id));
      set({ entries: live.length > 0 ? live.concat(all) : all, isFullyLoaded: true });
    } catch (error) {
      if (generation !== entryIndexGeneration) return;
      // 降级：退回全量索引
      try {
        const db = await getDatabase();
        const all = await db.getEntryIndexes();
        if (generation !== entryIndexGeneration) return;
        set({ entries: all, isFullyLoaded: true, isLoading: false });
      } catch (e) {
        set({ error: (e as Error).message, isLoading: false });
      }
    }
  },

  addEntry: async (content, options) => {
    const now = Date.now();
    const db = await getDatabase();
    const entry = await db.createEntry({
      id: `${now.toString(36)}_${Math.random().toString(36).slice(2, 11)}`,
      content,
      source: options?.source,
      groupId: options?.groupId,
      supplement: options?.supplement,
      isStarred: false,
      createdAt: now,
      updatedAt: now,
      copyCount: 0,
    });

    const index = toEntryIndex(entry);
    set(state => ({ entries: [index, ...state.entries] }));
    return entry;
  },

  updateEntry: async (id, updates) => {
    const db = await getDatabase();
    await db.updateEntry(id, updates);
    set(state => ({
      entries: state.entries.map(e => e.id === id ? patchEntryIndex(e, updates) : e),
      currentEntry: state.currentEntry?.id === id ? { ...state.currentEntry, ...updates } : state.currentEntry,
    }));
  },

  deleteEntry: async (id) => {
    const db = await getDatabase();
    await db.deleteEntry(id);
    set(state => ({
      entries: state.entries.filter(e => e.id !== id),
      currentEntry: state.currentEntry?.id === id ? null : state.currentEntry,
    }));
  },

  toggleStar: async (id) => {
    const entry = get().entries.find(e => e.id === id);
    if (!entry) return;

    const newStarred = !entry.isStarred;
    const db = await getDatabase();
    await db.updateEntry(id, { isStarred: newStarred });
    set(state => ({
      entries: state.entries.map(e => e.id === id ? { ...e, isStarred: newStarred } : e),
      currentEntry: state.currentEntry?.id === id ? { ...state.currentEntry, isStarred: newStarred } : state.currentEntry,
    }));
  },

  markAsUsed: async (id) => {
    const entry = get().entries.find(e => e.id === id);
    if (!entry) return;

    const now = Date.now();
    const newCount = (entry.copyCount || 0) + 1;
    const db = await getDatabase();
    await db.updateEntry(id, { lastUsedAt: now, copyCount: newCount });
    set(state => ({
      entries: state.entries.map(e => e.id === id ? { ...e, lastUsedAt: now, copyCount: newCount } : e),
      currentEntry: state.currentEntry?.id === id ? { ...state.currentEntry, lastUsedAt: now, copyCount: newCount } : state.currentEntry,
    }));
  },

  setEntryAttachments: (id, attachments) => set(state => ({
    entries: state.entries.map(e => e.id === id ? { ...e, attachmentCount: attachments.length } : e),
    currentEntry: state.currentEntry?.id === id
      ? { ...state.currentEntry, attachments }
      : state.currentEntry,
  })),

  setEntryTags: (id, tags) => set(state => ({
    entries: state.entries.map(e => e.id === id ? { ...e, tags } : e),
    currentEntry: state.currentEntry?.id === id
      ? { ...state.currentEntry, tags }
      : state.currentEntry,
  })),

  setCurrentEntry: (entry) => set({ currentEntry: entry }),

  search: async (keyword, options) => {
    const db = await getDatabase();
    return db.searchEntries(keyword, options);
  },

  importEntries: async (jsonText) => {
    const { incrementalImport } = await import('@/utils/import');
    const result = await incrementalImport(jsonText);
    // 刷新本地缓存
    await get().loadEntries();
    return result;
  },
}));
