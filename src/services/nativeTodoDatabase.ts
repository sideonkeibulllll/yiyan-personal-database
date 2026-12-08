/**
 * 原生平台待办数据库服务
 * 使用 Capacitor SQLite，独立于笔记数据
 */
import { Capacitor } from '@capacitor/core';
import { CapacitorSQLite, SQLiteConnection, SQLiteDBConnection } from '@capacitor-community/sqlite';
import type { Todo, TodoTag, TodoTemplate, TodoTemplateItem, TodoSearchTimeFilter } from '@/types';
import type { ITodoDatabaseService } from './types';
import { getSharedSQLiteConnection } from './sharedSQLite';
import { splitKeywords, escapeLike, rankAndFilter, relevanceScore } from '@/utils/searchRank';

class NativeTodoDatabaseService implements ITodoDatabaseService {
  private sqlite: SQLiteConnection;
  private db: SQLiteDBConnection | null = null;
  private isInitialized = false;

  constructor() {
    this.sqlite = getSharedSQLiteConnection();
  }

  async init(): Promise<void> {
    if (this.isInitialized && this.db) return;

    if (Capacitor.getPlatform() === 'web') {
      await import('jeep-sqlite/loader');
      await customElements.whenDefined('jeep-sqlite');
      await this.sqlite.initWebStore();
    }

    await this.initConnection();
    await this.createTables();
    await this.initTagIntegrity();
    this.isInitialized = true;
  }

  /**
   * 标签关联完整性（v2.6.1）
   * 1. 开启外键约束 —— SQLite 默认关闭外键，建表时声明的 ON DELETE CASCADE 实际不生效。
   *    PRAGMA 是「连接级」设置，每次建立连接后都必须重新执行。
   * 2. 清理历史孤儿关联 —— 修复前 deleteTodoTag/永久删除待办都不会清理关联表，
   *    残留的关联会让 todo.tagIds 指向不存在的标签（卡片取色失败回落默认色）。
   */
  private async initTagIntegrity(): Promise<void> {
    if (!this.db) return;
    try {
      await this.db.execute('PRAGMA foreign_keys = ON;');
    } catch (err) {
      console.warn('[NativeTodoDatabase] enable foreign_keys failed:', err);
    }
    try {
      await this.db.execute(
        'DELETE FROM todo_tag_relations WHERE todo_id NOT IN (SELECT id FROM todos);\n' +
        'DELETE FROM todo_tag_relations WHERE tag_id NOT IN (SELECT id FROM todo_tags);'
      );
    } catch (err) {
      console.warn('[NativeTodoDatabase] cleanup orphan tag relations failed:', err);
    }
  }

  /**
   * 初始化数据库连接（带重试）
   * 与 NativeDatabaseService 保持一致的恢复策略
   */
  private async initConnection(): Promise<void> {
    const DB_NAME = 'memorydb_todo';
    let lastError: unknown = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // 快速路径：直接尝试 retrieveConnection
        // 优化：open() 成功即认为连接可用，省掉一次多余的 `SELECT 1` 跨桥往返
        try {
          this.db = await this.sqlite.retrieveConnection(DB_NAME, false);
          await this.db.open();
          return;
        } catch {
          // retrieveConnection 失败，创建新连接
        }

        try {
          this.db = await this.sqlite.createConnection(DB_NAME, false, 'no-encryption', 1, false);
        } catch (createErr) {
          if (String(createErr).includes('already exists')) {
            await this.sqlite.closeConnection(DB_NAME, false);
            this.db = await this.sqlite.createConnection(DB_NAME, false, 'no-encryption', 1, false);
          } else {
            throw createErr;
          }
        }
        await this.db.open();
        return;
      } catch (err) {
        console.warn(`[NativeTodoDatabase] initConnection attempt ${attempt + 1} failed:`, err);
        lastError = err;
        this.db = null;
        try {
          await this.sqlite.closeConnection(DB_NAME, false);
        } catch {
          // 忽略关闭失败
        }
        if (attempt < 2) await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
      }
    }

    throw new Error(`Todo database connection failed after 3 attempts: ${lastError}`);
  }

  /**
   * 检查连接健康状态，必要时重新初始化
   */
  async ensureConnection(): Promise<void> {
    if (!this.db || !this.isInitialized) {
      this.isInitialized = false;
      this.db = null;
      await this.init();
      return;
    }

    try {
      await this.db.query('SELECT 1 as test');
    } catch {
      console.warn('[NativeTodoDatabase] connection lost, reinitializing...');
      this.isInitialized = false;
      this.db = null;
      await this.init();
    }
  }

  private async createTables(): Promise<void> {
    if (!this.db) throw new Error('Todo database not initialized');

    const schemas = [
      `CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        note TEXT,
        status TEXT DEFAULT 'pending',
        start_time INTEGER,
        end_time INTEGER,
        is_today INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        deleted_at INTEGER,
        folder_date TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_todos_folder_date ON todos(folder_date)`,
      `CREATE INDEX IF NOT EXISTS idx_todos_deleted_at ON todos(deleted_at)`,
      `CREATE TABLE IF NOT EXISTS todo_tags (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        color TEXT,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS todo_tag_relations (
        todo_id TEXT,
        tag_id TEXT,
        PRIMARY KEY (todo_id, tag_id),
        FOREIGN KEY (todo_id) REFERENCES todos(id) ON DELETE CASCADE,
        FOREIGN KEY (tag_id) REFERENCES todo_tags(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS todo_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        auto_weekdays TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS todo_template_items (
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL,
        title TEXT NOT NULL,
        note TEXT,
        start_time INTEGER,
        end_time INTEGER,
        is_today INTEGER DEFAULT 0,
        tag_ids TEXT,
        sort_order INTEGER DEFAULT 0,
        FOREIGN KEY (template_id) REFERENCES todo_templates(id) ON DELETE CASCADE
      )`,
      // ============ 启动性能索引（v2.4.2 新增）============
      // getAllTodos 走 deleted_at 过滤 + created_at 排序
      `CREATE INDEX IF NOT EXISTS idx_todos_created_at ON todos(created_at DESC)`,
      // getTagRelationsMap 全表 + 按 todo_id 分组，反查亦需
      `CREATE INDEX IF NOT EXISTS idx_todo_tag_rel_todo ON todo_tag_relations(todo_id)`,
      `CREATE INDEX IF NOT EXISTS idx_todo_tag_rel_tag ON todo_tag_relations(tag_id)`,
    ];

    // 批量执行：一次跨桥提交全部 DDL，替代原来 5 次串行 db.run()
    await this.db.execute(schemas.join(';\n') + ';');

    // v3.5.0 列迁移：旧库的 todo_templates 补 auto_weekdays（模板「自动应用」星期规则）。
    // SQLite 的 ALTER TABLE ADD COLUMN 不支持 IF NOT EXISTS，用 try/catch 幂等处理。
    try {
      await this.db.run('ALTER TABLE todo_templates ADD COLUMN auto_weekdays TEXT');
    } catch {
      // 列已存在（新库 / 已迁移）→ 忽略
    }
  }

  // ==================== 待办 CRUD ====================

  async createTodo(todo: Omit<Todo, 'id'> & { id?: string }): Promise<Todo> {
    if (!this.db) throw new Error('Database not initialized');
    const id = todo.id || this.generateId();
    await this.db.run(
      `INSERT INTO todos (id, title, note, status, start_time, end_time, is_today, created_at, updated_at, completed_at, deleted_at, folder_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, todo.title, todo.note || null, todo.status, todo.startTime || null, todo.endTime || null,
       todo.isToday ? 1 : 0, todo.createdAt, todo.updatedAt, todo.completedAt || null, todo.deletedAt || null, todo.folderDate]
    );

    // 保存标签关联
    if (todo.tagIds && todo.tagIds.length > 0) {
      for (const tagId of todo.tagIds) {
        await this.db.run(
          'INSERT OR IGNORE INTO todo_tag_relations (todo_id, tag_id) VALUES (?, ?)',
          [id, tagId]
        );
      }
    }

    return { ...todo, id };
  }

  async getTodoById(id: string): Promise<Todo | null> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM todos WHERE id = ?', [id]);
    if (!result.values || result.values.length === 0) return null;
    const tagResult = await this.db.query(
      'SELECT tag_id FROM todo_tag_relations WHERE todo_id = ?',
      [id]
    );
    const tagIds = (tagResult.values || []).map(r => r.tag_id as string);
    return this.rowToTodo(result.values[0], tagIds);
  }

  async updateTodo(id: string, updates: Partial<Todo>): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    const fields: string[] = [];
    const values: unknown[] = [];
    if (updates.title !== undefined) { fields.push('title = ?'); values.push(updates.title); }
    // ⚠️ v3.2.1 修复：可空字段用「key 存在即更新」判断，值为 undefined 时写入 SQL NULL，
    // 对齐 web 端语义（web 端对象展开 + JSON 序列化天然丢掉 undefined 字段）。
    // 原来用 `!== undefined` 过滤，导致「传 undefined 表示清空」的调用被静默跳过、
    // SQL 根本不生成对应片段 —— 表现为「回收站恢复无效（deleted_at 没清）」
    // 「取消完成后 completed_at 残留」「清空备注 / 清空时间保存无效」。
    if ('note' in updates) { fields.push('note = ?'); values.push(updates.note ?? null); }
    if (updates.status !== undefined) { fields.push('status = ?'); values.push(updates.status); }
    if ('startTime' in updates) { fields.push('start_time = ?'); values.push(updates.startTime ?? null); }
    if ('endTime' in updates) { fields.push('end_time = ?'); values.push(updates.endTime ?? null); }
    if (updates.isToday !== undefined) { fields.push('is_today = ?'); values.push(updates.isToday ? 1 : 0); }
    if ('completedAt' in updates) { fields.push('completed_at = ?'); values.push(updates.completedAt ?? null); }
    if ('deletedAt' in updates) { fields.push('deleted_at = ?'); values.push(updates.deletedAt ?? null); }
    if (updates.folderDate !== undefined) { fields.push('folder_date = ?'); values.push(updates.folderDate); }
    fields.push('updated_at = ?'); values.push(Date.now()); values.push(id);
    await this.db.run(`UPDATE todos SET ${fields.join(', ')} WHERE id = ?`, values);

    // v2.6.1 修复：标签关联存在 todo_tag_relations 表，必须单独同步。
    // 修复前此处完全忽略 tagIds，导致「编辑保存一次 = 标签全部丢失」
    // （表现为待办卡片回落默认颜色、再次编辑时标签显示未选中）。
    if (updates.tagIds !== undefined) {
      await this.setTodoTags(id, updates.tagIds);
    }
  }

  async deleteTodo(id: string): Promise<void> {
    await this.updateTodo(id, { deletedAt: Date.now() });
  }

  async restoreTodo(id: string): Promise<void> {
    await this.updateTodo(id, { deletedAt: undefined });
  }

  async permanentDeleteTodo(id: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM todos WHERE id = ?', [id]);
  }

  async emptyRecycleBin(): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM todos WHERE deleted_at IS NOT NULL');
  }

  async getTodosByDate(folderDate: string): Promise<Todo[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT * FROM todos WHERE folder_date = ? AND deleted_at IS NULL ORDER BY start_time ASC',
      [folderDate]
    );
    const tagMap = await this.getTagRelationsMap();
    const todos: Todo[] = [];
    if (result.values) {
      for (const row of result.values) {
        todos.push(this.rowToTodo(row, tagMap.get(row.id as string) || []));
      }
    }
    return todos;
  }

  async getAllTodos(options?: { includeDeleted?: boolean }): Promise<Todo[]> {
    if (!this.db) throw new Error('Database not initialized');
    const sql = options?.includeDeleted
      ? 'SELECT * FROM todos ORDER BY created_at DESC'
      : 'SELECT * FROM todos WHERE deleted_at IS NULL ORDER BY created_at DESC';
    const result = await this.db.query(sql);
    const tagMap = await this.getTagRelationsMap();
    const todos: Todo[] = [];
    if (result.values) {
      for (const row of result.values) {
        todos.push(this.rowToTodo(row, tagMap.get(row.id as string) || []));
      }
    }
    return todos;
  }

  async getPendingTodos(): Promise<Todo[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      "SELECT * FROM todos WHERE status = 'pending' AND deleted_at IS NULL ORDER BY created_at DESC"
    );
    const tagMap = await this.getTagRelationsMap();
    const todos: Todo[] = [];
    if (result.values) {
      for (const row of result.values) {
        todos.push(this.rowToTodo(row, tagMap.get(row.id as string) || []));
      }
    }
    return todos;
  }

  async getPendingFolderDates(): Promise<string[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      "SELECT DISTINCT folder_date FROM todos WHERE status = 'pending' AND deleted_at IS NULL"
    );
    if (!result.values) return [];
    return result.values.map(row => row.folder_date as string).filter(Boolean);
  }

  async getDeletedTodos(): Promise<Todo[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM todos WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC');
    const tagMap = await this.getTagRelationsMap();
    const todos: Todo[] = [];
    if (result.values) {
      for (const row of result.values) {
        todos.push(this.rowToTodo(row, tagMap.get(row.id as string) || []));
      }
    }
    return todos;
  }

  async searchTodos(keyword: string, timeFilter: TodoSearchTimeFilter): Promise<Todo[]> {
    if (!this.db) throw new Error('Database not initialized');
    const now = Date.now();
    const retentionMs = 30 * 24 * 60 * 60 * 1000;
    let sql: string;
    const values: unknown[] = [];

    if (timeFilter === 'future') {
      sql = 'SELECT * FROM todos WHERE deleted_at IS NULL AND (end_time IS NULL OR end_time >= ?)';
      values.push(now);
    } else if (timeFilter === 'expired') {
      sql = 'SELECT * FROM todos WHERE deleted_at IS NULL AND end_time IS NOT NULL AND end_time < ?';
      values.push(now);
    } else {
      sql = 'SELECT * FROM todos WHERE deleted_at IS NOT NULL AND (? - deleted_at) > ?';
      values.push(now, retentionMs);
    }

    // 搜索词：空格分隔为多关键词（AND 语义），命中范围 = 标题 / 备注
    const keywords = keyword ? splitKeywords(keyword) : [];
    for (const kw of keywords) {
      const pat = `%${escapeLike(kw)}%`;
      sql += " AND (title LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')";
      values.push(pat, pat);
    }
    sql += ' ORDER BY created_at DESC';

    const result = await this.db.query(sql, values);
    const tagMap = await this.getTagRelationsMap();
    const todos: Todo[] = [];
    if (result.values) {
      for (const row of result.values) {
        todos.push(this.rowToTodo(row, tagMap.get(row.id as string) || []));
      }
    }
    // 相关度排序（有搜索词时）：位置 / 次数 / 字段权重 + 新鲜度微调
    if (keywords.length > 0) {
      return rankAndFilter(todos, t => relevanceScore(
        [
          { text: t.title, weight: 100 },
          { text: t.note || undefined, weight: 55 },
        ],
        keywords,
        { timestamp: t.updatedAt || t.createdAt },
      ));
    }
    return todos;
  }

  async batchUpdateTime(ids: string[], offsetMs: number): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    for (const id of ids) {
      await this.db.run(
        `UPDATE todos SET start_time = CASE WHEN start_time IS NOT NULL THEN start_time + ? ELSE NULL END,
         end_time = CASE WHEN end_time IS NOT NULL THEN end_time + ? ELSE NULL END,
         updated_at = ? WHERE id = ?`,
        [offsetMs, offsetMs, Date.now(), id]
      );
    }
  }

  async batchAddTags(ids: string[], tagIds: string[]): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    for (const todoId of ids) {
      for (const tagId of tagIds) {
        await this.db.run(
          'INSERT OR IGNORE INTO todo_tag_relations (todo_id, tag_id) VALUES (?, ?)',
          [todoId, tagId]
        );
      }
    }
  }

  // ==================== 待办标签 ====================

  async createTodoTag(name: string, color?: string, options?: { id?: string }): Promise<TodoTag> {
    if (!this.db) throw new Error('Database not initialized');
    // v2.6.1：查重（todo_tags.name 有 UNIQUE 约束，重复插入会直接抛异常）
    // 对齐 web 端行为：同名标签直接返回已有记录，不报错、不重复创建
    const dupSql = options?.id ? 'SELECT * FROM todo_tags WHERE id = ?' : 'SELECT * FROM todo_tags WHERE name = ?';
    const dupVal = options?.id || name;
    const dup = await this.db.query(dupSql, [dupVal]);
    if (dup.values && dup.values.length > 0) {
      const row = dup.values[0];
      return {
        id: row.id as string,
        name: row.name as string,
        color: (row.color as string | null) ?? undefined,
        createdAt: row.created_at as number,
      };
    }

    const tag: TodoTag = {
      id: options?.id || this.generateId(),
      name,
      color,
      createdAt: Date.now(),
    };
    await this.db.run(
      'INSERT INTO todo_tags (id, name, color, created_at) VALUES (?, ?, ?, ?)',
      [tag.id, tag.name, tag.color || null, tag.createdAt]
    );
    return tag;
  }

  async getAllTodoTags(): Promise<TodoTag[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM todo_tags ORDER BY created_at DESC');
    return result.values?.map(row => ({
      id: row.id as string,
      name: row.name as string,
      color: row.color as string | undefined,
      createdAt: row.created_at as number,
    })) || [];
  }

  async updateTodoTag(tagId: string, updates: Partial<TodoTag>): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    const fields: string[] = [];
    const values: unknown[] = [];
    if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
    if (updates.color !== undefined) { fields.push('color = ?'); values.push(updates.color); }
    values.push(tagId);
    await this.db.run(`UPDATE todo_tags SET ${fields.join(', ')} WHERE id = ?`, values);
  }

  async deleteTodoTag(tagId: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    // v2.6.1 修复：删除标签时同步清理关联表，避免留下孤儿关联
    // （todo.tagIds 指向已不存在的标签 → 卡片取色失败回落默认色）
    await this.db.run('DELETE FROM todo_tag_relations WHERE tag_id = ?', [tagId]);
    await this.db.run('DELETE FROM todo_tags WHERE id = ?', [tagId]);
  }

  async setTodoTags(todoId: string, tagIds: string[]): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    // 先清除现有关联
    await this.db.run('DELETE FROM todo_tag_relations WHERE todo_id = ?', [todoId]);
    if (tagIds.length === 0) return;
    // 再批量插入新关联（一次跨桥提交，替代逐条 run）
    await this.db.executeSet(
      tagIds.map(tagId => ({
        statement: 'INSERT OR IGNORE INTO todo_tag_relations (todo_id, tag_id) VALUES (?, ?)',
        values: [todoId, tagId],
      }))
    );
  }

  // ==================== 模板 ====================

  async createTemplate(name: string, options?: { id?: string }): Promise<TodoTemplate> {
    if (!this.db) throw new Error('Database not initialized');
    const template: TodoTemplate = {
      id: options?.id || this.generateId(),
      name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await this.db.run(
      'INSERT INTO todo_templates (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)',
      [template.id, template.name, template.createdAt, template.updatedAt]
    );
    return template;
  }

  async getAllTemplates(): Promise<TodoTemplate[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM todo_templates ORDER BY created_at DESC');
    return result.values?.map(row => ({
      id: row.id as string,
      name: row.name as string,
      autoWeekdays: (row.auto_weekdays as string) || undefined,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    })) || [];
  }

  async getTemplateById(id: string): Promise<TodoTemplate | null> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM todo_templates WHERE id = ?', [id]);
    if (!result.values || result.values.length === 0) return null;
    return {
      id: result.values[0].id as string,
      name: result.values[0].name as string,
      autoWeekdays: (result.values[0].auto_weekdays as string) || undefined,
      createdAt: result.values[0].created_at as number,
      updatedAt: result.values[0].updated_at as number,
    };
  }

  async updateTemplate(id: string, updates: Partial<TodoTemplate>): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    const fields: string[] = [];
    const values: unknown[] = [];
    if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
    // v3.5.0: 「自动应用」周几规则（key 存在即更新，传空串/undefined 写 NULL 清空）
    if ('autoWeekdays' in updates) { fields.push('auto_weekdays = ?'); values.push(updates.autoWeekdays || null); }
    fields.push('updated_at = ?'); values.push(Date.now()); values.push(id);
    await this.db.run(`UPDATE todo_templates SET ${fields.join(', ')} WHERE id = ?`, values);
  }

  async deleteTemplate(id: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM todo_templates WHERE id = ?', [id]);
    await this.db.run('DELETE FROM todo_template_items WHERE template_id = ?', [id]);
  }

  async getTemplateItems(templateId: string): Promise<TodoTemplateItem[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query(
      'SELECT * FROM todo_template_items WHERE template_id = ? ORDER BY sort_order ASC',
      [templateId]
    );
    return result.values?.map(row => ({
      id: row.id as string,
      templateId: row.template_id as string,
      title: row.title as string,
      note: (row.note as string | null) ?? undefined,
      // v6.3.0：SQLite 的可空列读回来是 null 而不是 undefined。
      // 以前直接 `as number | undefined`，运行时仍是 null —— 下游
      // `item.startTime !== undefined` 判空失效，把「没设时间」算成 0 点，
      // 于是应用模板会生成 00:00–00:00 的假时间。这里统一归一到 undefined。
      startTime: (row.start_time as number | null) ?? undefined,
      endTime: (row.end_time as number | null) ?? undefined,
      isToday: Boolean(row.is_today),
      tagIds: (row.tag_ids as string | null) ?? undefined,
      sortOrder: row.sort_order as number,
    })) || [];
  }

  async getAllTemplateItems(): Promise<TodoTemplateItem[]> {
    if (!this.db) throw new Error('Database not initialized');
    const result = await this.db.query('SELECT * FROM todo_template_items ORDER BY template_id ASC, sort_order ASC');
    return result.values?.map(row => ({
      id: row.id as string,
      templateId: row.template_id as string,
      title: row.title as string,
      note: (row.note as string | null) ?? undefined,
      startTime: (row.start_time as number | null) ?? undefined,
      endTime: (row.end_time as number | null) ?? undefined,
      isToday: Boolean(row.is_today),
      tagIds: (row.tag_ids as string | null) ?? undefined,
      sortOrder: row.sort_order as number,
    })) || [];
  }

  async addTemplateItem(item: Omit<TodoTemplateItem, 'id'> & { id?: string }): Promise<TodoTemplateItem> {
    if (!this.db) throw new Error('Database not initialized');
    const id = item.id || this.generateId();
    await this.db.run(
      `INSERT INTO todo_template_items (id, template_id, title, note, start_time, end_time, is_today, tag_ids, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, item.templateId, item.title, item.note || null, item.startTime || null, item.endTime || null,
       item.isToday ? 1 : 0, item.tagIds || null, item.sortOrder]
    );
    return { ...item, id };
  }

  async updateTemplateItem(id: string, updates: Partial<TodoTemplateItem>): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    const fields: string[] = [];
    const values: unknown[] = [];
    if (updates.title !== undefined) { fields.push('title = ?'); values.push(updates.title); }
    // v3.5.0：可空字段用「key 存在即更新」判断（对齐 todos 的 v3.2.1 修复）：
    // 传 undefined 表示清空（写 SQL NULL），否则「清空备注/时间/标签」会被静默跳过。
    if ('note' in updates) { fields.push('note = ?'); values.push(updates.note ?? null); }
    if ('startTime' in updates) { fields.push('start_time = ?'); values.push(updates.startTime ?? null); }
    if ('endTime' in updates) { fields.push('end_time = ?'); values.push(updates.endTime ?? null); }
    if (updates.isToday !== undefined) { fields.push('is_today = ?'); values.push(updates.isToday ? 1 : 0); }
    if ('tagIds' in updates) { fields.push('tag_ids = ?'); values.push(updates.tagIds ?? null); }
    if (updates.sortOrder !== undefined) { fields.push('sort_order = ?'); values.push(updates.sortOrder); }
    values.push(id);
    await this.db.run(`UPDATE todo_template_items SET ${fields.join(', ')} WHERE id = ?`, values);
  }

  async deleteTemplateItem(id: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    await this.db.run('DELETE FROM todo_template_items WHERE id = ?', [id]);
  }

  async importTemplateToDate(templateId: string, folderDate: string): Promise<Todo[]> {
    if (!this.db) throw new Error('Database not initialized');
    const items = await this.getTemplateItems(templateId);
    const created: Todo[] = [];

    const [year, month, day] = folderDate.split('-').map(Number);
    const baseTime = new Date(year, month - 1, day).getTime();

    for (const item of items) {
      // 判空必须用 != null：模板项没设时间时是 undefined（老数据可能是 null），
      // 两者都不该被算成「当天 00:00」。只有真的设了分钟数才落到具体时刻。
      const hasStart = item.startTime != null;
      const hasEnd = item.endTime != null;
      const todo = await this.createTodo({
        title: item.title,
        note: item.note,
        status: 'pending',
        startTime: hasStart ? baseTime + Number(item.startTime) * 60 * 1000 : undefined,
        endTime: hasEnd ? baseTime + Number(item.endTime) * 60 * 1000 : undefined,
        isToday: item.isToday,
        tagIds: item.tagIds ? JSON.parse(item.tagIds) : undefined,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        folderDate,
      });
      created.push(todo);
    }

    return created;
  }

  // ==================== 工具 ====================

  /**
   * 批量获取待办标签关系（一次全量查询 + 内存分组，消除 N+1）
   */
  private async getTagRelationsMap(): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (!this.db) return map;
    const result = await this.db.query('SELECT todo_id, tag_id FROM todo_tag_relations');
    if (result.values) {
      for (const row of result.values) {
        const todoId = row.todo_id as string;
        const list = map.get(todoId) || [];
        list.push(row.tag_id as string);
        map.set(todoId, list);
      }
    }
    return map;
  }

  /** 行 → Todo（同步；标签由调用方批量查好传进来，避免逐行跨桥） */
  private rowToTodo(row: Record<string, unknown>, presetTagIds: string[]): Todo {
    const tagIds = presetTagIds.length > 0 ? presetTagIds : undefined;

    return {
      id: row.id as string,
      title: row.title as string,
      note: (row.note as string | null) ?? undefined,
      status: row.status as 'pending' | 'done',
      startTime: (row.start_time as number | null) ?? undefined,
      endTime: (row.end_time as number | null) ?? undefined,
      isToday: Boolean(row.is_today),
      tagIds,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
      completedAt: (row.completed_at as number | null) ?? undefined,
      deletedAt: (row.deleted_at as number | null) ?? undefined,
      folderDate: row.folder_date as string,
    };
  }

  private generateId(): string {
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
  }
}

export { NativeTodoDatabaseService };
export default NativeTodoDatabaseService;
