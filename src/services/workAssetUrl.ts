/**
 * 作品资源地址（v5.9.0 预览架构重构）
 *
 * 把「作品里的一个文件」映射成真正可导航的 URL：
 *
 *   /__work__/<enc(作品名)>/<enc(相对路径)>
 *
 * Android 侧由 `WorkAssetServer` 拦截这个前缀，直接以**文件流**返回（支持 Range）。
 * 于是 iframe、`<img>`、`<audio>`、`<video>`、CSS `url()`、`fetch` 全部交给 WebView 自己
 * 加载与回收 —— 不再需要把内容读成 base64 再拼进 srcdoc 字符串。
 *
 * 这一层存在的意义是：**内容的字节永远不进 JS 堆**。
 * 之前 40MB 的 wav 要在 JS 里过一遍 base64（体积 ×4/3）、再拼进 srcdoc，
 * 32 位 renderer 直接顶到 OOM；走 URL 之后 WebView 流式读盘，JS 侧一个字节都不碰。
 *
 * 其他平台（Web / Electron）返回 null，调用方回落到原来的内联路径。
 */
import { Capacitor } from '@capacitor/core';
import { sanitizeWorkName, sanitizeRelPath, worksCacheToken } from '@/services/workLibrary';

export const WORK_ASSET_PREFIX = '/__work__/';

/** 注入到每个 html 的宿主脚本（由 public/ 目录提供，native 从 assets 读出来发） */
export const WORK_HOST_SCRIPT = '__work-host.js';

/**
 * 原生文件服务是否存在。
 *
 * 只认 Android：`WorkAssetServer` 装在 MainActivity 的 WebViewClient 里，
 * 其他平台没有这个拦截器，拼出来的 URL 会 404。
 * 调用方拿到地址后仍要准备回落（旧 APK 降级安装时这里会误报 true）。
 */
export function workAssetAvailable(): boolean {
  return Capacitor.getPlatform() === 'android';
}

/** 逐段编码：保留 `/` 作为分隔，中文和空格都要编 */
function encodeSegments(rel: string): string {
  return rel
    .split('/')
    .filter(Boolean)
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

/**
 * 作品内文件的站内路径。
 * @param version 只影响浏览器缓存键（native 忽略 query），用于「写入后刷新同一张图」
 */
export function workAssetPath(work: string, rel?: string, version?: number | string): string {
  const name = encodeURIComponent(sanitizeWorkName(work));
  const clean = rel ? sanitizeRelPath(rel) : '';
  const tail = clean ? `/${encodeSegments(clean)}` : '/';
  const suffix = version === undefined || version === '' ? '' : `?v=${encodeURIComponent(String(version))}`;
  return `${WORK_ASSET_PREFIX}${name}${tail}${suffix}`;
}

/** 可用就返回站内路径，不可用返回 null */
export function workAssetUrl(work: string, rel?: string, version?: number | string): string | null {
  if (!workAssetAvailable()) return null;
  return workAssetPath(work, rel, version);
}

/**
 * 封面地址：带上当前写令牌，作品一改 URL 就变，浏览器不会拿旧图。
 * 作品多、封面大时这一步省掉的是「读盘 + base64 + 常驻 Map」三份成本。
 */
export function workCoverUrl(work: string, coverPath: string | null): string | null {
  if (!coverPath || !workAssetAvailable()) return null;
  return workAssetUrl(work, coverPath, worksCacheToken());
}

/**
 * 从站内路径反解作品与相对路径。
 * 宿主脚本上报「当前在哪一页」、返回栈判断、资源自检都用它。
 */
export function parseWorkAssetPath(pathname: string): { work: string; rel: string } | null {
  if (!pathname || !pathname.startsWith(WORK_ASSET_PREFIX)) return null;
  const rest = pathname.slice(WORK_ASSET_PREFIX.length);
  const slash = rest.indexOf('/');
  const rawWork = slash < 0 ? rest : rest.slice(0, slash);
  const rawRel = slash < 0 ? '' : rest.slice(slash + 1);
  if (!rawWork) return null;
  try {
    return { work: decodeURIComponent(rawWork), rel: decodeURIComponent(rawRel) };
  } catch {
    return null;
  }
}
