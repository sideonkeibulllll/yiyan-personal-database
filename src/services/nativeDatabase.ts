/**
 * 原生平台数据库服务
 * 使用 Capacitor SQLite
 */
import { Capacitor } from '@capacitor/core';
import { CapacitorSQLite, SQLiteConnection, SQLiteDBConnection } from '@capacitor-community/sqlite';
import type { Entry, EntryIndex, Tag, Group, Link, Settings, Attachment } from '@/types';
import type { IDatabaseService, ChatSession, ChatSessionSummary } from './types';
import { getSharedSQLiteConnection } from './sharedSQLite';
import { splitKeywords, escapeLike, rankAndFilter, relevanceScore } from '@/utils/searchRank';

/**
 * 单条 SQL 的参数上限保护。
 * SQLite < 3.32（老 Android）只有 999 个变量，这里按 400 切，给多参数语句留余量。
 */
const SQL_PARAM_CHUNK = 400;
/** 小集合走 `IN (...)`，大集合直接全表读一次（避免几十次跨桥往返） */
const IN_FILTER_THRESHOLD = 2000;
/** 孤儿清理只跑一次 */
const ORPHAN_CLEANUP_FLAG = 'yiyan_entry_orphan_cleanup_v1';
/**
 * 关键词搜索分页时的候选窗口下限（v6.1.0）
 *
 * 搜索页的相关度排序是在 JS 里做的，SQL 只能按 created_at 给候选。
 * 不设窗口时 5 万条记忆里搜一个常见词要把 5 万行正文搬过桥（实测 535ms / 5.6MB）；
 * 设成 2000 后只搬候选（实测 6ms / 0.20MB），页内再排。
 * 代价是相关度排序只看最近 2000 条命中——搜索页分页本来就是这个量级，
 * 真正要「全量命中」的调用方不传 limit，走全量路径。
 */
const SEARCH_CANDIDATE_MIN = 2000;

function chunkArray<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

class NativeDatabaseService implements IDatabaseService {
  private sqlite: SQLiteConnection;
  private db: SQLiteDBConnection | null = null;
  private isInitialized = false;

  constructor() {
    this.sqlite = getSharedSQLiteConnection();
  }

  async init(): Promise<void> {
    if (this.isInitialized && this.db) return;

    // Web 平台需要特殊处理
    if (Capacitor.getPlatform() === 'web') {
      await import('jeep-sqlite/loader');
      await customElements.whenDefined('jeep-sqlite');
      await this.sqlite.initWebStore();
    }

    await this.initConnection();
    await this.createTables();
    await this.migrateSchema();
    await this.enableForeignKeys();
    await this.cleanupOrphans();
    this.isInitialized = true;
  }

  /**
   * 初始化数据库连接（带重试）
   *
   * Android 上 Capacitor SQLite 的 checkConnectionsConsistency 可能返回 false
   * 或 createConnection 后 open() 静默失败。
   * 此方法尝试多种恢复策略，最多重试 3 次。
   */
  private async initConnection(): Promise<void> {
    const DB_NAME = 'memorydb';
    let lastError: unknown = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // 快速路径：直接尝试 retrieveConnection（如果连接已存在）
        // 优化：open() 成功即认为连接可用，省掉一次多余的 `SELECT 1` 跨桥往返
        try {
          this.db = await this.sqlite.retrieveConnection(DB_NAME, false);
          await this.db.open();
          return; // 成功
        } catch {
          // retrieveConnection 失败，说明连接不存在或不一致，继续创建新连接
        }

        // 创建新连接
        try {
          this.db = await this.sqlite.createConnection(DB_NAME, false, 'no-encryption', 1, false);
        } catch (createErr) {
          // 如果连接已存在（原生层有但 JS 层没有），先关闭再重建
          if (String(createErr).includes('already exists')) {
            await this.sqlite.closeConnection(DB_NAME, false);
            this.db = await this.sqlite.createConnection(DB_NAME, false, 'no-encryption', 1, false);
          } else {
            throw createErr;
          }
        }
        await this.db.open();
        return; // 成功
      } catch (err) {
        console.warn(`[NativeDatabase] initConnection attempt ${attempt + 1} failed:`, err);
        lastError = err;
        this.db = null;
        // 尝试关闭可能残留的连接
        try {
          await this.sqlite.closeConnection(DB_NAME, false);
        } catch {
          // 忽略关闭失败
        }
        // 短暂等待后重试
        if (attempt < 2) await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
      }
    }

    throw new Error(`Database connection failed after 3 attempts: ${lastError}`);
  }

  /**
   * 检查连接健康状态，必要时重新初始化
   * 应在外部调用方发现连接可能丢失时调用
   */
  async ensureConnection(): Promise<void> {
    if (!this.db || !this.isInitialized) {
      this.isInitialized = false;
      this.db = null;
      await this.init();
      return;
    }

    try {
      // 健康检查
      await this.db.query('SELECT 1 as test');
    } catch {
      // 连接已断开，重新初始化
      console.warn('[NativeDatabase] connection lost, reinitializing...');
      this.isInitialized = false;
      this.db = null;
      await this.init();
    }
  }

  private async createTables(): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    const schemas = [
      `CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        source TEXT,
        group_id TEXT,
        supplement TEXT,
        is_starred INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        copy_count INTEGER DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS entry_tags (
        entry_id TEXT,
        tag_id TEXT,
        PRIMARY KEY (entry_id, tag_id),
        FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE,
        FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        description TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (source_id) REFERENCES entries(id) ON DELETE CASCADE,
        FOREIGN KEY (target_id) REFERENCES entries(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        thumb_path TEXT NOT NULL,
        mime_type TEXT,
        sort_order INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS idx_attachments_entry ON attachments(entry_id)`,
      // ============ 媒体库（v6.4.0）============
      // 内容寻址：一张图按 sha256 只落一份盘，聊天 / 卡片 / 作品共用同一个 blob。
      // 「原图」只有一份语义 —— ≤10MB 原样存，>10MB 才先压到合理体积，压过的
      // 那份就当原图（主人 2026-12-08 定），所以这里不存「原始 + 优化」两套。
      // thumb_state: 0=未生成 1=已生成 -1=解不了（HEIC 之类，UI 回落到原图）
      `CREATE TABLE IF NOT EXISTS media (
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
      )`,
      `CREATE INDEX IF NOT EXISTS idx_media_used ON media(last_used_at DESC)`,
      // 引用表（而不是只存 ref_count）：计数会漂移，引用表能自愈、能反查
      `CREATE TABLE IF NOT EXISTS media_ref (
        sha TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        path TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (sha, owner_kind, owner_id, path),
        FOREIGN KEY (sha) REFERENCES media(sha) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS idx_media_ref_owner ON media_ref(owner_kind, owner_id)`,
      // 对话历史表（v2.0.0 新增；v2.11.0 增思考模式列）
      `CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        messages TEXT NOT NULL,
        model TEXT,
        mcp_enabled_tools TEXT,
        mcp_search_results TEXT,
        thinking_enabled INTEGER DEFAULT 0,
        thinking_effort TEXT,
        message_count INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated ON chat_sessions(updated_at DESC)`,
      // ============ 启动性能索引（v2.4.2 新增）============
      // getAllEntries() 固定 ORDER BY created_at DESC，无索引时全表扫描 + 排序
      `CREATE INDEX IF NOT EXISTS idx_entries_created ON entries(created_at DESC)`,
      // getEntriesByTagId / deleteTag 走 tag_id 反查
      `CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag_id)`,
      // getLinksByEntryId 双向查询
      `CREATE INDEX IF NOT EXISTS idx_links_source ON links(source_id)`,
      `CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_id)`,
      // v2.10.0：搜索页「修改时间」范围筛选走 updated_at
      `CREATE INDEX IF NOT EXISTS idx_entries_updated ON entries(updated_at DESC)`,
    ];

    // 批量执行：一次跨桥提交全部 DDL，替代原来 12 次串行 db.run()
    // （Capacitor SQLite 的 execute 支持分号分隔的多语句）
    await this.db.execute(schemas.join(';\n') + ';');
  }

  /**
   * v2.11.0: 轻量迁移 —— 给已有库补 chat_sessions 的思考模式列。
   * SQLite 的 ALTER TABLE ADD COLUMN 不支持 IF NOT EXISTS，
   * 先查 PRAGMA table_info 判断列是否已存在（幂等，可重复执行）。
   */
  private async migrateSchema(): Promise<void> {
    if (!this.db) return;
    try {
      const info = await this.db.query('PRAGMA table_info(chat_sessions)');
      const cols = new Set((info.values || []).map(r => String(r.name)));
      if (!cols.has('thinking_enabled')) {
        await this.db.run('ALTER TABLE chat_sessions ADD COLUMN thinking_enabled INTEGER DEFAULT 0');
      }
      if (!cols.has('thinking_effort')) {
        await this.db.run('ALTER TABLE chat_sessions ADD COLUMN thinking_effort TEXT');
      }
      if (!cols.has('message_count')) {
        await this.db.run('ALTER TABLE chat_sessions ADD COLUMN message_count INTEGER DEFAULT 0');
        // 老库回填一次消息条数（只跑一次；之后 saveChatSession 自己维护）
        const rows = await this.db.query('SELECT id, messages FROM chat_sessions');
        await this.inTransaction(async () => {
          for (const row of rows.values || []) {
            let count = 0;
            try {
              const parsed = JSON.parse(row.messages as string);
              count = Array.isArray(parsed) ? parsed.length : 0;
            } catch { /* 坏数据按 0 条处理 */ }
            await this.db!.run('UPDATE chat_sessions SET message_count = ? WHERE id = ?', [count, row.id]);
          }
        });
      }
    } catch (err) {
      // 迁移失败不阻塞启动（字段缺失时读写会回落到默认值）
      console.warn('[NativeDatabase] migrate chat_sessions failed:', err);
    }
  }

  /**
   * SQLite 默认关闭外键；Android 插件 open 时会自动打开。
   * 这里显式补一次，保证 ON DELETE CASCADE 稳定生效。
   */
  private async enableForeignKeys(): Promise<void> {
    if (!this.db) return;
    try {
      await this.db.run('PRAGMA foreign_keys = ON');
    } catch (err) {
      console.warn('[NativeDatabase] enable foreign_keys failed:', err);
    }
  }

  /**
   * 一次性清理历史孤儿关联。
   * 用 localStorage 旗标避免每次启动都扫全表；失败则不写旗标，下次再试。
   */
  private async cleanupOrphans(): Promise<void> {
    if (!this.db) return;
    try {
      if (localStorage.getItem(ORPHAN_CLEANUP_FLAG) === '1') return;
    } catch {
      // localStorage 不可用就每次跑一遍（幂等）
    }
    try {
      await this.db.execute(
        `DELETE FROM entry_tags WHERE entry_id NOT IN (SELECT id FROM entries) OR tag_id NOT IN (SELECT id FROM tags);
         DELETE FROM attachments WHERE entry_id NOT IN (SELECT id FROM entries);
         DELETE FROM links WHERE source_id NOT IN (SELECT id FROM entries) OR target_id NOT IN (SELECT id FROM entries);`
      );
      try {
        localStorage.setItem(ORPHAN_CLEANUP_FLAG, '1');
      } catch { /* 忽略 */ }
    } catch (err) {
      console.warn('[NativeDatabase] cleanup orphan relations failed:', err);
    }
  }

  async createEntry(entry: Omit<Entry, 'tags'>): Promise<Entry> {
    if (!this.db) throw new Error('Database not initialized');
    const sql = `INSERT INTO entries (id, content, source, group_id, supplement, is_starred, created_at, updated_at, last_used_at, copy_count)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    await this.db.run(sql, [
      entry.id, entry.content, entry.source || null, entry.groupId || null,
      entry.supplement || null, entry.isStarred ? 1 : 0, entry.createdAt,
      entry.updatedAt, entry.lastUsedAt || null, entry.copyCount || 0,
    ]);
    return { ...entry, tags: [] };
  }

  async getAllEntries(): Promise<Entry[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM entries ORDER BY created_at DESC');
    const entries = (result.values || []).map(row => this.rowToEntry(row, []));
    if (entries.length === 0) return entries;
    const tagsMap = await this.getTagsForEntries(entries.map(e => e.id));
    for (const entry of entries) entry.tags = tagsMap.get(entry.id) || [];
    await this.fillAttachmentsForEntries(entries);
    return entries;
  }

  /**
   * 全量条目瘦索引：只读列表/筛选字段 + 160 字预览，不搬正文和附件路径。
   * 这是冷启动的默认路径；正文由随机页/详情页按 id 再取。
   */
  async getEntryIndexes(limit?: number, offset?: number): Promise<EntryIndex[]> {
    if (!this.db) throw new Error('Database not initialized');
    const useLimit = typeof limit === 'number' && limit > 0;
    const useOffset = typeof offset === 'number' && offset > 0;
    const params: unknown[] = [];
    let sql = `SELECT id, substr(content, 1, 160) AS preview, source, group_id, is_starred,
                      created_at, updated_at, last_used_at, copy_count
               FROM entries ORDER BY created_at DESC`;
    if (useLimit) {
      sql += ' LIMIT ?';
      params.push(limit);
    } else if (useOffset) {
      // SQLite 的 OFFSET 必须配 LIMIT，-1 表示不限制条数
      sql += ' LIMIT -1';
    }
    if (useOffset) {
      sql += ' OFFSET ?';
      params.push(offset);
    }
    const result = await this.db.query(sql, params);
    const indexes = (result.values || []).map(row => this.rowToEntryIndex(row));
    if (indexes.length === 0) return indexes;

    const ids = indexes.map(item => item.id);
    const [tagsMap, attachmentCounts] = await Promise.all([
      this.getTagsForEntries(ids),
      this.getAttachmentCounts(ids),
    ]);
    for (const index of indexes) {
      index.tags = tagsMap.get(index.id) || [];
      index.attachmentCount = attachmentCounts.get(index.id) || 0;
    }
    return indexes;
  }

  /** 按 id 批量取完整条目（随机页抽中 7 条后再取正文/附件） */
  async getEntriesByIds(ids: string[]): Promise<Entry[]> {
    if (!this.db) throw new Error('Database not initialized');
    if (ids.length === 0) return [];
    const rows: Record<string, unknown>[] = [];
    for (const chunk of chunkArray(ids, 900)) {
      const placeholders = chunk.map(() => '?').join(',');
      const result = await this.db.query(
        `SELECT * FROM entries WHERE id IN (${placeholders})`,
        chunk,
      );
      rows.push(...(result.values || []));
    }
    const entries = rows.map(row => this.rowToEntry(row, []));
    if (entries.length === 0) return entries;
    const tagsMap = await this.getTagsForEntries(entries.map(e => e.id));
    for (const entry of entries) entry.tags = tagsMap.get(entry.id) || [];
    await this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getEntryById(id: string): Promise<Entry | null> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM entries WHERE id = ?', [id]);
    if (!result.values || result.values.length === 0) return null;
    const row = result.values[0];
    const tags = await this.getTagsByEntryId(id);
    const attachments = await this.getAttachmentsByEntryId(id);
    return this.rowToEntry(row, tags, attachments);
  }

  async updateEntry(id: string, updates: Partial<Entry>): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    const fields: string[] = [];
    const values: unknown[] = [];
    if (updates.content !== undefined) { fields.push('content = ?'); values.push(updates.content); }
    if (updates.source !== undefined) { fields.push('source = ?'); values.push(updates.source); }
    if (updates.groupId !== undefined) { fields.push('group_id = ?'); values.push(updates.groupId); }
    if (updates.supplement !== undefined) { fields.push('supplement = ?'); values.push(updates.supplement); }
    if (updates.isStarred !== undefined) { fields.push('is_starred = ?'); values.push(updates.isStarred ? 1 : 0); }
    if (updates.lastUsedAt !== undefined) { fields.push('last_used_at = ?'); values.push(updates.lastUsedAt); }
    if (updates.copyCount !== undefined) { fields.push('copy_count = ?'); values.push(updates.copyCount); }
    fields.push('updated_at = ?'); values.push(Date.now()); values.push(id);
    await this.db.run(`UPDATE entries SET ${fields.join(', ')} WHERE id = ?`, values);
  }

  async deleteEntry(id: string): Promise<void> {
    await this.deleteEntries([id]);
  }

  /**
   * 批量删除条目 + 显式清理子表。
   * 不依赖 SQLite 外键开关，
   * 按 300 一批切分，保证老 Android 的 999 参数上限也不会被击穿。
   */
  async deleteEntries(ids: string[]): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    if (ids.length === 0) return;
    await this.inTransaction(async () => {
      for (const chunk of chunkArray(ids, 300)) {
        const ph = chunk.map(() => '?').join(',');
        await this.db!.run(`DELETE FROM entry_tags WHERE entry_id IN (${ph})`, chunk);
        await this.db!.run(`DELETE FROM attachments WHERE entry_id IN (${ph})`, chunk);
        await this.db!.run(
          `DELETE FROM links WHERE source_id IN (${ph}) OR target_id IN (${ph})`,
          [...chunk, ...chunk],
        );
        await this.db!.run(`DELETE FROM entries WHERE id IN (${ph})`, chunk);
      }
    });
  }

  async searchEntries(keyword: string, options?: { tagIds?: string[]; isStarred?: boolean; hasAttachment?: boolean; modifiedAfter?: number; modifiedBefore?: number; limit?: number; offset?: number }): Promise<Entry[]> {
    if (!this.db) throw new Error('Database not initialized');
    let sql = 'SELECT DISTINCT e.* FROM entries e';
    const conditions: string[] = [];
    const values: unknown[] = [];
    // 搜索词：空格分隔为多关键词（AND 语义），命中范围 = 正文 / 来源 / 补充
    const keywords = keyword ? splitKeywords(keyword) : [];
    if (options?.tagIds && options.tagIds.length > 0) {
      sql += ' JOIN entry_tags et ON e.id = et.entry_id';
      conditions.push(`et.tag_id IN (${options.tagIds.map(() => '?').join(',')})`);
      values.push(...options.tagIds);
    }
    for (const kw of keywords) {
      const pat = `%${escapeLike(kw)}%`;
      conditions.push("(e.content LIKE ? ESCAPE '\\' OR e.source LIKE ? ESCAPE '\\' OR e.supplement LIKE ? ESCAPE '\\')");
      values.push(pat, pat, pat);
    }
    if (options?.isStarred !== undefined) { conditions.push('e.is_starred = ?'); values.push(options.isStarred ? 1 : 0); }
    // v2.10.0: 「修改时间」范围筛选（按 updated_at，闭区间）
    if (options?.modifiedAfter !== undefined) { conditions.push('e.updated_at >= ?'); values.push(options.modifiedAfter); }
    if (options?.modifiedBefore !== undefined) { conditions.push('e.updated_at <= ?'); values.push(options.modifiedBefore); }
    if (options?.hasAttachment !== undefined) {
      if (options.hasAttachment) {
        conditions.push('EXISTS (SELECT 1 FROM attachments a WHERE a.entry_id = e.id)');
      } else {
        conditions.push('NOT EXISTS (SELECT 1 FROM attachments a WHERE a.entry_id = e.id)');
      }
    }
    if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
    const offset = options?.offset !== undefined && options.offset > 0 ? options.offset : 0;
    const pageLimit = options?.limit !== undefined && options.limit > 0 ? options.limit : 0;
    // 关键词 + 分页：SQL 层先截候选窗口，避免把全表命中搬过桥
    const candidateLimit = keywords.length > 0 && pageLimit > 0
      ? Math.max(offset + pageLimit, SEARCH_CANDIDATE_MIN)
      : 0;
    sql += ' ORDER BY e.created_at DESC';
    if (candidateLimit > 0) {
      sql += ' LIMIT ?';
      values.push(candidateLimit);
    }
    const result = await this.db.query(sql, values);
    let entries = (result.values || []).map(row => this.rowToEntry(row, []));

    // 先排序/截断，再补标签与附件：大结果集不再为前 500 条之外的数据付跨桥成本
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
    if (pageLimit > 0) {
      entries = entries.slice(offset, offset + pageLimit);
    } else if (offset > 0) {
      entries = entries.slice(offset);
    }
    if (entries.length === 0) return entries;

    const tagsMap = await this.getTagsForEntries(entries.map(e => e.id));
    for (const entry of entries) entry.tags = tagsMap.get(entry.id) || [];
    await this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getRecentEntries(limit: number): Promise<Entry[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM entries ORDER BY created_at DESC LIMIT ?', [limit]);
    const entries = (result.values || []).map(row => this.rowToEntry(row, []));
    if (entries.length === 0) return entries;
    const tagsMap = await this.getTagsForEntries(entries.map(e => e.id));
    for (const entry of entries) entry.tags = tagsMap.get(entry.id) || [];
    await this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getEntryStats(): Promise<{ count: number; bytes: number }> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS bytes FROM entries'
    );
    const row = result.values?.[0];
    return {
      count: Number(row?.count ?? 0),
      bytes: Number(row?.bytes ?? 0),
    };
  }

  async createTag(name: string, options?: { id?: string; isSmart?: boolean; searchCriteria?: { keyword?: string; tagIds?: string[]; isStarred?: boolean } }): Promise<Tag> {
    if (!this.db) throw new Error('Database not initialized');
    const tag: Tag = {
      id: options?.id || this.generateId(),
      name,
      createdAt: Date.now(),
      ...(options?.isSmart ? { isSmart: true, searchCriteria: options.searchCriteria } : {}),
    };
    // 注意：is_smart 和 search_criteria 字段需要对应的表结构升级
    // 当前版本简化处理：将智能标签信息序列化存储到 name 字段后缓（临时方案）
    // 后续版本应升级 tags 表添加 is_smart BOOLEAN 和 search_criteria TEXT 列
    if (options?.isSmart && options.searchCriteria) {
      await this.db.run(
        'INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)',
        [tag.id, `[智能] ${tag.name}`, tag.createdAt]
      );
      // 智能标签搜索条件存在 localStorage
      try {
        const key = `yiyan_smart_tag_${tag.id}`;
        localStorage.setItem(key, JSON.stringify(options.searchCriteria));
      } catch {}
    } else {
      await this.db.run('INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)', [tag.id, tag.name, tag.createdAt]);
    }
    return tag;
  }

  async getAllTags(): Promise<Tag[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM tags ORDER BY created_at DESC');
    return result.values?.map(row => ({ id: row.id as string, name: row.name as string, createdAt: row.created_at as number })) || [];
  }

  async getTagsByEntryId(entryId: string): Promise<Tag[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT t.* FROM tags t JOIN entry_tags et ON t.id = et.tag_id WHERE et.entry_id = ?',
      [entryId]
    );
    return result.values?.map(row => ({ id: row.id as string, name: row.name as string, createdAt: row.created_at as number })) || [];
  }

  /**
   * 批量获取多个条目的标签。
   * - 小集合：按 900 一批走 `WHERE et.entry_id IN (...)`，只为用到的条目付跨桥成本；
   * - 大集合（≥2000）：退回一次全量 join + 内存过滤，避免几十次原生桥往返。
   */
  private async getTagsForEntries(ids?: string[]): Promise<Map<string, Tag[]>> {
    if (!this.db) throw new Error('Database not initialized');
    const map = new Map<string, Tag[]>();
    if (ids && ids.length === 0) return map;

    const appendRows = (rows: Record<string, unknown>[] | undefined, filter: Set<string> | null) => {
      for (const row of rows || []) {
        const entryId = row.entry_id as string;
        if (filter && !filter.has(entryId)) continue;
        const tag: Tag = {
          id: row.tag_id as string,
          name: row.name as string,
          createdAt: row.created_at as number,
        };
        const list = map.get(entryId) || [];
        list.push(tag);
        map.set(entryId, list);
      }
    };

    if (!ids || ids.length >= IN_FILTER_THRESHOLD) {
      const result = await this.db.query(
        'SELECT et.entry_id, t.id AS tag_id, t.name, t.created_at FROM entry_tags et JOIN tags t ON t.id = et.tag_id'
      );
      appendRows(result.values, ids ? new Set(ids) : null);
      return map;
    }

    // 900 一批：老 Android 的 999 参数上限也安全
    for (const chunk of chunkArray(ids, 900)) {
      const placeholders = chunk.map(() => '?').join(',');
      const result = await this.db.query(
        `SELECT et.entry_id, t.id AS tag_id, t.name, t.created_at
         FROM entry_tags et JOIN tags t ON t.id = et.tag_id
         WHERE et.entry_id IN (${placeholders})`,
        chunk,
      );
      appendRows(result.values, null);
    }
    return map;
  }

  async addTagToEntry(entryId: string, tagId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)', [entryId, tagId]);
  }

  async removeTagFromEntry(entryId: string, tagId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM entry_tags WHERE entry_id = ? AND tag_id = ?', [entryId, tagId]);
  }

  async deleteTag(tagId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.inTransaction(async () => {
      // 先清关联，再删标签：外键未开时也不会留孤儿
      await this.db!.run('DELETE FROM entry_tags WHERE tag_id = ?', [tagId]);
      await this.db!.run('DELETE FROM tags WHERE id = ?', [tagId]);
    });
  }

  async renameTag(tagId: string, newName: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('UPDATE tags SET name = ? WHERE id = ?', [newName, tagId]);
  }

  async createLink(sourceId: string, targetId: string, description?: string, options?: { id?: string }): Promise<Link> {
    if (!this.db) throw new Error('Database not initialized');
    const link: Link = { id: options?.id || this.generateId(), sourceId, targetId, description, createdAt: Date.now() };
    await this.db.run(
      'INSERT INTO links (id, source_id, target_id, description, created_at) VALUES (?, ?, ?, ?, ?)',
      [link.id, link.sourceId, link.targetId, link.description || null, link.createdAt]
    );
    return link;
  }

  async getLinksByEntryId(entryId: string): Promise<Link[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT * FROM links WHERE source_id = ? OR target_id = ? ORDER BY created_at DESC',
      [entryId, entryId]
    );
    return result.values?.map(row => ({
      id: row.id as string, sourceId: row.source_id as string,
      targetId: row.target_id as string, description: row.description as string | undefined,
      createdAt: row.created_at as number,
    })) || [];
  }

  async getAllLinks(): Promise<Link[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM links ORDER BY created_at ASC');
    return result.values?.map(row => ({
      id: row.id as string, sourceId: row.source_id as string,
      targetId: row.target_id as string, description: row.description as string | undefined,
      createdAt: row.created_at as number,
    })) || [];
  }

  async deleteLink(linkId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM links WHERE id = ?', [linkId]);
  }

  async createGroup(name: string, options?: { id?: string }): Promise<Group> {
    if (!this.db) throw new Error('Database not initialized');
    const group: Group = { id: options?.id || this.generateId(), name, sortOrder: 0 };
    await this.db.run('INSERT INTO groups (id, name, sort_order) VALUES (?, ?, ?)', [group.id, group.name, group.sortOrder]);
    return group;
  }

  async getAllGroups(): Promise<Group[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM groups ORDER BY sort_order ASC');
    return result.values?.map(row => ({
      id: row.id as string, name: row.name as string, sortOrder: row.sort_order as number,
    })) || [];
  }

  async updateGroup(groupId: string, updates: Partial<Group>): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    const fields: string[] = []; const values: unknown[] = [];
    if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
    if (updates.sortOrder !== undefined) { fields.push('sort_order = ?'); values.push(updates.sortOrder); }
    values.push(groupId);
    await this.db.run(`UPDATE groups SET ${fields.join(', ')} WHERE id = ?`, values);
  }

  async deleteGroup(groupId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.inTransaction(async () => {
      // 组没有外键，删组前先把条目的 group_id 清空，避免悬空引用
      await this.db!.run('UPDATE entries SET group_id = NULL WHERE group_id = ?', [groupId]);
      await this.db!.run('DELETE FROM groups WHERE id = ?', [groupId]);
    });
  }

  async getEntriesByTagId(tagId: string): Promise<Entry[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT DISTINCT e.* FROM entries e JOIN entry_tags et ON e.id = et.entry_id WHERE et.tag_id = ? ORDER BY e.created_at DESC',
      [tagId]
    );
    const entries = (result.values || []).map(row => this.rowToEntry(row, []));
    if (entries.length === 0) return entries;
    const tagsMap = await this.getTagsForEntries(entries.map(e => e.id));
    for (const entry of entries) entry.tags = tagsMap.get(entry.id) || [];
    await this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getEntriesByGroupId(groupId: string): Promise<Entry[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT * FROM entries WHERE group_id = ? ORDER BY created_at DESC',
      [groupId]
    );
    const entries = (result.values || []).map(row => this.rowToEntry(row, []));
    if (entries.length === 0) return entries;
    const tagsMap = await this.getTagsForEntries(entries.map(e => e.id));
    for (const entry of entries) entry.tags = tagsMap.get(entry.id) || [];
    await this.fillAttachmentsForEntries(entries);
    return entries;
  }

  async getTagCounts(): Promise<Map<string, number>> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT tag_id, COUNT(*) AS count FROM entry_tags GROUP BY tag_id'
    );
    const counts = new Map<string, number>();
    for (const row of result.values || []) {
      counts.set(row.tag_id as string, Number(row.count));
    }
    return counts;
  }

  async getGroupCounts(): Promise<Map<string, number>> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT group_id, COUNT(*) AS count FROM entries WHERE group_id IS NOT NULL GROUP BY group_id'
    );
    const counts = new Map<string, number>();
    for (const row of result.values || []) {
      counts.set(row.group_id as string, Number(row.count));
    }
    return counts;
  }

  async getEntryIdsByTagId(tagId: string): Promise<string[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT entry_id FROM entry_tags WHERE tag_id = ?',
      [tagId]
    );
    return (result.values || []).map(row => row.entry_id as string);
  }

  async addTagsToEntries(entryIds: string[], tagId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    if (entryIds.length === 0) return;
    await this.inTransaction(async () => {
      for (const chunk of chunkArray(entryIds, SQL_PARAM_CHUNK)) {
        const ph = chunk.map(() => '?').join(',');
        await this.db!.run(
          `INSERT OR IGNORE INTO entry_tags (entry_id, tag_id)
           SELECT id, ? FROM entries WHERE id IN (${ph})`,
          [tagId, ...chunk],
        );
      }
    });
  }

  async removeTagFromEntries(entryIds: string[], tagId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    if (entryIds.length === 0) return;
    await this.inTransaction(async () => {
      for (const chunk of chunkArray(entryIds, SQL_PARAM_CHUNK)) {
        const ph = chunk.map(() => '?').join(',');
        await this.db!.run(
          `DELETE FROM entry_tags WHERE tag_id = ? AND entry_id IN (${ph})`,
          [tagId, ...chunk],
        );
      }
    });
  }

  async setGroupForEntries(entryIds: string[], groupId: string | null): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    if (entryIds.length === 0) return;
    const now = Date.now();
    await this.inTransaction(async () => {
      for (const chunk of chunkArray(entryIds, SQL_PARAM_CHUNK)) {
        const ph = chunk.map(() => '?').join(',');
        await this.db!.run(
          `UPDATE entries SET group_id = ?, updated_at = ? WHERE id IN (${ph})`,
          [groupId, now, ...chunk],
        );
      }
    });
  }

  private async inTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('BEGIN TRANSACTION');
    try {
      const result = await fn();
      await this.db.run('COMMIT');
      return result;
    } catch (err) {
      try {
        await this.db.run('ROLLBACK');
      } catch { /* 忽略回滚失败 */ }
      throw err;
    }
  }

  async getAllContentHashes(): Promise<Set<string>> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT content FROM entries', []);
    const hashes = new Set<string>();
    if (result.values) {
      for (const row of result.values) {
        const content = row.content as string;
        let hash = 0;
        for (let i = 0; i < content.length; i++) {
          const char = content.charCodeAt(i);
          hash = ((hash << 5) - hash) + char;
          hash = hash & hash;
        }
        hashes.add(Math.abs(hash).toString(36));
      }
    }
    return hashes;
  }

  async getSettings(): Promise<Settings | null> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT data FROM settings WHERE id = 1');
    if (!result.values || result.values.length === 0) return null;
    try {
      return JSON.parse(result.values[0].data as string) as Settings;
    } catch {
      return null;
    }
  }

  async saveSettings(settings: Settings): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    const data = JSON.stringify(settings);
    const now = Date.now();
    await this.db.run(
      'INSERT OR REPLACE INTO settings (id, data, updated_at) VALUES (1, ?, ?)',
      [data, now]
    );
  }

  // ==================== 对话历史操作 ====================

  async saveChatSession(session: ChatSession): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run(
      `INSERT OR REPLACE INTO chat_sessions (id, title, messages, model, mcp_enabled_tools, mcp_search_results, thinking_enabled, thinking_effort, message_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        session.id,
        session.title,
        JSON.stringify(session.messages),
        session.model || null,
        session.mcpEnabledTools ? JSON.stringify(session.mcpEnabledTools) : null,
        session.mcpSearchResults ? JSON.stringify(session.mcpSearchResults) : null,
        session.thinkingEnabled ? 1 : 0,
        session.thinkingEffort || null,
        session.messages.length,
        session.createdAt,
        session.updatedAt,
      ],
    );
  }

  async getAllChatSessions(): Promise<ChatSession[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM chat_sessions ORDER BY updated_at DESC');
    if (!result.values) return [];
    return result.values.map(row => this.rowToChatSession(row));
  }

  async getChatSessionSummaries(): Promise<ChatSessionSummary[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      `SELECT id, title, model, mcp_enabled_tools, mcp_search_results,
              thinking_enabled, thinking_effort, message_count, created_at, updated_at
       FROM chat_sessions ORDER BY updated_at DESC`
    );
    return (result.values || []).map(row => this.rowToChatSessionSummary(row));
  }

  async getChatSession(id: string): Promise<ChatSession | null> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM chat_sessions WHERE id = ?', [id]);
    const row = result.values?.[0];
    return row ? this.rowToChatSession(row) : null;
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
    if (!this.db) throw new Error('Database not initialized');
    const fields: string[] = [];
    const values: unknown[] = [];
    if (patch.title !== undefined) { fields.push('title = ?'); values.push(patch.title); }
    if (patch.model !== undefined) { fields.push('model = ?'); values.push(patch.model || null); }
    if (patch.mcpEnabledTools !== undefined) {
      fields.push('mcp_enabled_tools = ?');
      values.push(JSON.stringify(patch.mcpEnabledTools));
    }
    if (patch.mcpSearchResults !== undefined) {
      fields.push('mcp_search_results = ?');
      values.push(JSON.stringify(patch.mcpSearchResults));
    }
    if (patch.thinkingEnabled !== undefined) {
      fields.push('thinking_enabled = ?');
      values.push(patch.thinkingEnabled ? 1 : 0);
    }
    if (patch.thinkingEffort !== undefined) {
      fields.push('thinking_effort = ?');
      values.push(patch.thinkingEffort || null);
    }
    fields.push('updated_at = ?');
    values.push(patch.updatedAt ?? Date.now());
    values.push(id);
    await this.db.run(`UPDATE chat_sessions SET ${fields.join(', ')} WHERE id = ?`, values);
  }

  async deleteChatSession(id: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM chat_sessions WHERE id = ?', [id]);
  }

  async deleteAllChatSessions(): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM chat_sessions', []);
  }

  private rowToChatSession(row: Record<string, unknown>): ChatSession {
    const messages = JSON.parse(row.messages as string);
    return {
      id: row.id as string,
      title: row.title as string,
      messages,
      messageCount: Number(row.message_count) || (Array.isArray(messages) ? messages.length : 0),
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
      model: (row.model as string) || undefined,
      mcpEnabledTools: row.mcp_enabled_tools ? JSON.parse(row.mcp_enabled_tools as string) : undefined,
      mcpSearchResults: row.mcp_search_results ? JSON.parse(row.mcp_search_results as string) : undefined,
      // v2.11.0: 思考模式（旧数据无列时回落默认）
      thinkingEnabled: Boolean(row.thinking_enabled),
      thinkingEffort: (row.thinking_effort as ChatSession['thinkingEffort']) || undefined,
    };
  }

  private rowToChatSessionSummary(row: Record<string, unknown>): ChatSessionSummary {
    return {
      id: row.id as string,
      title: row.title as string,
      messageCount: Number(row.message_count) || 0,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
      model: (row.model as string) || undefined,
      mcpEnabledTools: row.mcp_enabled_tools ? JSON.parse(row.mcp_enabled_tools as string) : undefined,
      mcpSearchResults: row.mcp_search_results ? JSON.parse(row.mcp_search_results as string) : undefined,
      thinkingEnabled: Boolean(row.thinking_enabled),
      thinkingEffort: (row.thinking_effort as ChatSession['thinkingEffort']) || undefined,
    };
  }

  private generateId(): string {
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
  }

  private rowToEntryIndex(row: Record<string, unknown>): EntryIndex {
    return {
      id: row.id as string,
      preview: (row.preview as string) || '',
      source: (row.source as string) || undefined,
      groupId: (row.group_id as string) || undefined,
      isStarred: Boolean(row.is_starred),
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
      lastUsedAt: (row.last_used_at as number) || undefined,
      copyCount: (row.copy_count as number) || 0,
      tags: [],
      attachmentCount: 0,
    };
  }

  /** 每个条目的附件数量（列表/索引用，不读附件路径） */
  private async getAttachmentCounts(ids: string[]): Promise<Map<string, number>> {
    if (!this.db) throw new Error('Database not initialized');
    const counts = new Map<string, number>();
    if (ids.length === 0) return counts;
    if (ids.length >= IN_FILTER_THRESHOLD) {
      const result = await this.db.query(
        'SELECT entry_id, COUNT(*) AS count FROM attachments GROUP BY entry_id'
      );
      for (const row of result.values || []) {
        counts.set(row.entry_id as string, Number(row.count));
      }
      return counts;
    }
    for (const chunk of chunkArray(ids, 900)) {
      const placeholders = chunk.map(() => '?').join(',');
      const result = await this.db.query(
        `SELECT entry_id, COUNT(*) AS count FROM attachments
         WHERE entry_id IN (${placeholders}) GROUP BY entry_id`,
        chunk,
      );
      for (const row of result.values || []) {
        counts.set(row.entry_id as string, Number(row.count));
      }
    }
    return counts;
  }

  private rowToEntry(row: Record<string, unknown>, tags: Tag[], attachments: Attachment[] = []): Entry {
    return {
      id: row.id as string, content: row.content as string,
      source: row.source as string | undefined, groupId: row.group_id as string | undefined,
      supplement: row.supplement as string | undefined, isStarred: Boolean(row.is_starred),
      createdAt: row.created_at as number, updatedAt: row.updated_at as number,
      lastUsedAt: row.last_used_at as number | undefined, copyCount: row.copy_count as number,
      tags, attachments,
    };
  }

  private rowToAttachment(row: Record<string, unknown>): Attachment {
    return {
      id: row.id as string,
      entryId: row.entry_id as string,
      filePath: row.file_path as string,
      thumbPath: row.thumb_path as string,
      mimeType: (row.mime_type as string) || 'image/jpeg',
      sortOrder: (row.sort_order as number) ?? 0,
      createdAt: row.created_at as number,
    };
  }

  /**
   * 批量为 entries 填充 attachments（避免 N+1 查询）。
   * 小集合按 900 一批 `IN`；大集合（≥2000）一次读全表再按 id 分配，
   * 既绕开 SQLite 变量上限，也避免 2 万条时拆成几十次原生桥往返。
   */
  private async fillAttachmentsForEntries(entries: Entry[]): Promise<void> {
    if (!this.db || entries.length === 0) return;
    const ids = entries.map(e => e.id);
    const map = new Map<string, Attachment[]>();
    const appendRows = (rows: Record<string, unknown>[] | undefined) => {
      for (const row of rows || []) {
        const att = this.rowToAttachment(row);
        const list = map.get(att.entryId) || [];
        list.push(att);
        map.set(att.entryId, list);
      }
    };

    if (ids.length >= IN_FILTER_THRESHOLD) {
      const result = await this.db.query(
        'SELECT * FROM attachments ORDER BY sort_order ASC, created_at ASC'
      );
      appendRows(result.values);
    } else {
      for (const chunk of chunkArray(ids, 900)) {
        const placeholders = chunk.map(() => '?').join(',');
        const result = await this.db.query(
          `SELECT * FROM attachments WHERE entry_id IN (${placeholders}) ORDER BY sort_order ASC, created_at ASC`,
          chunk,
        );
        appendRows(result.values);
      }
    }

    for (const e of entries) {
      e.attachments = map.get(e.id) || [];
    }
  }

  // ==================== 图片附件操作 ====================

  async addAttachment(attachment: Omit<Attachment, 'id'> & { id?: string }): Promise<Attachment> {
    if (!this.db) throw new Error('Database not initialized');
    const id = attachment.id || this.generateId();
    const full: Attachment = { ...attachment, id };
    await this.db.run(
      `INSERT INTO attachments (id, entry_id, file_path, thumb_path, mime_type, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, full.entryId, full.filePath, full.thumbPath, full.mimeType, full.sortOrder, full.createdAt]
    );
    return full;
  }

  async getAttachmentsByEntryId(entryId: string): Promise<Attachment[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT * FROM attachments WHERE entry_id = ? ORDER BY sort_order ASC, created_at ASC',
      [entryId]
    );
    if (!result.values) return [];
    return result.values.map(row => this.rowToAttachment(row));
  }

  async getAttachmentsByEntryIds(entryIds: string[]): Promise<Attachment[]> {
    if (!this.db) throw new Error('Database not initialized');
    if (entryIds.length === 0) return [];
    const out: Attachment[] = [];
    if (entryIds.length >= IN_FILTER_THRESHOLD) {
      const result = await this.db.query('SELECT * FROM attachments ORDER BY created_at ASC', []);
      const wanted = new Set(entryIds);
      for (const row of result.values || []) {
        const att = this.rowToAttachment(row);
        if (wanted.has(att.entryId)) out.push(att);
      }
      return out;
    }
    for (const chunk of chunkArray(entryIds, 900)) {
      const placeholders = chunk.map(() => '?').join(',');
      const result = await this.db.query(
        `SELECT * FROM attachments WHERE entry_id IN (${placeholders}) ORDER BY created_at ASC`,
        chunk,
      );
      for (const row of result.values || []) out.push(this.rowToAttachment(row));
    }
    return out;
  }

  async getAllAttachments(): Promise<Attachment[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM attachments ORDER BY created_at ASC', []);
    if (!result.values) return [];
    return result.values.map(row => this.rowToAttachment(row));
  }

  async deleteAttachment(attachmentId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM attachments WHERE id = ?', [attachmentId]);
  }

  async deleteAttachmentsByEntryId(entryId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM attachments WHERE entry_id = ?', [entryId]);
  }

  async updateAttachmentSort(attachmentIds: string[], sortOrder: number[]): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    if (attachmentIds.length !== sortOrder.length) {
      throw new Error('attachmentIds 和 sortOrder 长度不一致');
    }
    await this.inTransaction(async () => {
      for (let i = 0; i < attachmentIds.length; i++) {
        await this.db!.run(
          'UPDATE attachments SET sort_order = ? WHERE id = ?',
          [sortOrder[i], attachmentIds[i]]
        );
      }
    });
  }

  /* ===== 通用 SQL 入口（v6.4.0 媒体库专用，见 types.ts 的说明）===== */

  async rawRun(sql: string, values?: unknown[]): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run(sql, values as any[] | undefined);
  }

  async rawAll<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<T[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(sql, values as any[] | undefined);
    return (result.values ?? []) as T[];
  }
}

export { NativeDatabaseService };
export default NativeDatabaseService;
