/**
 * 转换结果落盘 / 分享（v7.2.0）
 *
 * - 安卓端：分块经原生 FileShare 插件写入公共 Documents/YiyanKwm/（文件管理器能直接看到），
 *   或写 Cache 后唤起系统分享面板。
 * - 网页端：用 <a download> 触发浏览器下载；分享走 Web Share API（支持文件时）。
 *
 * 为什么安卓侧不用 @capacitor/filesystem：它的 WriteFileOptions 没有 append，
 * 60MB 音频整份转 base64 会撑爆 WebView 桥；原生 FileOutputStream(append) 才能分块写。
 * 大文件按 3 MiB 分块，避免一次性拉出巨大的 base64 字符串。
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Filesystem, Directory } from './filesystemAdapter';

/** 安卓公共目录下的落点文件夹 */
export const KWM_EXPORT_DIR = 'YiyanKwm';

/** 分块大小：3 MiB（3 的倍数，每块 base64 独立解码后拼接等价于整份） */
const WRITE_CHUNK_BYTES = 3 * 1024 * 1024;

interface FileShareNativePlugin {
  shareFile(options: { path: string; mimeType?: string; title?: string }): Promise<void>;
  writeDocumentsFile(options: { path: string; data: string; append?: boolean }): Promise<{ where: string }>;
  writeCacheFile(options: { path: string; data: string; append?: boolean }): Promise<void>;
}

const FileShareNative = registerPlugin<FileShareNativePlugin>('FileShare');

export function isAndroidNative(): boolean {
  return Capacitor.getPlatform() === 'android';
}

/** Blob 某一段 → 纯 base64（不带 data: 前缀） */
function blobChunkToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(blob);
  });
}

/**
 * 分块把 Blob 交给原生写盘。
 * @param target 'documents' → Documents/YiyanKwm/<path>；'cache' → cacheDir/<path>
 */
async function writeBlobNative(
  blob: Blob,
  target: 'documents' | 'cache',
  relPath: string,
): Promise<string> {
  if (blob.size === 0) {
    if (target === 'documents') {
      const res = await FileShareNative.writeDocumentsFile({ path: relPath, data: '', append: false });
      return res.where;
    }
    await FileShareNative.writeCacheFile({ path: relPath, data: '', append: false });
    return '';
  }
  let offset = 0;
  let where = '';
  while (offset < blob.size) {
    const end = Math.min(offset + WRITE_CHUNK_BYTES, blob.size);
    const base64 = await blobChunkToBase64(blob.slice(offset, end));
    const append = offset > 0;
    if (target === 'documents') {
      const res = await FileShareNative.writeDocumentsFile({ path: relPath, data: base64, append });
      if (!where) where = res.where;
    } else {
      await FileShareNative.writeCacheFile({ path: relPath, data: base64, append });
    }
    offset = end;
  }
  return where;
}

/** 重名时给文件名加 (1)(2)…，最多试 50 次（只看 Documents/YiyanKwm 目录） */
async function uniqueNameInExportDir(fileName: string): Promise<string> {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  try {
    const listed = await Filesystem.readdir({ path: KWM_EXPORT_DIR, directory: Directory.Documents });
    const names = new Set((listed.files ?? []).map(f => f.name));
    if (!names.has(fileName)) return fileName;
    for (let i = 1; i <= 50; i += 1) {
      const candidate = `${stem} (${i})${ext}`;
      if (!names.has(candidate)) return candidate;
    }
  } catch {
    /* 目录还不存在：直接用原名 */
  }
  return fileName;
}

export interface SaveResult {
  ok: boolean;
  /** 给用户看的落点说明 */
  where: string;
  mock?: boolean;
}

/** 网页端：触发浏览器下载 */
export function downloadBlobInBrowser(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 给浏览器一点时间开始下载再释放
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * 把结果保存到设备：
 * - 安卓：Documents/YiyanKwm/<文件名>（自动避让重名）
 * - 网页：浏览器下载
 */
export async function saveConvertedAudio(blob: Blob, fileName: string): Promise<SaveResult> {
  if (!isAndroidNative()) {
    downloadBlobInBrowser(blob, fileName);
    return { ok: true, where: '浏览器下载目录', mock: true };
  }
  try {
    const finalName = await uniqueNameInExportDir(fileName);
    const where = await writeBlobNative(blob, 'documents', finalName);
    return { ok: true, where };
  } catch (err) {
    return {
      ok: false,
      where: err instanceof Error ? err.message : '保存失败',
    };
  }
}

/** 当前环境能否分享文件 */
export function canShareFile(): boolean {
  if (isAndroidNative()) return true;
  const nav = navigator as Navigator & { canShare?: (data?: ShareData) => boolean };
  return typeof nav.share === 'function' && typeof nav.canShare === 'function';
}

/**
 * 唤起分享：
 * - 安卓：写 cache/share/ 后调原生 FileShare（系统分享面板）
 * - 网页：navigator.share（带 File）；不支持时返回 false 交调用方降级为下载
 */
export async function shareConvertedAudio(blob: Blob, fileName: string): Promise<{ ok: boolean; message?: string }> {
  const mimeType = blob.type || 'audio/mpeg';
  if (isAndroidNative()) {
    try {
      const relPath = `share/${fileName}`;
      await writeBlobNative(blob, 'cache', relPath);
      await FileShareNative.shareFile({ path: relPath, mimeType, title: fileName });
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : '分享失败' };
    }
  }
  try {
    const nav = navigator as Navigator & {
      canShare?: (data?: ShareData) => boolean;
      share?: (data: ShareData) => Promise<void>;
    };
    const file = new File([blob], fileName, { type: mimeType });
    if (typeof nav.share === 'function' && typeof nav.canShare === 'function' && nav.canShare({ files: [file] })) {
      await nav.share({ files: [file], title: fileName });
      return { ok: true };
    }
    return { ok: false, message: '浏览器不支持直接分享文件' };
  } catch (err) {
    // 用户取消分享不算错误，但也不需要提示
    return { ok: false, message: err instanceof Error ? err.message : '分享失败' };
  }
}
