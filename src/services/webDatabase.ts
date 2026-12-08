/**
 * Web 平台数据库服务
 * 使用 localStorage 存储，便于开发和测试
 */
import type { Entry, EntryIndex, Tag, Group, Link, Settings, Attachment } from '@/types';
import type { IDatabaseService, ChatSession, ChatSessionSummary } from './types';
import { splitKeywords, rankAndFilter, relevanceScore } from '@/utils/searchRank';

/** Simple content hash for deduplication */
function simpleContentHash(content: string): string {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

class WebDatabaseService implements IDatabaseService {
  private isInitialized = false;

  async init(): Promise<void> {
    if (this.isInitialized) return;
    this.isInitialized = true;
  }

  // ==================== 条目操作 ====================

  async createEntry(entry: Omit<Entry, 'tags' | 'attachments'>): Promise<Entry> {
    const entries = this.getEntriesFromStorage();
    const newEntry: Entry = { ...entry, tags: [], attachments: [] };
    entries.unshift(newEntry);
    this.saveEntriesToStorage(entries);
    return newEntry;
  }

  async getAllEntries(): Promise<Entry[]> {
    const entries = this.getEntriesFromStorage();
    this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getEntryIndexes(limit?: number, offset?: number): Promise<EntryIndex[]> {
    let entries = this.getEntriesFromStorage();
    const start = typeof offset === 'number' && offset > 0 ? offset : 0;
    if (start > 0) {
      entries = entries.slice(start, typeof limit === 'number' && limit > 0 ? start + limit : undefined);
    } else if (typeof limit === 'number' && limit > 0) {
      entries = entries.slice(0, limit);
    }
    this.fillAttachmentsForEntries(entries);
    return entries.map(entry => ({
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
    }));
  }

  async getEntriesByIds(ids: string[]): Promise<Entry[]> {
    if (ids.length === 0) return [];
    const wanted = new Set(ids);
    const entries = this.getEntriesFromStorage().filter(entry => wanted.has(entry.id));
    this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getEntryById(id: string): Promise<Entry | null> {
    const entries = this.getEntriesFromStorage();
    const entry = entries.find(e => e.id === id) || null;
    if (entry) {
      entry.attachments = this.getAttachmentsFromStorage().filter(a => a.entryId === id);
    }
    return entry;
  }

  async updateEntry(id: string, updates: Partial<Entry>): Promise<void> {
    const entries = this.getEntriesFromStorage();
    const index = entries.findIndex(e => e.id === id);
    if (index !== -1) {
      // v2.10.0: 对齐原生端语义 —— 任何更新都刷新 updated_at。
      // 云端增量备份（updatedAt > lastBackupTs）与搜索页「修改时间」筛选都依赖它；
      // 此前不刷新会导致 web 端改过的旧条目在两端行为不一致。
      entries[index] = { ...entries[index], ...updates, updatedAt: Date.now() };
      this.saveEntriesToStorage(entries);
    }
  }

  async deleteEntry(id: string): Promise<void> {
    await this.deleteEntries([id]);
  }

  async deleteEntries(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const wanted = new Set(ids);
    this.saveEntriesToStorage(this.getEntriesFromStorage().filter(e => !wanted.has(e.id)));
    this.saveAttachmentsToStorage(
      this.getAttachmentsFromStorage().filter(a => !wanted.has(a.entryId))
    );
    this.saveLinksToStorage(
      this.getLinksFromStorage().filter(l => !wanted.has(l.sourceId) && !wanted.has(l.targetId))
    );
  }

  async getEntryStats(): Promise<{ count: number; bytes: number }> {
    const entries = this.getEntriesFromStorage();
    let bytes = 0;
    for (const entry of entries) bytes += new Blob([entry.content || '']).size;
    return { count: entries.length, bytes };
  }

  async searchEntries(keyword: string, options?: { tagIds?: string[]; isStarred?: boolean; hasAttachment?: boolean; modifiedAfter?: number; modifiedBefore?: number; limit?: number; offset?: number }): Promise<Entry[]> {
    let entries = this.getEntriesFromStorage();
    // 搜索词：空格分隔为多关键词（AND 语义），命中范围 = 正文 / 来源 / 补充
    const keywords = keyword ? splitKeywords(keyword) : [];

    if (keywords.length > 0) {
      const lowered = keywords.map(k => k.toLowerCase());
      entries = entries.filter(e =>
        lowered.every(kw =>
          e.content.toLowerCase().includes(kw) ||
          (e.source && e.source.toLowerCase().includes(kw)) ||
          (e.supplement && e.supplement.toLowerCase().includes(kw))
        )
      );
    }

    if (options?.tagIds && options.tagIds.length > 0) {
      entries = entries.filter(e => e.tags?.some(t => options.tagIds!.includes(t.id)));
    }

    if (options?.isStarred !== undefined) {
      entries = entries.filter(e => e.isStarred === options.isStarred);
    }

    // v2.10.0: 「修改时间」范围筛选（按 updatedAt，闭区间）
    if (options?.modifiedAfter !== undefined) {
      entries = entries.filter(e => (e.updatedAt || e.createdAt) >= options.modifiedAfter!);
    }
    if (options?.modifiedBefore !== undefined) {
      entries = entries.filter(e => (e.updatedAt || e.createdAt) <= options.modifiedBefore!);
    }

    this.fillAttachmentsForEntries(entries);

    if (options?.hasAttachment !== undefined) {
      entries = entries.filter(e => (e.attachments && e.attachments.length > 0) === options.hasAttachment);
    }

    // 相关度排序（有搜索词时）：位置 / 次数 / 字段权重 + 星标与新鲜度微调
    if (keywords.length > 0) {
      entries = rankAndFilter(entries, e => relevanceScore(
        [
          { text: e.content, weight: 100 },
          { text: e.source, weight: 45 },
          { text: e.supplement, weight: 40 },
        ],
        keywords,
        { starred: e.isStarred, timestamp: e.updatedAt || e.createdAt },
      ));
    }
    const offset = options?.offset !== undefined && options.offset > 0 ? options.offset : 0;
    if (options?.limit !== undefined && options.limit > 0) {
      entries = entries.slice(offset, offset + options.limit);
    } else if (offset > 0) {
      entries = entries.slice(offset);
    }
    return entries;
  }

  async getRecentEntries(limit: number): Promise<Entry[]> {
    const entries = this.getEntriesFromStorage().slice(0, limit);
    this.fillAttachmentsForEntries(entries);
    return entries;
  }

  // ==================== 图片附件操作 ====================

  async addAttachment(attachment: Omit<Attachment, 'id'> & { id?: string }): Promise<Attachment> {
    const attachments = this.getAttachmentsFromStorage();
    const full: Attachment = { ...attachment, id: attachment.id || this.generateId() };
    attachments.push(full);
    this.saveAttachmentsToStorage(attachments);
    return full;
  }

  async getAttachmentsByEntryId(entryId: string): Promise<Attachment[]> {
    return this.getAttachmentsFromStorage()
      .filter(a => a.entryId === entryId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt);
  }

  async getAttachmentsByEntryIds(entryIds: string[]): Promise<Attachment[]> {
    if (entryIds.length === 0) return [];
    const wanted = new Set(entryIds);
    return this.getAttachmentsFromStorage().filter(a => wanted.has(a.entryId));
  }

  async getAllAttachments(): Promise<Attachment[]> {
    return this.getAttachmentsFromStorage();
  }

  async deleteAttachment(attachmentId: string): Promise<void> {
    const attachments = this.getAttachmentsFromStorage();
    this.saveAttachmentsToStorage(attachments.filter(a => a.id !== attachmentId));
  }

  async deleteAttachmentsByEntryId(entryId: string): Promise<void> {
    const attachments = this.getAttachmentsFromStorage();
    this.saveAttachmentsToStorage(attachments.filter(a => a.entryId !== entryId));
  }

  async updateAttachmentSort(attachmentIds: string[], sortOrder: number[]): Promise<void> {
    if (attachmentIds.length !== sortOrder.length) {
      throw new Error('attachmentIds 和 sortOrder 长度不一致');
    }    const attachments = this.getAttachmentsFromStorage();
    const idToOrder = new Map<string, number>();
    for (let i = 0; i < attachmentIds.length; i++) {
      idToOrder.set(attachmentIds[i], sortOrder[i]);
    }
    for (const att of attachments) {
      if (idToOrder.has(att.id)) {
        att.sortOrder = idToOrder.get(att.id)!;
      }
    }
    this.saveAttachmentsToStorage(attachments);
  }

  // ==================== 标签操作 ====================

  async createTag(name: string, options?: { id?: string; isSmart?: boolean; searchCriteria?: { keyword?: string; tagIds?: string[]; isStarred?: boolean } }): Promise<Tag> {
    const tags = this.getTagsFromStorage();
    // 显式指定 id 时（恢复场景）先按 id 去重，避免重复导入
    if (options?.id && tags.some(t => t.id === options.id)) {
      return tags.find(t => t.id === options.id)!;
    }
    const existing = tags.find(t => t.name === name && !t.isSmart && !options?.isSmart);
    if (existing && !options?.isSmart) return existing;

    const tag: Tag = {
      id: options?.id || this.generateId(),
      name,
      createdAt: Date.now(),
      ...(options?.isSmart ? { isSmart: true, searchCriteria: options.searchCriteria } : {}),
    };
    tags.unshift(tag);
    this.saveTagsToStorage(tags);
    return tag;
  }

  async getAllTags(): Promise<Tag[]> {
    return this.getTagsFromStorage();
  }

  async getTagsByEntryId(entryId: string): Promise<Tag[]> {
    const entries = this.getEntriesFromStorage();
    const entry = entries.find(e => e.id === entryId);
    return entry?.tags || [];
  }

  async addTagToEntry(entryId: string, tagId: string): Promise<void> {
    const entries = this.getEntriesFromStorage();
    const tags = this.getTagsFromStorage();
    const entry = entries.find(e => e.id === entryId);
    const tag = tags.find(t => t.id === tagId);

    if (entry && tag && !entry.tags?.find(t => t.id === tagId)) {
      entry.tags = [...(entry.tags || []), tag];
      this.saveEntriesToStorage(entries);
    }
  }

  async removeTagFromEntry(entryId: string, tagId: string): Promise<void> {
    const entries = this.getEntriesFromStorage();
    const entry = entries.find(e => e.id === entryId);

    if (entry) {
      entry.tags = entry.tags?.filter(t => t.id !== tagId) || [];
      this.saveEntriesToStorage(entries);
    }
  }

  async deleteTag(tagId: string): Promise<void> {
    const tags = this.getTagsFromStorage();
    const filtered = tags.filter(t => t.id !== tagId);
    this.saveTagsToStorage(filtered);

    // 同时从所有条目中移除该标签
    const entries = this.getEntriesFromStorage();
    entries.forEach(entry => {
      entry.tags = entry.tags?.filter(t => t.id !== tagId) || [];
    });
    this.saveEntriesToStorage(entries);
  }

  async getTagCounts(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const entry of this.getEntriesFromStorage()) {
      for (const tag of entry.tags || []) {
        counts.set(tag.id, (counts.get(tag.id) || 0) + 1);
      }
    }
    return counts;
  }

  async getGroupCounts(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const entry of this.getEntriesFromStorage()) {
      if (entry.groupId) counts.set(entry.groupId, (counts.get(entry.groupId) || 0) + 1);
    }
    return counts;
  }

  async getEntryIdsByTagId(tagId: string): Promise<string[]> {
    return this.getEntriesFromStorage()
      .filter(e => e.tags?.some(t => t.id === tagId))
      .map(e => e.id);
  }

  async addTagsToEntries(entryIds: string[], tagId: string): Promise<void> {
    if (entryIds.length === 0) return;
    const wanted = new Set(entryIds);
    const tags = this.getTagsFromStorage();
    const tag = tags.find(t => t.id === tagId);
    if (!tag) return;
    const entries = this.getEntriesFromStorage();
    for (const entry of entries) {
      if (!wanted.has(entry.id)) continue;
      if (!entry.tags?.some(t => t.id === tagId)) {
        entry.tags = [...(entry.tags || []), tag];
      }
    }
    this.saveEntriesToStorage(entries);
  }

  async removeTagFromEntries(entryIds: string[], tagId: string): Promise<void> {
    if (entryIds.length === 0) return;
    const wanted = new Set(entryIds);
    const entries = this.getEntriesFromStorage();
    for (const entry of entries) {
      if (!wanted.has(entry.id)) continue;
      entry.tags = entry.tags?.filter(t => t.id !== tagId) || [];
    }
    this.saveEntriesToStorage(entries);
  }

  async setGroupForEntries(entryIds: string[], groupId: string | null): Promise<void> {
    if (entryIds.length === 0) return;
    const wanted = new Set(entryIds);
    const now = Date.now();
    const entries = this.getEntriesFromStorage();
    for (const entry of entries) {
      if (!wanted.has(entry.id)) continue;
      entry.groupId = groupId ?? undefined;
      entry.updatedAt = now;
    }
    this.saveEntriesToStorage(entries);
  }

  async renameTag(tagId: string, newName: string): Promise<void> {
    const tags = this.getTagsFromStorage();
    const tag = tags.find(t => t.id === tagId);
    if (tag) {
      tag.name = newName;
      this.saveTagsToStorage(tags);
    }

    // 同时更新所有条目中的标签名
    const entries = this.getEntriesFromStorage();
    entries.forEach(entry => {
      entry.tags?.forEach(t => {
        if (t.id === tagId) t.name = newName;
      });
    });
    this.saveEntriesToStorage(entries);
  }

  // ==================== 连线操作 ====================

  async createLink(sourceId: string, targetId: string, description?: string, options?: { id?: string }): Promise<Link> {
    const links = this.getLinksFromStorage();
    const link: Link = {
      id: options?.id || this.generateId(),
      sourceId,
      targetId,
      description,
      createdAt: Date.now(),
    };
    links.unshift(link);
    this.saveLinksToStorage(links);
    return link;
  }

  async getLinksByEntryId(entryId: string): Promise<Link[]> {
    const links = this.getLinksFromStorage();
    return links.filter(l => l.sourceId === entryId || l.targetId === entryId);
  }

  async getAllLinks(): Promise<Link[]> {
    return this.getLinksFromStorage();
  }

  async deleteLink(linkId: string): Promise<void> {
    const links = this.getLinksFromStorage();
    const filtered = links.filter(l => l.id !== linkId);
    this.saveLinksToStorage(filtered);
  }

  // ==================== 组操作 ====================

  async createGroup(name: string, options?: { id?: string }): Promise<Group> {
    const groups = this.getGroupsFromStorage();
    const group: Group = {
      id: options?.id || this.generateId(),
      name,
      sortOrder: groups.length,
    };
    groups.push(group);
    this.saveGroupsToStorage(groups);
    return group;
  }

  async getAllGroups(): Promise<Group[]> {
    return this.getGroupsFromStorage();
  }

  async updateGroup(groupId: string, updates: Partial<Group>): Promise<void> {
    const groups = this.getGroupsFromStorage();
    const index = groups.findIndex(g => g.id === groupId);
    if (index !== -1) {
      groups[index] = { ...groups[index], ...updates };
      this.saveGroupsToStorage(groups);
    }
  }

  async deleteGroup(groupId: string): Promise<void> {
    const groups = this.getGroupsFromStorage();
    this.saveGroupsToStorage(groups.filter(g => g.id !== groupId));
    const entries = this.getEntriesFromStorage();
    let changed = false;
    for (const entry of entries) {
      if (entry.groupId === groupId) {
        entry.groupId = undefined;
        changed = true;
      }
    }
    if (changed) this.saveEntriesToStorage(entries);
  }

  async getEntriesByTagId(tagId: string): Promise<Entry[]> {
    const entries = this.getEntriesFromStorage().filter(e => e.tags?.some(t => t.id === tagId));
    this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getEntriesByGroupId(groupId: string): Promise<Entry[]> {
    const entries = this.getEntriesFromStorage().filter(e => e.groupId === groupId);
    this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getAllContentHashes(): Promise<Set<string>> {
    const entries = this.getEntriesFromStorage();
    const hashes = new Set<string>();
    for (const entry of entries) {
      const hash = simpleContentHash(entry.content);
      hashes.add(hash);
    }
    return hashes;
  }

  // ==================== 设置操作 ====================

  async getSettings(): Promise<Settings | null> {
    try {
      const data = localStorage.getItem('yiyan_settings');
      return data ? JSON.parse(data) as Settings : null;
    } catch {
      return null;
    }
  }

  async saveSettings(settings: Settings): Promise<void> {
    localStorage.setItem('yiyan_settings', JSON.stringify(settings));
  }

  // ==================== 对话历史操作 ====================

  async saveChatSession(session: ChatSession): Promise<void> {
    const sessions = this.getChatSessionsFromStorage();
    const normalized = { ...session, messageCount: session.messages.length };
    const index = sessions.findIndex(s => s.id === session.id);
    if (index >= 0) {
      sessions[index] = normalized;
    } else {
      sessions.unshift(normalized);
    }
    this.saveChatSessionsToStorage(sessions);
  }

  async getAllChatSessions(): Promise<ChatSession[]> {
    return this.getChatSessionsFromStorage().sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getChatSessionSummaries(): Promise<ChatSessionSummary[]> {
    return this.getChatSessionsFromStorage()
      .map(session => ({
        id: session.id,
        title: session.title,
        messageCount: session.messageCount ?? session.messages.length,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        model: session.model,
        mcpEnabledTools: session.mcpEnabledTools,
        mcpSearchResults: session.mcpSearchResults,
        thinkingEnabled: session.thinkingEnabled,
        thinkingEffort: session.thinkingEffort,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getChatSession(id: string): Promise<ChatSession | null> {
    return this.getChatSessionsFromStorage().find(session => session.id === id) || null;
  }

  async updateChatSessionMeta(id: string, patch: {
    title?: string;
    model?: string;
    mcpEnabledTools?: string[];
    mcpSearchResults?: { entryId: string; content: string; source?: string }[];
    thinkingEnabled?: boolean;
    thinkingEffort?: 'high' | 'max';
    updatedAt?: number;
  }): Promise<void> {
    const sessions = this.getChatSessionsFromStorage();
    const index = sessions.findIndex(session => session.id === id);
    if (index < 0) return;
    sessions[index] = {
      ...sessions[index],
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.saveChatSessionsToStorage(sessions);
  }

  async deleteChatSession(id: string): Promise<void> {
    const sessions = this.getChatSessionsFromStorage().filter(s => s.id !== id);
    this.saveChatSessionsToStorage(sessions);
  }

  async deleteAllChatSessions(): Promise<void> {
    this.saveChatSessionsToStorage([]);
  }

  private getChatSessionsFromStorage(): ChatSession[] {
    try {
      const data = localStorage.getItem('yiyan_chat_sessions_db');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  private saveChatSessionsToStorage(sessions: ChatSession[]): void {
    try { localStorage.setItem('yiyan_chat_sessions_db', JSON.stringify(sessions)); } catch { /* ignore */ }
  }

  // ==================== 存储工具 ====================

  private getEntriesFromStorage(): Entry[] {
    try {
      const data = localStorage.getItem('yiyan_entries');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  private saveEntriesToStorage(entries: Entry[]): void {
    localStorage.setItem('yiyan_entries', JSON.stringify(entries));
  }

  private getTagsFromStorage(): Tag[] {
    try {
      const data = localStorage.getItem('yiyan_tags');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  private saveTagsToStorage(tags: Tag[]): void {
    localStorage.setItem('yiyan_tags', JSON.stringify(tags));
  }

  private getLinksFromStorage(): Link[] {
    try {
      const data = localStorage.getItem('yiyan_links');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  private saveLinksToStorage(links: Link[]): void {
    localStorage.setItem('yiyan_links', JSON.stringify(links));
  }

  private getGroupsFromStorage(): Group[] {
    try {
      const data = localStorage.getItem('yiyan_groups');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  private saveGroupsToStorage(groups: Group[]): void {
    localStorage.setItem('yiyan_groups', JSON.stringify(groups));
  }

  private getAttachmentsFromStorage(): Attachment[] {
    try {
      const data = localStorage.getItem('yiyan_attachments');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  private saveAttachmentsToStorage(attachments: Attachment[]): void {
    localStorage.setItem('yiyan_attachments', JSON.stringify(attachments));
  }

  /** 批量为 entries 填充 attachments */
  private fillAttachmentsForEntries(entries: Entry[]): void {
    if (entries.length === 0) return;
    const all = this.getAttachmentsFromStorage();
    const map = new Map<string, Attachment[]>();
    for (const att of all) {
      const list = map.get(att.entryId) || [];
      list.push(att);
      map.set(att.entryId, list);
    }
    for (const e of entries) {
      const list = (map.get(e.id) || []).slice().sort(
        (a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt
      );
      e.attachments = list;
    }
  }

  private generateId(): string {
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
  }

  /* ===== 通用 SQL 入口（v6.4.0 媒体库专用，见 types.ts 的说明）=====
   * web 端没有 SQL（整套走 localStorage），这里刻意「静默空跑」而不是抛错：
   * 媒体库据此降级为「不去重、只按路径存」，网页版依旧能用，只是没有哈希索引。
   * 本应用只做安卓端，这条路径不属于主战场。
   */

  async rawRun(_sql: string, _values?: unknown[]): Promise<void> {
    /* no-op */
  }

  async rawAll<T = Record<string, unknown>>(_sql: string, _values?: unknown[]): Promise<T[]> {
    return [];
  }
}

export { WebDatabaseService };
export default WebDatabaseService;
