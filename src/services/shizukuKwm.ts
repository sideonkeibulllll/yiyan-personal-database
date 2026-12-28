/**
 * Shizuku · 波点音乐目录导入（v7.6.0）
 *
 * 给 KWM 转换器提供「直接从波点音乐下载目录选 .kwm」的能力：
 * 安卓 11+ 不允许应用直接读别的应用的 Android/data（系统文件选择器也进不去），
 * 所以借 Shizuku 的 shell 身份读取固定目录：
 *   /storage/emulated/0/Android/data/cn.wenyu.bodian/files/BodianMusic/music/
 *
 * 对应原生插件：android/.../shizuku/ShizukuKwmPlugin.kt
 * - 目录写死在原生侧，JS 只能传纯文件名，不能传任意路径
 * - 大文件按 3MiB 分块取回（避免整份 base64 过 WebView 桥），拼成 File 后立刻清缓存副本
 * - 源 .kwm 只在转换结果保存成功后由调用方删除（见 KwmPage）
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

/** 原生侧读取的固定目录（仅用于界面展示，不传给原生） */
export const BODIAN_MUSIC_DIR =
  '/storage/emulated/0/Android/data/cn.wenyu.bodian/files/BodianMusic/music/';

/** 每块读取字节数（与原生 MAX_CHUNK 一致，3 的倍数方便 base64） */
const READ_CHUNK_BYTES = 3 * 1024 * 1024;

export interface ShizukuStatus {
  /** 设备/应用是否支持 Shizuku（安卓 7.0+ 且插件已注册） */
  supported: boolean;
  /** 是否安装了 Shizuku App */
  installed: boolean;
  /** Shizuku 服务是否正在运行 */
  running: boolean;
  /** 本应用是否已获得 Shizuku 授权 */
  authorized: boolean;
}

export interface BodianKwmFile {
  /** 纯文件名（如 `歌名-歌手-123456.kwm`） */
  name: string;
  /** 字节数 */
  size: number;
  /** 修改时间（秒级 Unix 时间戳） */
  mtime: number;
}

interface ShizukuKwmNativePlugin {
  status(): Promise<ShizukuStatus>;
  requestPermission(): Promise<{ granted: boolean }>;
  listMusic(): Promise<{ files: BodianKwmFile[] }>;
  importToCache(options: { name: string }): Promise<{ path: string; size: number }>;
  readCacheChunk(options: { offset: number; length: number; path: string }): Promise<{
    data: string;
    eof: boolean;
    size: number;
  }>;
  deleteCache(options: { path: string }): Promise<{ deleted: boolean }>;
  deleteSource(options: { name: string }): Promise<{ ok: boolean }>;
}

const Native = registerPlugin<ShizukuKwmNativePlugin>('ShizukuKwm');

const UNSUPPORTED: ShizukuStatus = {
  supported: false,
  installed: false,
  running: false,
  authorized: false,
};

/** 仅安卓原生环境才有这个入口 */
export function isShizukuPlatform(): boolean {
  return Capacitor.getPlatform() === 'android';
}

/** 把原生/桥接异常转成一句可显示的中文 */
export function shizukuErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  const msg = typeof err === 'string' ? err : String((err as { message?: string } | null)?.message ?? '');
  return msg || 'Shizuku 操作失败';
}

/** 查询 Shizuku 当前状态；插件不存在（低版本系统）时返回不支持 */
export async function getShizukuStatus(): Promise<ShizukuStatus> {
  if (!isShizukuPlatform()) return UNSUPPORTED;
  try {
    const res = await Native.status();
    return {
      supported: res?.supported !== false,
      installed: Boolean(res?.installed),
      running: Boolean(res?.running),
      authorized: Boolean(res?.authorized),
    };
  } catch {
    return UNSUPPORTED;
  }
}

/** 发起 Shizuku 授权请求（会弹 Shizuku 的允许框） */
export async function requestShizukuPermission(): Promise<boolean> {
  if (!isShizukuPlatform()) return false;
  const res = await Native.requestPermission();
  return Boolean(res?.granted);
}

/** 列出波点音乐下载目录里的 .kwm（按修改时间倒序） */
export async function listBodianKwmFiles(): Promise<BodianKwmFile[]> {
  if (!isShizukuPlatform()) return [];
  const res = await Native.listMusic();
  return Array.isArray(res?.files) ? res.files : [];
}

function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * 把一个波点目录里的 .kwm 读成 File（用于加入现有转换队列）。
 * 读取完成后无论成败都会清理应用缓存副本；源文件不会被动到。
 */
export async function importBodianKwmFile(meta: { name: string; mtime?: number }): Promise<File> {
  const imported = await Native.importToCache({ name: meta.name });
  try {
    const parts: Uint8Array[] = [];
    let offset = 0;
    let rounds = 0;
    while (true) {
      const chunk = await Native.readCacheChunk({
        path: imported.path,
        offset,
        length: READ_CHUNK_BYTES,
      });
      const bytes = base64ToBytes(chunk.data || '');
      if (bytes.length > 0) {
        parts.push(bytes);
        offset += bytes.length;
      }
      if (chunk.eof || bytes.length === 0) break;
      rounds += 1;
      if (rounds > 10_000) throw new Error('文件读取异常：分块次数过多');
    }
    const lastModified = meta.mtime && meta.mtime > 0 ? meta.mtime * 1000 : Date.now();
    return new File(parts as unknown as BlobPart[], meta.name, { type: '', lastModified });
  } finally {
    try {
      await Native.deleteCache({ path: imported.path });
    } catch {
      /* 缓存清理失败不影响转换 */
    }
  }
}

/** 删除波点目录里的源 .kwm（只在转换结果保存成功后调用） */
export async function deleteBodianSourceFile(name: string): Promise<void> {
  await Native.deleteSource({ name });
}
