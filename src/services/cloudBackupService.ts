/**
 * 云端备份服务（Cloudflare D1 + R2）
 *
 * v2.2.0 重构：
 * - 连接层改为函数式调用（d1Query / r2PutBase64Image 等）
 * - 配置硬编码到 config/cloudflare.ts，不再从 localStorage 读取
 * - 原生端用 CapacitorHttp 绕过 CORS
 * - testConnection 轻量化
 *
 * 功能：
 * 1. 增量备份本地数据到 D1（文本）+ R2（附件）
 * 2. 从云端恢复数据到本地（合并模式，跳过已存在 hash）
 * 3. 测试连接
 *
 * 增量策略：
 * - 首次备份：D1 空库 → 全量导入（自然全量）
 * - 后续备份：按 updated_at > last_backup_ts 增量上传
 * - 删除同步：本地删除的条目在 D1 标记 is_deleted=1
 */
import {
  d1Query,
  d1BatchExec,
  d1BatchInsert,
  d1InitSchema,
  d1InitSchemaOnce,
  d1GetSyncState,
  d1SetSyncState,
  d1TestConnection,
} from './d1Client';
import {
  r2PutBase64Image,
  r2GetBase64,
  r2TestConnection,
} from './r2Client';
import { getDatabase } from './database';
import { getTodoDatabase } from './todoDatabase';
import { Filesystem, Directory } from './filesystemAdapter';
import { contentHash } from '@/features/datamanager/types';
import {
  LOCAL_DATA_KEYS,
  POST_RESTORE_CACHE_KEYS,
  WORK_MEDIA_MAX_BYTES,
  base64ByteLength,
  base64ToUtf8,
  listDirRecursive,
  readAllMemoImages,
  sha256OfBase64,
  writeAllMemoImages,
} from './backupAssets';
import { invalidateAllWorksCache } from './workLibrary';
import {
  R2_ATTACHMENT_PREFIX,
  R2_FILE_PREFIX,
} from './cloudBackupTypes';
import type {
  CloudBackupResult,
  CloudRestoreResult,
  CloudFileArea,
} from './cloudBackupTypes';

const APP_VERSION = '6.2.0';
const SYNC_STATE_KEY = 'last_backup_ts';

/** 并发批处理（限制并发数，避免一次性发起过多 I/O） */
async function runBatch<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = new Array(Math.min(limit, items.length || 1)).fill(0).map(async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** ============ 测试连接 ============ */

export async function testCloudConnection(): Promise<{ d1: string; r2: string; ok: boolean }> {
  const [d1Result, r2Result] = await Promise.all([
    d1TestConnection(),
    r2TestConnection(),
  ]);

  return {
    d1: d1Result.message,
    r2: r2Result.message,
    ok: d1Result.ok && r2Result.ok,
  };
}

/**
 * 单独暴露两个探测，方便设置页「先回来的先显示」。
 * （D1 通常 <1s，R2 要 2~4s；一起 Promise.all 会让用户对着「测试中」干等最慢的那个。）
 */
export { d1TestConnection, r2TestConnection };

/** ============ 备份 ============ */

/**
 * 执行增量备份到云端
 *
 * v2.3.0 性能重构：
 * - 所有逐条 `await d1Query` 改为 `d1BatchInsert`（并发 10），网络往返次数不变但**并行**发出
 * - 消除 N+1：links / templateItems 一次性取回后内存分组
 * - `d1InitSchema` → `d1InitSchemaOnce`，建表只在首次执行
 */
export async function backupToCloud(): Promise<CloudBackupResult> {
  const startTime = Date.now();
  const result: CloudBackupResult = {
    batchId: `backup_${Date.now()}`,
    timestamp: startTime,
    entriesSynced: 0,
    todosSynced: 0,
    tagsSynced: 0,
    groupsSynced: 0,
    linksSynced: 0,
    templatesSynced: 0,
    attachmentsUploaded: 0,
    deletionsSynced: 0,
    duration: 0,
    errors: [],
  };

  const db = await getDatabase();
  const todoDb = await getTodoDatabase();

  // 确保数据库连接健康
  await (db as any).ensureConnection?.();
  await (todoDb as any).ensureConnection?.();

  // 确保 D1 表结构存在（进程内只执行一次，不再每次备份重复建表）
  await d1InitSchemaOnce();

  // 读取上次备份时间戳（首次备份时为 0 → 全量）
  const lastBackupTsStr = await d1GetSyncState(SYNC_STATE_KEY);
  const lastBackupTs = lastBackupTsStr ? parseInt(lastBackupTsStr, 10) : 0;

  // 收集本地数据（含 links / templateItems，避免逐条查询的 N+1）
  const [
    entries, tags, groups, allTodos, allTodoTags, allTemplates, allAttachments,
    links, allTemplateItems,
  ] = await Promise.all([
    db.getAllEntries(),
    db.getAllTags(),
    db.getAllGroups(),
    todoDb.getAllTodos(),
    todoDb.getAllTodoTags(),
    todoDb.getAllTemplates(),
    db.getAllAttachments(),
    db.getAllLinks(),
    todoDb.getAllTemplateItems(),
  ]);

  // 模板条目内存分组（替代逐模板查询）
  const itemsByTemplate = new Map<string, typeof allTemplateItems>();
  for (const item of allTemplateItems) {
    const list = itemsByTemplate.get(item.templateId) || [];
    list.push(item);
    itemsByTemplate.set(item.templateId, list);
  }

  // ===== 同步 entries（增量：updated_at > lastBackupTs）=====
  const changedEntries = entries.filter(e => e.updatedAt > lastBackupTs);
  const entryParams: any[][] = [];
  const entryTagSql = 'INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)';
  const entryTagParams: any[][] = [];
  const entryTagClearParams: any[][] = [];

  for (const entry of changedEntries) {
    entryParams.push([
      entry.id,
      entry.content,
      entry.source || null,
      entry.supplement || null,
      entry.isStarred ? 1 : 0,
      entry.createdAt,
      entry.updatedAt,
      entry.copyCount || 0,
      contentHash(entry.content || ''),
      result.batchId,
    ]);
    if (entry.tags && entry.tags.length > 0) {
      entryTagClearParams.push([entry.id]);
      for (const tag of entry.tags) {
        entryTagParams.push([entry.id, tag.id]);
      }
    }
  }

  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO entries
       (id, content, source, supplement, is_starred, is_deleted, created_at, updated_at, copy_count, content_hash, backup_batch_id)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      entryParams,
    );
    result.entriesSynced = entryParams.length;
  } catch (err) {
    result.errors.push(`entries 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (entryTagClearParams.length > 0) {
    await d1BatchInsert('DELETE FROM entry_tags WHERE entry_id = ?', entryTagClearParams);
    await d1BatchInsert(entryTagSql, entryTagParams);
  }

  // ===== 同步 tags（增量：createdAt > lastBackupTs）=====
  const newTags = tags.filter(t => t.createdAt > lastBackupTs);
  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO tags
       (id, name, color, is_smart, search_criteria, is_deleted, created_at, updated_at, backup_batch_id)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      newTags.map(tag => [
        tag.id,
        tag.name,
        tag.color || null,
        tag.isSmart ? 1 : 0,
        tag.searchCriteria ? JSON.stringify(tag.searchCriteria) : null,
        tag.createdAt,
        Date.now(),
        result.batchId,
      ]),
    );
    result.tagsSynced = newTags.length;
  } catch (err) {
    result.errors.push(`tags 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 同步 groups（增量：D1 中不存在的新 group）=====
  const existingGroupIds = new Set<string>(
    (await d1Query('SELECT id FROM groups_table WHERE is_deleted = 0', [])).map((r: any) => r.id)
  );
  const newGroups = groups.filter(g => !existingGroupIds.has(g.id));
  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO groups_table
       (id, name, sort_order, is_deleted, backup_batch_id)
       VALUES (?, ?, ?, 0, ?)`,
      newGroups.map(group => [group.id, group.name, group.sortOrder || 0, result.batchId]),
    );
    result.groupsSynced = newGroups.length;
  } catch (err) {
    result.errors.push(`groups 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 同步 links（增量：createdAt > lastBackupTs）=====
  const newLinks = links.filter(l => l.createdAt > lastBackupTs);
  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO links
       (id, source_id, target_id, description, is_deleted, created_at, backup_batch_id)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
      newLinks.map(link => [
        link.id, link.sourceId, link.targetId, link.description || null,
        link.createdAt, result.batchId,
      ]),
    );
    result.linksSynced = newLinks.length;
  } catch (err) {
    result.errors.push(`links 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 同步 todos =====
  const changedTodos = allTodos.filter(t => (t.updatedAt || t.createdAt) > lastBackupTs);
  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO todos
       (id, title, note, folder_date, time, is_done, is_today, is_deleted, created_at, updated_at, completed_at, backup_batch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      changedTodos.map(todo => [
        todo.id,
        todo.title,
        todo.note || null,
        todo.folderDate || null,
        todo.startTime != null ? String(todo.startTime) : null,
        todo.status === 'done' ? 1 : 0,
        todo.isToday ? 1 : 0,
        todo.createdAt,
        todo.updatedAt || todo.createdAt,
        todo.completedAt || null,
        result.batchId,
      ]),
    );
    result.todosSynced = changedTodos.length;
  } catch (err) {
    result.errors.push(`todos 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 同步 todo tags（增量：createdAt > lastBackupTs）=====
  const newTodoTags = allTodoTags.filter(tt => tt.createdAt > lastBackupTs);
  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO todo_tags
       (id, name, color, is_deleted, backup_batch_id)
       VALUES (?, ?, ?, 0, ?)`,
      newTodoTags.map(tt => [tt.id, tt.name, tt.color || null, result.batchId]),
    );
  } catch (err) {
    result.errors.push(`todo_tags 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 同步 templates + items（items 一次性取回，无 N+1）=====
  const changedTemplateIds = new Set(
    allTemplates.filter(t => t.updatedAt > lastBackupTs).map(t => t.id)
  );
  const changedTemplates = allTemplates.filter(t => changedTemplateIds.has(t.id));
  const templateItemParams: any[][] = [];
  const existingItemIds = new Set<string>(
    (await d1Query('SELECT id FROM template_items', [])).map((r: any) => r.id)
  );
  for (const tpl of changedTemplates) {
    const items = itemsByTemplate.get(tpl.id) || [];
    for (const item of items) {
      if (existingItemIds.has(item.id)) continue;
      templateItemParams.push([
        item.id, tpl.id, item.title || null, item.note || null,
        item.startTime != null ? String(item.startTime) : null,
        item.sortOrder || 0, result.batchId,
      ]);
    }
  }
  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO templates
       (id, name, auto_weekdays, is_deleted, backup_batch_id)
       VALUES (?, ?, ?, 0, ?)`,
      changedTemplates.map(t => [t.id, t.name, t.autoWeekdays || null, result.batchId]),
    );
    result.templatesSynced = changedTemplates.length;
    await d1BatchInsert(
      `INSERT OR REPLACE INTO template_items
       (id, template_id, title, note, time, sort_order, backup_batch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      templateItemParams,
    );
  } catch (err) {
    result.errors.push(`templates 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 同步附件到 R2 + D1 元数据 =====
  const existingAttRows = await d1Query('SELECT id FROM attachments_meta WHERE is_deleted = 0', []);
  const existingAttIds = new Set(existingAttRows.map((r: any) => r.id));

  const attMetaParams: any[][] = [];
  const newAtts = allAttachments.filter(att => !existingAttIds.has(att.id));

  // 并发读本地附件文件（I/O 大头，先并行读出来）
  await runBatch(newAtts, 4, async (att) => {
    const r2KeyOrig = `${R2_ATTACHMENT_PREFIX}${att.id}_orig.jpg`;
    const r2KeyThumb = `${R2_ATTACHMENT_PREFIX}${att.id}_thumb.jpg`;
    try {
      const [origRes, thumbRes] = await Promise.all([
        Filesystem.readFile({ path: att.filePath, directory: Directory.Data }).catch(() => null),
        Filesystem.readFile({ path: att.thumbPath, directory: Directory.Data }).catch(() => null),
      ]);
      // 原图 + 缩略图并发上传
      await Promise.all([
        origRes
          ? r2PutBase64Image(r2KeyOrig, origRes.data as string, att.mimeType || 'image/jpeg')
              .catch(() => result.errors.push(`附件原图上传失败 att=${att.id}`))
          : Promise.resolve().then(() => result.errors.push(`附件原图缺失 att=${att.id}, 跳过上传`)),
        thumbRes
          ? r2PutBase64Image(r2KeyThumb, thumbRes.data as string, att.mimeType || 'image/jpeg')
              .catch(() => result.errors.push(`附件缩略图上传失败 att=${att.id}`))
          : Promise.resolve().then(() => result.errors.push(`附件缩略图缺失 att=${att.id}, 跳过上传`)),
      ]);
      result.attachmentsUploaded++;
    } catch (err) {
      result.errors.push(`attachment ${att.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // 全量附件元数据批量写 D1
  for (const att of allAttachments) {
    attMetaParams.push([
      att.id,
      att.entryId,
      `${R2_ATTACHMENT_PREFIX}${att.id}_orig.jpg`,
      `${R2_ATTACHMENT_PREFIX}${att.id}_thumb.jpg`,
      att.mimeType || 'image/jpeg',
      att.sortOrder || 0,
      att.createdAt,
      result.batchId,
    ]);
  }
  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO attachments_meta
       (id, entry_id, r2_key_orig, r2_key_thumb, mime_type, sort_order, is_deleted, created_at, backup_batch_id)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      attMetaParams,
    );
  } catch (err) {
    result.errors.push(`attachments_meta 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 同步删除（软删）=====
  const [d1EntryIds, d1TodoIds] = await Promise.all([
    d1Query('SELECT id FROM entries WHERE is_deleted = 0', []),
    d1Query('SELECT id FROM todos WHERE is_deleted = 0', []),
  ]);
  const localEntryIds = new Set(entries.map(e => e.id));
  const localTodoIds = new Set(allTodos.map(t => t.id));
  const delEntryParams = d1EntryIds.filter((r: any) => !localEntryIds.has(r.id)).map((r: any) => [r.id]);
  const delTodoParams = d1TodoIds.filter((r: any) => !localTodoIds.has(r.id)).map((r: any) => [r.id]);
  if (delEntryParams.length > 0) {
    await d1BatchInsert('UPDATE entries SET is_deleted = 1 WHERE id = ?', delEntryParams);
  }
  if (delTodoParams.length > 0) {
    await d1BatchInsert('UPDATE todos SET is_deleted = 1 WHERE id = ?', delTodoParams);
  }
  result.deletionsSynced = delEntryParams.length + delTodoParams.length;

  // ===== 写入备份 manifest =====
  await d1Query(
    `INSERT INTO _backup_manifests
     (id, timestamp, type, entry_count, todo_count, tag_count, group_count, attachment_count, app_version, created_at)
     VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?)`,
    [
      result.batchId,
      startTime,
      entries.length,
      allTodos.length,
      tags.length,
      groups.length,
      allAttachments.length,
      APP_VERSION,
      Date.now(),
    ]
  );

  // ===== 同步对话历史（批量）=====
  const localChatSessions = await db.getAllChatSessions();
  const changedSessions = localChatSessions.filter(s => s.updatedAt > lastBackupTs);
  try {
    await d1BatchInsert(
      `INSERT OR REPLACE INTO chat_sessions
         (id, title, messages, model, mcp_enabled_tools, mcp_search_results,
          created_at, updated_at, backup_batch_id, message_count, thinking_enabled, thinking_effort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      changedSessions.map(session => [
        session.id,
        session.title,
        JSON.stringify(session.messages),
        session.model || null,
        session.mcpEnabledTools ? JSON.stringify(session.mcpEnabledTools) : null,
        session.mcpSearchResults ? JSON.stringify(session.mcpSearchResults) : null,
        session.createdAt,
        session.updatedAt,
        result.batchId,
        // v2.1：摘要条数 + 思考设置（原来云端完全没有这三列）
        session.messageCount ?? null,
        session.thinkingEnabled === undefined ? null : (session.thinkingEnabled ? 1 : 0),
        session.thinkingEffort ?? null,
      ]),
    );
  } catch (err) {
    result.errors.push(`chat_sessions 批量同步失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 同步文件资产 + localStorage 业务数据（v2.1）=====
  await syncFileAssets(result);
  await syncLocalKv(result);

  // ===== 更新同步状态 =====
  await d1SetSyncState(SYNC_STATE_KEY, String(startTime));

  result.duration = Date.now() - startTime;
  return result;
}

/* ============ 文件资产同步（v2.1） ============ */

/** R2 key：files/<area>/<path>，逐段 URI 编码（中文 / 空格 / 特殊符号都能存） */
function r2FileKey(area: CloudFileArea, path: string): string {
  // path 一般已经是 `works/xxx` 这种带区域前缀的 Data 相对路径，避免出现 files/works/works/...
  const rel = path.startsWith(`${area}/`) ? path.slice(area.length + 1) : path;
  const encoded = rel.split('/').map(seg => encodeURIComponent(seg)).join('/');
  return `${R2_FILE_PREFIX}${area}/${encoded}`;
}

/** 按扩展名猜 Content-Type（R2 只是存对象，不需要很精确） */
function mimeOf(path: string): string {
  const ext = (/\.([a-zA-Z0-9]+)$/.exec(path)?.[1] || '').toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'html' || ext === 'htm') return 'text/html; charset=utf-8';
  if (ext === 'css') return 'text/css; charset=utf-8';
  if (ext === 'js' || ext === 'mjs') return 'text/javascript; charset=utf-8';
  if (ext === 'json') return 'application/json';
  if (ext === 'md') return 'text/markdown; charset=utf-8';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'mp4') return 'video/mp4';
  if (ext === 'pdf') return 'application/pdf';
  return 'application/octet-stream';
}

/**
 * 同步文件资产到 R2（按内容 sha 增量）
 *
 * 口径与本地备份一致：
 * - 作品库单文件 >5MB 跳过（资源型资产）
 * - 附件原图 / 聊天图片 / 备忘录图片不设上限
 * - chat-files 上传缓存不备份
 */
async function syncFileAssets(result: CloudBackupResult): Promise<void> {
  result.filesUploaded = 0;
  result.filesSkipped = 0;

  // 云端已有清单（sha 相同就不必重传）
  let existing: any[] = [];
  try {
    existing = await d1Query('SELECT area, path, sha, is_deleted FROM files', []);
  } catch (err) {
    result.errors.push(`files 表读取失败: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const known = new Map<string, string>();
  const allKeys = new Set<string>();
  for (const r of existing) {
    const k = `${r.area}\u0000${r.path}`;
    allKeys.add(k);
    if (r.is_deleted !== 1) known.set(k, r.sha || '');
  }

  const rows: any[][] = [];
  const seen = new Set<string>();
  let skippedCount = 0;

  /** 单个文件：算 sha → 需要才传 R2 → 记一行清单 */
  const handleFile = async (area: CloudFileArea, path: string, base64: string, mime?: string) => {
    const k = `${area}\u0000${path}`;
    if (seen.has(k)) return;
    seen.add(k);
    const size = base64ByteLength(base64);
    const sha = await sha256OfBase64(base64);
    if (known.get(k) !== sha) {
      await r2PutBase64Image(r2FileKey(area, path), base64, mime || mimeOf(path));
      result.filesUploaded = (result.filesUploaded ?? 0) + 1;
    }
    rows.push([area, path, sha, size, result.batchId]);
  };

  /** 从本地 Data 读一个文件再处理（读不到就静默跳过） */
  const handleDataFile = async (area: CloudFileArea, path: string, maxBytes?: number) => {
    try {
      const res = await Filesystem.readFile({ path, directory: Directory.Data });
      const b64 = res.data as string;
      if (maxBytes !== undefined && base64ByteLength(b64) > maxBytes) {
        skippedCount++;
        result.errors.push(`超过 5MB 未上传: ${path}`);
        return;
      }
      await handleFile(area, path, b64);
    } catch {
      /* 文件缺失（换机 / 被清理）→ 跳过 */
    }
  };

  try {
    // 作品库（>5MB 的资源文件跳过）
    const workFiles = await listDirRecursive('works');
    await runBatch(workFiles, 3, async (wf) => {
      const p = `works/${wf.rel}`;
      if (wf.size > WORK_MEDIA_MAX_BYTES) {
        skippedCount++;
        result.errors.push(`超过 5MB 未上传: ${p}`);
        return;
      }
      await handleDataFile('works', p, WORK_MEDIA_MAX_BYTES);
    });

    // 附件原图/缩略图由既有的 attachments_meta + R2 链路负责，这里不重复上传
    // （本地备份没有云端的附件表，所以本地那一份仍然要把原图塞进块池）

    // 聊天图片
    const chatFiles = await listDirRecursive('chat-images');
    await runBatch(chatFiles, 3, async (cf) => {
      await handleDataFile('chat-images', `chat-images/${cf.rel}`);
    });

    // 备忘录图片（IndexedDB → R2）
    const memoImages = await readAllMemoImages();
    for (const mi of memoImages) {
      await handleFile('memo-images', `${mi.id}.jpg`, mi.base64, 'image/jpeg');
    }
  } catch (err) {
    result.errors.push(`文件资产收集失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 写清单（一次批量）
  if (rows.length > 0) {
    try {
      await d1BatchInsert(
        `INSERT OR REPLACE INTO files (area, path, sha, size, is_deleted, backup_batch_id)
         VALUES (?, ?, ?, ?, 0, ?)`,
        rows,
      );
    } catch (err) {
      result.errors.push(`files 清单写入失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 本地已不存在的文件 → 云端标记删除（只动已知的，不误删）
  const delParams: any[][] = [];
  for (const r of existing) {
    if (r.is_deleted === 1) continue;
    if (!seen.has(`${r.area}\u0000${r.path}`)) delParams.push([r.area, r.path]);
  }
  if (delParams.length > 0) {
    try {
      await d1BatchInsert('UPDATE files SET is_deleted = 1 WHERE area = ? AND path = ?', delParams);
    } catch (err) {
      result.errors.push(`files 删除同步失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  result.filesSkipped = skippedCount;
}

/**
 * 同步 localStorage 业务数据到 D1
 *
 * 单条超过 100KB（备忘录正文可能几 MB）改存 R2，D1 里只留 `#r2#<key>` 引用 ——
 * 避免撞 D1 的单行大小限制。
 */
async function syncLocalKv(result: CloudBackupResult): Promise<void> {
  result.localKvSynced = 0;
  const rows: any[][] = [];
  const R2_INLINE_LIMIT = 100 * 1024;

  for (const k of LOCAL_DATA_KEYS) {
    let v: string | null = null;
    try {
      v = localStorage.getItem(k);
    } catch {
      continue;
    }
    if (v === null) continue;
    try {
      let stored = v;
      if (v.length > R2_INLINE_LIMIT) {
        const key = `${R2_FILE_PREFIX}local-kv/${encodeURIComponent(k)}.txt`;
        // 大文本按 utf8 → base64 上传（r2PutBase64Image 只负责按字节 PUT）
        const b64 = btoa(Array.from(new TextEncoder().encode(v), b => String.fromCharCode(b)).join(''));
        await r2PutBase64Image(key, b64, 'text/plain; charset=utf-8');
        stored = `#r2#${key}`;
      }
      rows.push([k, stored, Date.now(), result.batchId]);
    } catch (err) {
      result.errors.push(`本地数据同步失败 ${k}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (rows.length > 0) {
    try {
      await d1BatchInsert(
        `INSERT OR REPLACE INTO local_kv (key, value, updated_at, backup_batch_id)
         VALUES (?, ?, ?, ?)`,
        rows,
      );
      result.localKvSynced = rows.length;
    } catch (err) {
      result.errors.push(`local_kv 写入失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** ============ 恢复 ============ */

/**
 * 从云端恢复数据到本地（合并模式）
 */
export async function restoreFromCloud(): Promise<CloudRestoreResult> {
  const startTime = Date.now();
  const result: CloudRestoreResult = {
    entriesPulled: 0,
    entriesSkipped: 0,
    todosPulled: 0,
    todosSkipped: 0,
    tagsPulled: 0,
    groupsPulled: 0,
    linksPulled: 0,
    templatesPulled: 0,
    attachmentsDownloaded: 0,
    duration: 0,
    errors: [],
  };

  const db = await getDatabase();
  const todoDb = await getTodoDatabase();

  await (db as any).ensureConnection?.();
  await (todoDb as any).ensureConnection?.();

  // 确保表结构
  await d1InitSchemaOnce();

  // ===== 拉取所有未删除的 entries =====
  const d1Entries = await d1Query('SELECT * FROM entries WHERE is_deleted = 0', []);
  const existingHashes = await db.getAllContentHashes();
  /** v2.1：云端 entry id → 本地新建 id（附件恢复要靠它找对归属条目） */
  const cloudToLocalEntryId = new Map<string, string>();

  for (const row of d1Entries) {
    const hash = row.content_hash;
    if (hash && existingHashes.has(hash)) {
      result.entriesSkipped++;
      continue;
    }

    try {
      const now = Date.now();
      const newId = `${now.toString(36)}_${Math.random().toString(36).slice(2, 11)}`;

      await db.createEntry({
        id: newId,
        content: row.content,
        source: row.source || undefined,
        supplement: row.supplement || undefined,
        isStarred: row.is_starred === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        copyCount: row.copy_count || 0,
      });
      cloudToLocalEntryId.set(row.id, newId);
      existingHashes.add(hash);
      result.entriesPulled++;
    } catch (err) {
      result.errors.push(`restore entry ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ===== 拉取 tags =====
  const d1Tags = await d1Query('SELECT * FROM tags WHERE is_deleted = 0', []);
  const existingTagNames = new Set((await db.getAllTags()).map(t => t.name));

  for (const row of d1Tags) {
    if (existingTagNames.has(row.name)) continue;
    try {
      await db.createTag(row.name, {
        isSmart: row.is_smart === 1,
        searchCriteria: row.search_criteria ? JSON.parse(row.search_criteria) : undefined,
      });
      result.tagsPulled++;
    } catch (err) {
      result.errors.push(`restore tag ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ===== 拉取 groups =====
  const d1Groups = await d1Query('SELECT * FROM groups_table WHERE is_deleted = 0', []);
  const existingGroupNames = new Set((await db.getAllGroups()).map(g => g.name));

  for (const row of d1Groups) {
    if (existingGroupNames.has(row.name)) continue;
    try {
      await db.createGroup(row.name);
      result.groupsPulled++;
    } catch (err) {
      result.errors.push(`restore group ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ===== 拉取 links =====
  const d1Links = await d1Query('SELECT * FROM links WHERE is_deleted = 0', []);
  for (const row of d1Links) {
    try {
      await db.createLink(row.source_id, row.target_id, row.description || undefined);
      result.linksPulled++;
    } catch {
      // 链接的源/目标可能不存在，跳过
    }
  }

  // ===== 拉取 todos =====
  const d1Todos = await d1Query('SELECT * FROM todos WHERE is_deleted = 0', []);
  const existingTodos = await todoDb.getAllTodos();
  const existingTodoHashes = new Set<string>();
  for (const t of existingTodos) {
    existingTodoHashes.add(contentHash(t.title + '|' + (t.note || '')));
  }

  for (const row of d1Todos) {
    const hash = contentHash((row.title || '') + '|' + (row.note || ''));
    if (existingTodoHashes.has(hash)) {
      result.todosSkipped++;
      continue;
    }

    try {
      const now = Date.now();
      const newId = `${now.toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
      await todoDb.createTodo({
        id: newId,
        title: row.title,
        note: row.note,
        folderDate: row.folder_date || '',
        startTime: row.time ? parseInt(row.time, 10) : undefined,
        status: row.is_done === 1 ? 'done' : 'pending',
        isToday: row.is_today === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        completedAt: row.completed_at,
      } as any);
      existingTodoHashes.add(hash);
      result.todosPulled++;
    } catch (err) {
      result.errors.push(`restore todo ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ===== 拉取 templates =====
  const d1Templates = await d1Query('SELECT * FROM templates WHERE is_deleted = 0', []);
  const existingTplNames = new Set((await todoDb.getAllTemplates()).map(t => t.name));

  for (const row of d1Templates) {
    if (existingTplNames.has(row.name)) continue;
    try {
      const newTpl = await todoDb.createTemplate(row.name);
      // v3.5.0: 恢复「自动应用」周几规则（旧云端数据无该列 → undefined，跳过）
      if (row.auto_weekdays) {
        await todoDb.updateTemplate(newTpl.id, { autoWeekdays: row.auto_weekdays });
      }
      const items = await d1Query(
        'SELECT * FROM template_items WHERE template_id = ? ORDER BY sort_order',
        [row.id]
      );
      for (const item of items) {
        await todoDb.addTemplateItem({
          templateId: newTpl.id,
          title: item.title,
          note: item.note,
          startTime: item.start_time != null ? parseInt(item.start_time, 10) : undefined,
          sortOrder: item.sort_order,
        } as any);
      }
      result.templatesPulled++;
    } catch (err) {
      result.errors.push(`restore template ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ===== 拉取附件（从 R2 下载到本地，并发 4 显著提速）=====
  const d1Attachments = await d1Query('SELECT * FROM attachments_meta WHERE is_deleted = 0', []);
  const existingAttIds = new Set((await db.getAllAttachments()).map(a => a.id));

  const newAttRows = d1Attachments.filter((row: any) => !existingAttIds.has(row.id));

  /**
   * v2.1：把「云端 entry id」解析成「本地 entry id」。
   * 云端恢复条目时会重新生成 id，附件如果按旧 id 找就永远找不到（= 换机后图全裂）。
   * 顺序：本次新建的映射 → 同 id 已存在 → 按正文 hash 反查。
   */
  const cloudEntryHash = new Map<string, string>();
  let localHashToEntryId: Map<string, string> | null = null;
  const resolveLocalEntryId = async (cloudEntryId: string): Promise<string | null> => {
    const mapped = cloudToLocalEntryId.get(cloudEntryId);
    if (mapped) return mapped;
    try {
      const direct = await db.getEntryById(cloudEntryId);
      if (direct) return direct.id;
    } catch {
      /* 没这个方法 / 没这条记录 → 继续按 hash 找 */
    }
    if (cloudEntryHash.size === 0 && newAttRows.length > 0) {
      try {
        const rows = await d1Query('SELECT id, content_hash FROM entries WHERE is_deleted = 0', []);
        for (const r of rows) if (r.content_hash) cloudEntryHash.set(r.id, r.content_hash);
      } catch {
        /* 查不到就放弃 hash 反查 */
      }
    }
    const hash = cloudEntryHash.get(cloudEntryId);
    if (!hash) return null;
    if (!localHashToEntryId) {
      const all = await db.getAllEntries();
      localHashToEntryId = new Map(all.map(en => [contentHash(en.content || ''), en.id]));
    }
    return localHashToEntryId.get(hash) ?? null;
  };

  await runBatch(newAttRows, 4, async (row: any) => {
    try {
      const localEntryId = await resolveLocalEntryId(row.entry_id);
      if (!localEntryId) return;

      const dir = `attachments/${localEntryId}`;
      const thumbPath = `${dir}/${row.id}_thumb.jpg`;
      const filePath = `${dir}/${row.id}_orig.jpg`;

      // 缩略图 + 原图 并发下载
      await Promise.all([
        row.r2_key_thumb
          ? r2GetBase64(row.r2_key_thumb)
              .then(async thumbBase64 => {
                await Filesystem.writeFile({
                  path: thumbPath, data: thumbBase64,
                  directory: Directory.Data, recursive: true,
                });
              })
              .catch(() => { /* 缩略图下载失败忽略 */ })
          : Promise.resolve(),
        row.r2_key_orig
          ? r2GetBase64(row.r2_key_orig)
              .then(async origBase64 => {
                await Filesystem.writeFile({
                  path: filePath, data: origBase64,
                  directory: Directory.Data, recursive: true,
                });
              })
              .catch(() => { /* 原图下载失败不阻塞，缩略图已够用 */ })
          : Promise.resolve(),
      ]);

      await db.addAttachment({
        id: row.id,
        entryId: localEntryId,
        filePath,
        thumbPath,
        mimeType: row.mime_type || 'image/jpeg',
        sortOrder: row.sort_order || 0,
        createdAt: row.created_at,
      });

      result.attachmentsDownloaded++;
      existingAttIds.add(row.id);
    } catch (err) {
      result.errors.push(`restore attachment ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // ===== 拉取对话历史 =====
  try {
    const d1ChatSessions = await d1Query('SELECT * FROM chat_sessions', []);
    const localSessionIds = new Set((await db.getAllChatSessions()).map(s => s.id));
    for (const row of d1ChatSessions) {
      if (localSessionIds.has(row.id)) continue;
      try {
        await db.saveChatSession({
          id: row.id,
          title: row.title,
          messages: JSON.parse(row.messages),
          messageCount: row.message_count ?? undefined,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          model: row.model || undefined,
          mcpEnabledTools: row.mcp_enabled_tools ? JSON.parse(row.mcp_enabled_tools) : undefined,
          mcpSearchResults: row.mcp_search_results ? JSON.parse(row.mcp_search_results) : undefined,
          thinkingEnabled: row.thinking_enabled === null || row.thinking_enabled === undefined
            ? undefined
            : row.thinking_enabled === 1,
          thinkingEffort: row.thinking_effort || undefined,
        });
      } catch (err) {
        result.errors.push(`restore chat_session ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    result.errors.push(`restore chat_sessions: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ===== 恢复文件资产（v2.1）：作品 / 附件原图 / 聊天图片 / 备忘录图片 =====
  await restoreFileAssets(result);

  // ===== 恢复 localStorage 业务数据（v2.1） =====
  await restoreLocalKv(result);

  // 作品缓存必须失效，否则作品墙继续显示旧快照
  for (const k of POST_RESTORE_CACHE_KEYS) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* 忽略 */
    }
  }
  invalidateAllWorksCache();

  result.duration = Date.now() - startTime;
  return result;
}

/**
 * 从云端补回文件资产（合并模式：本地已有同内容就跳过）
 * 注意：只补缺失，不删除本地文件 —— 云端恢复是「合并」，不是「覆盖」。
 */
async function restoreFileAssets(result: CloudRestoreResult): Promise<void> {
  result.filesDownloaded = 0;
  result.filesSkipped = 0;

  let rows: any[] = [];
  try {
    rows = await d1Query('SELECT area, path, sha, size FROM files WHERE is_deleted = 0', []);
  } catch (err) {
    result.errors.push(`files 表读取失败: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (rows.length === 0) return;

  const memoRows: { id: string; base64: string }[] = [];
  let downloaded = 0;
  let skipped = 0;

  await runBatch(rows, 3, async (row) => {
    const area = row.area as CloudFileArea;
    const path = String(row.path);
    try {
      // 附件区域由 attachments_meta 链路恢复（它会按本地 entry id 重新组织目录）
      if (area === 'attachments') {
        skipped++;
        return;
      }
      // memo 图片不落文件系统，最后统一写 IndexedDB
      if (area !== 'memo-images') {
        // 本地已有同大小文件 → 认为已恢复，跳过（省流量）
        try {
          const local = await Filesystem.readFile({ path, directory: Directory.Data });
          if (base64ByteLength(local.data as string) === Number(row.size)) {
            skipped++;
            return;
          }
        } catch {
          /* 本地没有 → 继续下载 */
        }
      }
      const base64 = await r2GetBase64(r2FileKey(area, path));
      if (area === 'memo-images') {
        memoRows.push({ id: path.replace(/\.jpg$/, ''), base64 });
      } else {
        await Filesystem.writeFile({ path, data: base64, directory: Directory.Data, recursive: true });
      }
      downloaded++;
    } catch (err) {
      skipped++;
      result.errors.push(`文件恢复失败 ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  if (memoRows.length > 0) {
    const ok = await writeAllMemoImages(memoRows);
    result.filesDownloaded = (result.filesDownloaded ?? 0) + ok;
  }
  result.filesDownloaded = (result.filesDownloaded ?? 0) + downloaded;
  result.filesSkipped = skipped;
}

/**
 * 从云端写回 localStorage 业务数据（合并语义：本地已有该键就不动，避免覆盖更新的本地内容）
 */
async function restoreLocalKv(result: CloudRestoreResult): Promise<void> {
  result.localKvRestored = 0;
  let rows: any[] = [];
  try {
    rows = await d1Query('SELECT key, value FROM local_kv', []);
  } catch (err) {
    result.errors.push(`local_kv 读取失败: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  let n = 0;
  for (const row of rows) {
    const key = String(row.key);
    try {
      if (localStorage.getItem(key) !== null) continue; // 本地已有更新数据 → 不覆盖
      let value = String(row.value);
      if (value.startsWith('#r2#')) {
        const r2Key = value.slice(4);
        value = base64ToUtf8(await r2GetBase64(r2Key));
      }
      localStorage.setItem(key, value);
      n++;
    } catch (err) {
      result.errors.push(`本地数据恢复失败 ${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  result.localKvRestored = n;
}

/** ============ 查询云端备份信息 ============ */

/**
 * 获取云端备份历史列表
 */
export async function listCloudBackups(): Promise<any[]> {
  await d1InitSchemaOnce();
  return await d1Query(
    'SELECT * FROM _backup_manifests ORDER BY timestamp DESC LIMIT 50'
  );
}

/**
 * 获取上次备份时间戳
 */
export async function getLastCloudBackupTime(): Promise<number | null> {
  try {
    await d1InitSchemaOnce();
    const ts = await d1GetSyncState(SYNC_STATE_KEY);
    return ts ? parseInt(ts, 10) : null;
  } catch {
    return null;
  }
}
