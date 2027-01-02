/**
 * 备份/恢复类型定义
 */

/** 备份类型 */
export type BackupType = 'auto' | 'manual';

/** 备份元数据（manifest.json） */
export interface BackupManifest {
  /** 备份格式版本 */
  version: string;
  /** 备份时间戳（ms） */
  timestamp: number;
  /** 备份类型 */
  type: BackupType;
  /** 设备 ID 哈希（短） */
  deviceId: string;
  /** 设备名称 */
  deviceName: string;
  /** 条目数量 */
  entryCount: number;
  /** 待办数量 */
  todoCount: number;
  /** 标签数量 */
  tagCount: number;
  /** 组数量 */
  groupCount: number;
  /** 应用版本号 */
  appVersion: string;
  /** 对话会话数量（v2.0.0 新增） */
  chatSessionCount?: number;
  /** 作品数量（v2.1 新增） */
  workCount?: number;
  /** 备份携带的文件块数量（作品文件 / 原图 / 聊天图片 / 备忘录图片，v2.1 新增） */
  fileCount?: number;
  /** 聊天图片数量（v2.1 新增） */
  chatImageCount?: number;
  /** 备忘录图片数量（v2.1 新增） */
  memoImageCount?: number;
  /** 文件块原始字节总数（v2.1 新增） */
  blobBytes?: number;
  /** 因超过 5MB 未备份的文件数（v2.1 新增） */
  skippedFileCount?: number;
  /** 随备份携带的 localStorage 键数（v2.1 新增） */
  localDataKeys?: number;
  /** v7.0.0：本次真正读盘+哈希的文件块数（新增/变化过的） */
  newFileCount?: number;
  /** v7.0.0：命中文件指纹索引、直接复用的文件块数 */
  reusedFileCount?: number;
  /** v7.0.0：本次备份耗时（毫秒） */
  durationMs?: number;
}

/** 备份条目（用于列表显示） */
export interface BackupItem {
  /** 文件名 */
  filename: string;
  /** 完整路径 */
  path: string;
  /** manifest */
  manifest: BackupManifest;
  /** 文件大小（字节） */
  size: number;
  /** 备份格式：indexed=索引式（v2，内容去重）；zip=旧全量 zip */
  format?: 'indexed' | 'zip';
}

/** 恢复结果 */
export interface RestoreResult {
  /** 条目：新增/跳过 */
  entriesImported: number;
  entriesSkipped: number;
  /** 待办：新增/跳过 */
  todosImported: number;
  todosSkipped: number;
  /** 标签：新增/跳过 */
  tagsImported: number;
  tagsSkipped: number;
  /** 组：新增/跳过 */
  groupsImported: number;
  groupsSkipped: number;
  /** 对话会话：新增/跳过（v2.0.0 新增） */
  chatSessionsImported?: number;
  chatSessionsSkipped?: number;
  /** 聊天图片文件恢复数量（v3.5.3 新增；路径直接沿用备份内路径） */
  chatImagesRestored?: number;
  /** 文件块恢复数量（v2.1：作品 / 原图 / 聊天图片，不含备忘录图片） */
  filesRestored?: number;
  /** 文件块缺失数量（v2.1） */
  filesSkipped?: number;
  /** 备忘录图片恢复张数（v2.1） */
  memoImagesRestored?: number;
  /** localStorage 业务数据恢复的键数量（v2.1） */
  localDataRestored?: number;
  /** 错误信息 */
  errors: string[];
}
