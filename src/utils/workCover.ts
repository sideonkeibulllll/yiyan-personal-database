/**
 * 作品封面加载（2026-12-04 收敛为「只读一张图」）
 *
 * 封面来源只认两条**不用读正文**的通道：
 *   1. `mod.json` 的 `cover` 字段 —— 平台 / UI / AI 都能写，完全不用动 html
 *   2. 约定文件名 `cover.jpg / cover.png / cover.webp`（根目录或 assets/ 下）
 *
 * 两者都由 `listWorks()` 扫盘时顺手算好了（`cover` + `coverSize`），
 * 所以列表页在这里**只需要读那一张图**。
 *
 * 为什么砍掉 v3.8.0 的老通道（入口 html 的 `<meta name="cover">`）：
 * 它要为此把整份入口 html 读出来（还得跨原生桥搬一次全量 base64），只为抠一个属性；
 * 而「打开列表 ≠ 打开文件」，列表页不该碰正文。老作品的 meta 由 MCP 的 `set_cover`
 * 一次性固化进 mod.json，代码里不留兼容分支。
 * （AI 工具 `list_works` 的 `with_cover_meta` 仍会自己读 html 探测，那是显式请求，另算。）
 */
import { isImagePath, readWorkBinary, sanitizeRelPath, worksCacheToken, type WorkInfo } from '@/services/workLibrary';
import { workAssetAvailable, workCoverUrl } from '@/services/workAssetUrl';

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};

/**
 * 列表页封面加载上限（2 MB）。
 * 超过就不在列表解码 —— 防的是「有人拿 4000px 长截图当封面」，
 * 那种图一张解码就是几十 MB 位图，比读盘更致命。详情页不受此限制。
 */
export const COVER_LIST_MAX_BYTES = 2 * 1024 * 1024;

/** 封面 data URL 缓存：键 `<作品>/<封面路径>`，令牌变了（有写入）就整批作废 */
interface CoverCacheEntry {
  token: number;
  dataUrl: string;
}
const coverCache = new Map<string, CoverCacheEntry>();

/** 从 html 文本里抠 meta name="cover" 的 content（AI 工具的 with_cover_meta 用；列表页不用） */
export function parseCoverMeta(html: string): string | null {
  const re = /<meta\b[^>]*?(?:name=["']cover["'][^>]*?content=["']([^"']+)["']|content=["']([^"']+)["'][^>]*?name=["']cover["'])[^>]*?>/i;
  const m = html.match(re);
  const value = m?.[1] ?? m?.[2] ?? null;
  return value ? value.trim() : null;
}

async function toDataUrl(workName: string, rel: string): Promise<string | null> {
  if (!isImagePath(rel)) return null;
  const base64 = await readWorkBinary(workName, rel);
  if (!base64) return null;
  const ext = (rel.split('.').pop() || '').toLowerCase();
  const mime = EXT_MIME[ext] ?? 'image/png';
  return `data:${mime};base64,${base64}`;
}

/**
 * 读一个作品的封面 → data URL（无封面 / 图缺失 / 超上限都返回 null）。
 *
 * @param coverBytes `listWorks` 带出来的封面字节数；传了就先做体积判断，省一次读盘
 */
export async function readCoverDataUrl(
  workName: string,
  coverPath: string | null,
  coverBytes?: number | null,
): Promise<string | null> {
  if (!coverPath || !isImagePath(coverPath)) return null;
  if (typeof coverBytes === 'number' && coverBytes > COVER_LIST_MAX_BYTES) return null;

  const rel = sanitizeRelPath(coverPath);
  const key = `${workName}/${rel}`;
  const token = worksCacheToken();
  const cached = coverCache.get(key);
  if (cached && cached.token === token) return cached.dataUrl;

  const dataUrl = await toDataUrl(workName, rel);
  if (!dataUrl) return null;
  // 读图期间若有写入，令牌已变：这份数据不缓存，避免拿旧图当新图
  if (token === worksCacheToken() && dataUrl.length <= COVER_LIST_MAX_BYTES * 1.4) {
    coverCache.set(key, { token, dataUrl });
  }
  return dataUrl;
}

/**
 * 列表页批量取封面：只读封面那一张图，不碰入口 html、不重复扫目录。
 * 拿不到封面的作品不出现在结果里（卡片走 fallback 图标）。
 *
 * v5.9.0：安卓上直接给 URL（`/__work__/<作品>/<封面>?v=<写令牌>`），
 * 解码、缓存、离屏回收全交给 WebView —— 列表页一个字节都不读进 JS。
 * 作品多的时候这一步省掉的是「读盘 + base64 + 常驻 Map」三份成本。
 */
export async function loadWorkCovers(works: WorkInfo[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};

  if (workAssetAvailable()) {
    for (const work of works) {
      if (typeof work.coverSize === 'number' && work.coverSize > COVER_LIST_MAX_BYTES) continue;
      const url = workCoverUrl(work.name, work.cover);
      if (url) out[work.name] = url;
    }
    return out;
  }

  // Web / Electron：没有文件服务，仍走 base64，按 4 个一批压住内存峰值
  for (let i = 0; i < works.length; i += 4) {
    await Promise.all(works.slice(i, i + 4).map(async work => {
      const url = await readCoverDataUrl(work.name, work.cover, work.coverSize);
      if (url) out[work.name] = url;
    }));
  }
  return out;
}
