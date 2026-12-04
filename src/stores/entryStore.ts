/**
 * 条目状态管理
 *
 * v5.4.0：store 持有的是「瘦索引」（EntryIndex），只含列表/筛选字段 + 160 字预览。
 * 正文/附件路径不再常驻内存，随机页抽中或详情页打开时再按 id 取完整 Entry。
 */
import { create } from 'zustand';
import type { Attachment, Entry, EntryIndex, Tag } from '@/types';
import { getDatabase } from '@/services/database';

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
   * 2. 后台补齐全量瘦索引（20k 条约 8~10MB，而不是全量正文 33MB）。
   */
  loadEntriesProgressive: async (firstBatch = 50) => {
    set({ isLoading: true, error: null });
    try {
      const db = await getDatabase();

      const recent = await db.getEntryIndexes(firstBatch);
      set({ entries: recent, isLoading: false });

      const all = await db.getEntryIndexes();
      if (all.length > recent.length) {
        set({ entries: all, isFullyLoaded: true });
      } else {
        set({ isFullyLoaded: true });
      }
    } catch (error) {
      // 降级：任一步失败都退回全量索引
      try {
        const db = await getDatabase();
        set({ entries: await db.getEntryIndexes(), isFullyLoaded: true, isLoading: false });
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
