/**
 * 数据库服务接口
 */
import type { Entry, EntryIndex, Tag, Group, Link, Settings, Attachment, Todo, TodoTag, TodoTemplate, TodoTemplateItem, TodoSearchTimeFilter } from '@/types';

/** 对话历史会话（v2.0.0 新增；v2.11.0 增思考模式持久化字段） */
export interface ChatSession {
  id: string;
  title: string;
  messages: unknown[];  // ChatMessage[] 但为避免循环依赖用 unknown[]
  /** 消息条数（摘要列表用；完整会话里应等于 messages.length） */
  messageCount?: number;
  createdAt: number;
  updatedAt: number;
  model?: string;
  mcpEnabledTools?: string[];
  mcpSearchResults?: { entryId: string; content: string; source?: string }[];
  /** 该对话的深度思考开关（v2.11.0） */
  thinkingEnabled?: boolean;
  /** 该对话的思考强度（v2.11.0；避免循环依赖用字面量类型） */
  thinkingEffort?: 'high' | 'max';
}

/** 会话摘要（不含 messages，进入聊天页先读这个） */
export interface ChatSessionSummary {
  id: string;
  title: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  model?: string;
  mcpEnabledTools?: string[];
  mcpSearchResults?: { entryId: string; content: string; source?: string }[];
  thinkingEnabled?: boolean;
  thinkingEffort?: 'high' | 'max';
}

export interface IDatabaseService {
  init(): Promise<void>;

  // 条目操作
  createEntry(entry: Omit<Entry, 'tags' | 'attachments'>): Promise<Entry>;
  getAllEntries(): Promise<Entry[]>;
  /**
   * 条目瘦索引（只含列表字段 + 160 字预览）。
   * @param limit 只取最近 N 条；不传取全部
   * @param offset 分页偏移（配合 limit 做后台分页补全）
   */
  getEntryIndexes(limit?: number, offset?: number): Promise<EntryIndex[]>;
  /** 按 id 批量取完整条目（正文/标签/附件），用于随机页抽中后按需加载 */
  getEntriesByIds(ids: string[]): Promise<Entry[]>;
  getEntryById(id: string): Promise<Entry | null>;
  updateEntry(id: string, updates: Partial<Entry>): Promise<void>;
  deleteEntry(id: string): Promise<void>;
  /** 批量删除条目并显式清理关联表（不依赖 SQLite 外键开关） */
  deleteEntries(ids: string[]): Promise<void>;
  searchEntries(keyword: string, options?: {
    tagIds?: string[];
    isStarred?: boolean;
    hasAttachment?: boolean;
    modifiedAfter?: number;
    modifiedBefore?: number;
    /**
     * 只返回前 N 条（排序后截断），用于搜索页/大结果集；不传则返回全部。
     * 带关键词 + limit 时实现会先在 SQL 层截「最近 2000 条命中」候选再排序，
     * 需要全量命中的调用方不要传 limit。
     */
    limit?: number;
    /** 分页偏移（配合 limit 使用，用于搜索页「加载更多」） */
    offset?: number;
  }): Promise<Entry[]>;
  getRecentEntries(limit: number): Promise<Entry[]>;
  /** 条目总数 + 正文字节数（数据管理仪表用，避免把全量正文读进 JS） */
  getEntryStats(): Promise<{ count: number; bytes: number }>;

  // 标签操作
  createTag(name: string, options?: { id?: string; isSmart?: boolean; searchCriteria?: { keyword?: string; tagIds?: string[]; isStarred?: boolean; hasAttachment?: boolean } }): Promise<Tag>;
  getAllTags(): Promise<Tag[]>;
  getTagsByEntryId(entryId: string): Promise<Tag[]>;
  addTagToEntry(entryId: string, tagId: string): Promise<void>;
  removeTagFromEntry(entryId: string, tagId: string): Promise<void>;
  deleteTag(tagId: string): Promise<void>;
  renameTag(tagId: string, newName: string): Promise<void>;
  /** 每个标签下的条目数（一次 GROUP BY，替代逐标签全量查询） */
  getTagCounts(): Promise<Map<string, number>>;
  /** 每个分组下的条目数 */
  getGroupCounts(): Promise<Map<string, number>>;
  /** 某标签下的条目 id（合并标签用，不读正文/标签/附件） */
  getEntryIdsByTagId(tagId: string): Promise<string[]>;
  /** 批量给条目加同一个标签 */
  addTagsToEntries(entryIds: string[], tagId: string): Promise<void>;
  /** 批量从条目移除同一个标签 */
  removeTagFromEntries(entryIds: string[], tagId: string): Promise<void>;
  /** 批量设置条目分组（null = 清空分组） */
  setGroupForEntries(entryIds: string[], groupId: string | null): Promise<void>;

  // 连线操作
  createLink(sourceId: string, targetId: string, description?: string, options?: { id?: string }): Promise<Link>;
  getLinksByEntryId(entryId: string): Promise<Link[]>;
  /** 全量连线（备份用，避免逐条查询 N+1） */
  getAllLinks(): Promise<Link[]>;
  deleteLink(linkId: string): Promise<void>;

  // 组操作
  createGroup(name: string, options?: { id?: string }): Promise<Group>;
  getAllGroups(): Promise<Group[]>;
  updateGroup(groupId: string, updates: Partial<Group>): Promise<void>;
  deleteGroup(groupId: string): Promise<void>;

  // 图片附件操作
  // id 可选传入：导入/同步场景下复用源设备 id，便于跨设备按需拉取原图
  addAttachment(attachment: Omit<Attachment, 'id'> & { id?: string }): Promise<Attachment>;
  getAttachmentsByEntryId(entryId: string): Promise<Attachment[]>;
  /** 批量取多个条目的附件（删除条目时清理文件用） */
  getAttachmentsByEntryIds(entryIds: string[]): Promise<Attachment[]>;
  getAllAttachments(): Promise<Attachment[]>;
  deleteAttachment(attachmentId: string): Promise<void>;
  deleteAttachmentsByEntryId(entryId: string): Promise<void>;
  updateAttachmentSort(attachmentIds: string[], sortOrder: number[]): Promise<void>;

  /* ===== 通用 SQL 入口（v6.4.0 媒体库专用）=====
   * 为什么开这个口子：媒体库要维护自己的两张表（media / media_ref），
   * 往 IDatabaseService 上挂十几个 mediaXxx 方法会把接口撑得更肿，
   * 而这一层本来就只是「有没有连接」的门面。
   *
   * 约定：**只给 services/mediaVault.ts 用**，业务代码别拿它绕开领域方法。
   * web 端没有 SQL（WebDatabase 走 localStorage），实现为静默空跑，
   * 媒体库那边据此降级成「不去重、只按路径存」。
   */
  rawRun(sql: string, values?: unknown[]): Promise<void>;
  rawAll<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<T[]>;

  // 扩展查询
  getEntriesByTagId(tagId: string): Promise<Entry[]>;
  getEntriesByGroupId(groupId: string): Promise<Entry[]>;
  getAllContentHashes(): Promise<Set<string>>;

  // 设置操作
  getSettings(): Promise<Settings | null>;
  saveSettings(settings: Settings): Promise<void>;

  // 对话历史操作（v2.0.0 新增）
  saveChatSession(session: ChatSession): Promise<void>;
  getAllChatSessions(): Promise<ChatSession[]>;
  /** 只读会话摘要（标题/条数/时间/模型），不解析 messages */
  getChatSessionSummaries(): Promise<ChatSessionSummary[]>;
  /** 按 id 读单个完整会话（切换会话时按需加载） */
  getChatSession(id: string): Promise<ChatSession | null>;
  /** 只更新会话元信息，不碰 messages（摘要态重命名/换模型/工具开关） */
  updateChatSessionMeta(id: string, patch: {
    title?: string;
    model?: string;
    mcpEnabledTools?: string[];
    mcpSearchResults?: { entryId: string; content: string; source?: string }[];
    thinkingEnabled?: boolean;
    thinkingEffort?: 'high' | 'max';
    updatedAt?: number;
  }): Promise<void>;
  deleteChatSession(id: string): Promise<void>;
  deleteAllChatSessions(): Promise<void>;
}

/**
 * 待办数据库服务接口（独立数据层）
 */
export interface ITodoDatabaseService {
  init(): Promise<void>;

  // 待办 CRUD
  createTodo(todo: Omit<Todo, 'id'> & { id?: string }): Promise<Todo>;
  getTodoById(id: string): Promise<Todo | null>;
  updateTodo(id: string, updates: Partial<Todo>): Promise<void>;
  /** 软删除：移入回收站 */
  deleteTodo(id: string): Promise<void>;
  /** 恢复回收站中的待办 */
  restoreTodo(id: string): Promise<void>;
  /** 彻底删除 */
  permanentDeleteTodo(id: string): Promise<void>;
  /** 清空回收站 */
  emptyRecycleBin(): Promise<void>;
  /** 获取某日的待办 */
  getTodosByDate(folderDate: string): Promise<Todo[]>;
  /** 获取所有未删除的待办 */
  getAllTodos(options?: { includeDeleted?: boolean }): Promise<Todo[]>;
  /**
   * 获取所有「未完成」待办（status='pending' 且未删除）
   * 首页顶部卡片 / 待办页日期选项只需要这个子集，避免全量拉取
   */
  getPendingTodos(): Promise<Todo[]>;
  /**
   * 获取所有「未完成」待办涉及的 folder_date 去重列表
   * 待办页日期栏目只需要日期字符串，无需拉回整行数据
   */
  getPendingFolderDates(): Promise<string[]>;
  /** 获取回收站中的待办 */
  getDeletedTodos(): Promise<Todo[]>;
  /** 搜索待办 */
  searchTodos(keyword: string, timeFilter: TodoSearchTimeFilter): Promise<Todo[]>;
  /** 批量更新时间 */
  batchUpdateTime(ids: string[], offsetMs: number): Promise<void>;
  /** 批量添加标签 */
  batchAddTags(ids: string[], tagIds: string[]): Promise<void>;

  // 待办标签
  createTodoTag(name: string, color?: string, options?: { id?: string }): Promise<TodoTag>;
  getAllTodoTags(): Promise<TodoTag[]>;
  updateTodoTag(tagId: string, updates: Partial<TodoTag>): Promise<void>;
  deleteTodoTag(tagId: string): Promise<void>;
  setTodoTags(todoId: string, tagIds: string[]): Promise<void>;

  // 模板
  createTemplate(name: string, options?: { id?: string }): Promise<TodoTemplate>;
  getAllTemplates(): Promise<TodoTemplate[]>;
  getTemplateById(id: string): Promise<TodoTemplate | null>;
  updateTemplate(id: string, updates: Partial<TodoTemplate>): Promise<void>;
  deleteTemplate(id: string): Promise<void>;
  getTemplateItems(templateId: string): Promise<TodoTemplateItem[]>;
  /** 全量模板条目（备份用，避免逐模板查询 N+1） */
  getAllTemplateItems(): Promise<TodoTemplateItem[]>;
  addTemplateItem(item: Omit<TodoTemplateItem, 'id'> & { id?: string }): Promise<TodoTemplateItem>;
  updateTemplateItem(id: string, updates: Partial<TodoTemplateItem>): Promise<void>;
  deleteTemplateItem(id: string): Promise<void>;
  /** 将模板应用到指定日期 */
  importTemplateToDate(templateId: string, folderDate: string): Promise<Todo[]>;
}
