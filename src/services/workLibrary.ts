/**
 * 作品库（v3.8.0）：一个作品 = 一个文件夹
 *
 * 目录模型（私有目录 Data/works/ 下）：
 *   works/<作品名>/            作品文件夹，名字沿用原文件名（如 记账本.html / note.md）
 *   works/<作品名>/index.<ext> 入口固定 index.<ext>（html → index.html，md → index.md…）
 *   works/<作品名>/**          其余任意文件（css/js/图片…），支持一层子目录
 *
 * 设计边界：
 * - 作品名 / 相对路径都不接受 `..` 与路径越界（防跳出 works/）。
 * - 文本走 UTF-8 编解码；图片走 base64 原样（Filesystem 本身就是 base64 管道）。
 * - 覆盖写前自动留版本快照（fileAssets，键 `<作品名>/<相对路径>`）。
 * - 平铺 files/ 时代的旧文件启动时一键迁移（migrateLegacyFlatFiles）。
 */
import { Filesystem, Directory } from './filesystemAdapter';
import { Encoding } from '@capacitor/filesystem';
import { migrateVersionKeys, purgeFileAssets, migrateFileAssets, snapshotVersion } from './fileAssets';
import { emitWorkFileWritten } from './workEvents';
import { clearWorkInContexts, renameWorkInContexts } from './workContext';
import { forgetWorkIdByWork } from './workIds';
import { forgetWorkRecent } from './workRecent';
import { WORK_GUIDE_MD, WORK_MEMORY_STUB, workReadmeStub } from '@/utils/workAiBridge';
import {
  WORK_GUIDE_FILE,
  WORK_README_FILE,
  WORK_MEMORY_FILE,
  WORK_NOTE_FILES,
  isNoteFile,
} from '@/utils/workNotes';

const WORKS_DIR = 'works';
const LEGACY_DIR = 'files';
const MIGRATED_FLAG = 'yiyan_works_migrated_v1';

/** 单文件读取上限（超出截断，防止把整本小说灌进上下文） */
export const FILE_READ_MAX_CHARS = 200_000;

export interface WorkFile {
  /** 相对作品文件夹的路径（`index.html`、`assets/a.png`） */
  path: string;
  size: number;
  mtime: number;
}

export interface WorkInfo {
  /** 作品名 = 文件夹名 */
  name: string;
  /** 入口相对路径（index.*；找不到时回落第一个文件） */
  entry: string | null;
  isHtml: boolean;
  /** 全部文件总字节 */
  size: number;
  mtime: number;
  fileCount: number;
  /**
   * 封面图相对路径（v4.2.1）：`mod.json.cover` 或约定的 `cover.jpg/png`。
   * 只覆盖「文件能直接看出来」的两种来源；html `<meta name="cover">` 要另外解析，
   * 这里不做（list 每次进页面都跑，不能为封面把每个作品 html 都读一遍）。
   */
  cover: string | null;
  /** 封面来源：manifest=mod.json 声明，file=约定文件名，null=没声明 */
  coverSource: 'manifest' | 'file' | null;
  /** 封面图字节数（list 顺手带的，别为它多读一次）；无封面时为 null */
  coverSize: number | null;
}

/** 约定封面文件名（根目录或 assets/ 下） */
const CONVENTIONAL_COVER_RE = /^(?:assets\/)?cover\.(?:jpe?g|png|webp)$/i;

/** 从文件清单里挑约定封面（v4.2.1：listWorks 用它填 cover / coverSize） */
export function findConventionalCover(paths: string[]): string | null {
  return paths.find(path => CONVENTIONAL_COVER_RE.test(path)) ?? null;
}

export interface WorkTextContent {
  path: string;
  text: string;
  truncated: boolean;
  size: number;
}

// ===== 名称 / 路径清洗 =====

export function sanitizeWorkName(raw: string): string {
  const base = (raw || '').replace(/[\\/]/g, '-').replace(/[\u0000-\u001f]/g, '').trim();
  if (!base) return 'untitled';
  // v6.1.0：纯点号（`.` / `..` / `...`）是路径段，不是作品名。
  // 以前只挡了斜杠，`workPath('..')` 会落到 works/..（整个 files 目录），
  // 一个 name 为 ".." 的作品包在「同 id 升级」时甚至会把里面所有作品删光。
  if (/^\.+$/.test(base)) return 'untitled';
  return base.slice(0, 120);
}

/** 相对路径清洗：`\`→`/`、去首尾`/`、丢 `.`/`..` 段（越界直接折断） */
export function sanitizeRelPath(raw: string): string {
  const parts = (raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .map(seg => seg.trim())
    .filter(seg => seg.length > 0 && seg !== '.' && seg !== '..');
  return parts.join('/').slice(0, 240);
}

export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

export function isImagePath(path: string): boolean {
  return /\.(png|apng|jpe?g|jfif|gif|webp|svg|bmp|avif|ico)$/i.test(path);
}

/** 清单文件（作品包的身份证） */
export const MANIFEST_FILE = 'mod.json';

/**
 * 入口挑选：清单声明的优先 → index.html → 任意 index.* → 按名排序第一个。
 * `declared` 来自作品内的 mod.json（作品包导入时写进去的），指向生成的目录页。
 *
 * v5.6.1：笔记文件（guide/README/memory）与 mod.json **永不**当入口。
 * 否则「只放了图片的作品」会被挑中 guide.md，卡片点开是一份说明书。
 */
const NON_ENTRY_FILES = new Set<string>([MANIFEST_FILE, ...WORK_NOTE_FILES.map(name => name.toLowerCase())]);

/**
 * 作品形态（v5.6.1 正面判据）
 *
 * 判断「要不要种笔记」的正确问法不是「文件数是不是大于 1」，
 * 而是「这个作品是不是已经长成了有结构的作品（作品包 / 目录型）」。
 *
 * - `empty`     ：作品不存在，或只有笔记文件
 * - `single`    ：单文件作品（一个内容文件，无子目录）—— `index.html` 或 `index.html + cover.jpg`
 * - `directory` ：有子目录（`assets/…`）或多个 html 页面 —— 真正的多文件站点
 * - `bundle`    ：目录型 + `mod.json` 清单 = 作品包（yiyan-mod v1，.mod.zip 那种）
 */
export type WorkShape = 'empty' | 'single' | 'directory' | 'bundle';

export function detectWorkShape(paths: string[]): WorkShape {
  const files = (paths ?? []).map(p => (p || '').replace(/\\/g, '/').trim()).filter(Boolean);
  if (files.some(p => p.toLowerCase() === MANIFEST_FILE)) return 'bundle';
  const content = files.filter(p => !isNoteFile(p));
  if (content.length === 0) return 'empty';
  const hasNested = content.some(p => p.includes('/'));
  const htmlPages = content.filter(p => isHtmlPath(p)).length;
  if (hasNested || htmlPages >= 2) return 'directory';
  return 'single';
}

/**
 * 这一刻该不该补笔记：只在「作品从无结构长成有结构」的那一步为真。
 *
 * - 写前已经是 directory / bundle → 不补（老作品不碰，哪怕它还没有 guide.md）
 * - 写后依然是 single → 不补（单页 + 根目录 css/封面 不是作品包）
 * - 写前已有任意笔记 → 不补（用户/AI 自己维护的，别覆盖）
 *
 * 好处是「分两次写」也能补上：先 create_work 落 index.html（single，不补），
 * 之后 write_files 加出 pages/ 或第二个页面（single → directory），这时才补。
 */
export function shouldSeedNotes(beforePaths: string[], afterPaths: string[]): boolean {
  const before = (beforePaths ?? []).map(p => p.replace(/\\/g, '/'));
  if (before.some(isNoteFile)) return false;
  const beforeShape = detectWorkShape(before);
  if (beforeShape !== 'empty' && beforeShape !== 'single') return false;
  const afterShape = detectWorkShape(afterPaths);
  return afterShape === 'directory' || afterShape === 'bundle';
}

export function pickEntry(files: string[], declared?: string | null): string | null {
  if (files.length === 0) return null;
  if (declared) {
    const hit = files.find(f => f === declared);
    if (hit) return hit;
  }
  const sorted = [...files].sort((a, b) => a.localeCompare(b));
  const indexHtml = sorted.find(f => /^index\.html?$/i.test(f));
  if (indexHtml) return indexHtml;
  const anyIndex = sorted.find(f => /^index\.[a-z0-9]+$/i.test(f));
  if (anyIndex) return anyIndex;
  const fallback = sorted.find(f => !NON_ENTRY_FILES.has(f.toLowerCase()) && !f.includes('/'));
  return fallback ?? sorted[0];
}

export interface WorkManifest {
  id?: string;
  name?: string;
  version?: string;
  /** 清单声明的入口（作品包导入的目录页） */
  entry?: string;
  cover?: string;
  description?: string;
  /** 入口是打包器生成的目录页 */
  generatedEntry?: boolean;
}

/**
 * 读 mod.json 的**原始对象**（v4.2.5）
 *
 * readWorkManifest 是白名单视图，只给读的人用；写回时必须拿原对象，
 * 否则「不认识就丢掉」——`build_catalog` 之前就是这样把 cover 洗没的。
 * 打包器/插件写进来的自定义字段（配色、作者、tags…）同理要保住。
 */
export async function readWorkManifestObject(rawName: string): Promise<Record<string, unknown> | null> {
  const raw = await readRaw(sanitizeWorkName(rawName), 'mod.json');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(base64ToText(raw)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 读作品内的 mod.json（没有或不合法就返回 null，不影响老作品） */
export async function readWorkManifest(rawName: string): Promise<WorkManifest | null> {
  const raw = await readRaw(sanitizeWorkName(rawName), 'mod.json');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(base64ToText(raw)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const entry = typeof parsed.entry === 'string' ? sanitizeRelPath(parsed.entry) : '';
    return {
      id: typeof parsed.id === 'string' ? parsed.id : undefined,
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
      entry: entry || undefined,
      cover: typeof parsed.cover === 'string' ? sanitizeRelPath(parsed.cover) : undefined,
      description: typeof parsed.description === 'string' ? parsed.description : undefined,
      generatedEntry: parsed.generated_entry === true,
    };
  } catch {
    return null;
  }
}

/**
 * 设置（或取消）作品封面 —— **写 mod.json，不动任何 html**（v4.2.0）
 *
 * 为什么要有这条路：v3.8.0 只认入口 html 的 `<meta name="cover">`，
 * 于是「给作品加个封面」= 整份 html 重写。封面本来就是作品的元信息，
 * 不该绑在内容文件里；mod.json 的 cover 字段才是它的家。
 *
 * @param coverPath 作品内图片相对路径；传 null 表示取消封面
 */
export async function setWorkCover(rawName: string, coverPath: string | null): Promise<void> {
  const name = sanitizeWorkName(rawName);
  const raw = await readRaw(name, 'mod.json');
  let manifest: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(base64ToText(raw)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        manifest = parsed as Record<string, unknown>;
      }
    } catch {
      // mod.json 坏了就当空的，下面重建一份最小清单
    }
  }
  if (coverPath) {
    manifest.cover = sanitizeRelPath(coverPath);
  } else {
    delete manifest.cover;
  }
  if (typeof manifest.spec !== 'number') manifest.spec = 1;
  if (typeof manifest.name !== 'string' || !manifest.name) manifest.name = name;
  await writeWorkText(name, 'mod.json', `${JSON.stringify(manifest, null, 2)}\n`, { reason: 'system' });
}

/** 由原文件名推入口名：demo.html → index.html */
export function entryNameFor(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : 'txt';
  return `index.${ext || 'txt'}`;
}

// ===== base64 管道 =====

function textToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToText(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

// ===== 底层路径 =====

function workPath(name: string, rel?: string): string {
  const w = sanitizeWorkName(name);
  const r = rel ? sanitizeRelPath(rel) : '';
  return r ? `${WORKS_DIR}/${w}/${r}` : `${WORKS_DIR}/${w}`;
}

async function ensureWorkDir(name: string): Promise<void> {
  try {
    await Filesystem.mkdir({ path: workPath(name), directory: Directory.Data, recursive: true });
  } catch {
    // 已存在会抛错，忽略
  }
}

async function readRaw(name: string, rel: string): Promise<string | null> {
  try {
    const { data } = await Filesystem.readFile({ path: workPath(name, rel), directory: Directory.Data });
    return typeof data === 'string' ? data : null;
  } catch {
    return null;
  }
}

async function writeRaw(name: string, rel: string, base64: string): Promise<void> {
  await ensureWorkDir(name);
  const relPath = sanitizeRelPath(rel);
  await Filesystem.writeFile({
    path: workPath(name, relPath),
    data: base64,
    directory: Directory.Data,
    recursive: true,
  });
  // 任何写入（含 AI 工具的 write_file / 导入包）都要让列表缓存作废
  // v5.6.0：只剔掉这一个作品 —— 其他作品的快照仍然有效，列表不会整体重扫
  invalidateWorksCache(name);
}

// ===== 列表 =====

/** 递归列出一个作品内的全部文件 */
export async function listWorkFiles(rawName: string): Promise<WorkFile[]> {
  const name = sanitizeWorkName(rawName);
  const out: WorkFile[] = [];

  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries: Array<{ name: string; type?: string; size?: number; mtime?: number }> = [];
    try {
      const result = await Filesystem.readdir({ path: dir, directory: Directory.Data });
      entries = (result.files ?? []) as Array<{ name: string; type?: string; size?: number; mtime?: number }>;
    } catch {
      return;
    }
    for (const entry of entries) {
      const base = entry.name.includes('/') ? entry.name.split('/').pop()! : entry.name;
      // 以 . 开头的是平台自己的附属文件（appData 快照等），不算作品内容
      if (base.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${base}` : base;
      if (entry.type === 'directory') {
        await walk(`${dir}/${base}`, rel);
      } else {
        out.push({
          path: rel,
          size: typeof entry.size === 'number' ? entry.size : 0,
          mtime: typeof (entry as { mtime?: number }).mtime === 'number' ? (entry as { mtime?: number }).mtime! : 0,
        });
      }
    }
  };

  await walk(workPath(name), '');
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * listWorks 结果缓存
 *
 * 「打开列表 ≠ 打开文件」：反复进出「文件与作品」不该重复深走目录。
 * 写盘 / 删除 / 改名 / 迁移都会 invalidateWorksCache(name)，
 * 同端内不会读到旧结构；TTL 只是给「别的进程动了文件」兜底。
 *
 * v5.6.0：内存缓存 + **持久化快照**双层。
 * 有些作品带上千个子页面，递归 readdir 在安卓上每次都是原生桥往返，
 * 冷启动全量扫要好几秒。现在：
 * - 首屏同步拿上次快照（peekWorksSnapshot，0 次 IO），列表立刻出来；
 * - 之后只对每个作品的**顶层目录**做一次 stat，mtime 没变的直接复用上次统计，
 *   只有变了的作品才深扫 —— 不做无条件后台全量重扫，不浪费你手机的电。
 */
const WORKS_CACHE_TTL = 5 * 60_000;
let worksCacheVersion = 0;
let worksCache: { version: number; at: number; data: WorkInfo[] } | null = null;

const SNAPSHOT_KEY = 'yiyan_works_snapshot_v1';
/** 快照最长信任期：超过就不拿它首屏（防止长期不动 / 换设备后的一堆幽灵作品） */
const SNAPSHOT_MAX_AGE = 7 * 24 * 60 * 60_000;
/** 根目录快路径的信任期：超过就完整重扫一次（兜底外部改文件的场景） */
const ROOT_TRUST_MAX_AGE = 24 * 60 * 60_000;

interface WorksSnapshot {
  at: number;
  /** 每个作品目录的 mtime：一致 = 顶层没增删，上次的统计仍然成立 */
  dirMtime: Record<string, number>;
  works: WorkInfo[];
  /** works/ 根目录 mtime（v6.1.0）：一致 = 作品集合没增删 */
  rootMtime?: number;
  /** 这份快照之后本 App 没写过任何作品（v6.1.0）；写入/删除会置 false */
  trusted?: boolean;
  /** 写盘时配额不够、只存了一部分（v6.1.0）：此时不能走根目录快路径 */
  truncated?: boolean;
}

/**
 * v2 紧凑编码：一个作品压成一条元组（20k 作品 3.31MB → 约 1.86MB）
 *
 * 字段顺序即协议，别插队：
 * [name, entry, isHtml(0/1), size, mtime, fileCount, cover, coverSource(0/1/2), coverSize]
 */
type WorkTuple = [
  string,
  string | null,
  0 | 1,
  number,
  number,
  number,
  string | null,
  0 | 1 | 2,
  number | null,
];

function encodeWork(work: WorkInfo): WorkTuple {
  return [
    work.name,
    work.entry,
    work.isHtml ? 1 : 0,
    work.size,
    work.mtime,
    work.fileCount,
    work.cover,
    work.coverSource === 'manifest' ? 1 : work.coverSource === 'file' ? 2 : 0,
    work.coverSize,
  ];
}

function decodeWork(row: unknown): WorkInfo | null {
  if (!Array.isArray(row) || typeof row[0] !== 'string') return null;
  const source = row[7];
  return {
    name: row[0],
    entry: typeof row[1] === 'string' ? row[1] : null,
    isHtml: row[2] === 1,
    size: Number(row[3]) || 0,
    mtime: Number(row[4]) || 0,
    fileCount: Number(row[5]) || 0,
    cover: typeof row[6] === 'string' ? row[6] : null,
    coverSource: source === 1 ? 'manifest' : source === 2 ? 'file' : null,
    coverSize: typeof row[8] === 'number' ? row[8] : null,
  };
}

function readSnapshot(): WorksSnapshot | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorksSnapshot> & { v?: number; works?: unknown[] };
    if (!parsed || !Array.isArray(parsed.works) || !parsed.dirMtime || typeof parsed.dirMtime !== 'object') {
      return null;
    }
    const works = parsed.v === 2
      ? parsed.works.map(decodeWork).filter((work): work is WorkInfo => work !== null)
      : (parsed.works as WorkInfo[]);
    return {
      at: Number(parsed.at) || 0,
      dirMtime: parsed.dirMtime as Record<string, number>,
      works,
      rootMtime: typeof parsed.rootMtime === 'number' ? parsed.rootMtime : undefined,
      trusted: parsed.trusted === true,
      truncated: parsed.truncated === true,
    };
  } catch {
    return null;
  }
}

function serializeSnapshot(
  snap: WorksSnapshot,
  works: WorkInfo[],
  dirMtime: Record<string, number>,
  truncated: boolean,
): string {
  return JSON.stringify({
    v: 2,
    at: snap.at,
    dirMtime,
    works: works.map(encodeWork),
    rootMtime: snap.rootMtime,
    trusted: truncated ? false : snap.trusted,
    truncated,
  });
}

/** 配额降级时最多保留的作品数（快照按 mtime 倒序，丢的是最老的） */
const SNAPSHOT_QUOTA_KEEP = 5000;

function writeSnapshot(snap: WorksSnapshot): void {
  try {
    localStorage.setItem(SNAPSHOT_KEY, serializeSnapshot(snap, snap.works, snap.dirMtime, false));
    return;
  } catch {
    /* 配额满了：降级到只存最近的一部分 */
  }
  if (snap.works.length <= SNAPSHOT_QUOTA_KEEP) return;
  try {
    const kept = snap.works.slice(0, SNAPSHOT_QUOTA_KEEP);
    const dirMtime: Record<string, number> = {};
    for (const work of kept) {
      if (work.name in snap.dirMtime) dirMtime[work.name] = snap.dirMtime[work.name];
    }
    localStorage.setItem(SNAPSHOT_KEY, serializeSnapshot(snap, kept, dirMtime, true));
  } catch {
    /* 还是写不进去就只留内存缓存，不影响功能 */
  }
}

function clearSnapshot(): void {
  try { localStorage.removeItem(SNAPSHOT_KEY); } catch { /* 忽略 */ }
}

/** 同步取上次的列表快照（首屏秒开用；只读 localStorage，不做任何文件 IO） */
export function peekWorksSnapshot(): WorkInfo[] | null {
  const snap = readSnapshot();
  if (!snap || Date.now() - snap.at > SNAPSHOT_MAX_AGE) return null;
  return snap.works;
}

/** 目录 stat 取 mtime（拿不到就返回 null，调用方退化成深扫）
 *  注：filesystemAdapter 只封了必要方法，stat 在 Capacitor 有、适配层里没有——
 *  这里按「能力探测」调用，缺失就退化成全扫，不影响正确性。 */
async function statDirMtime(path: string): Promise<number | null> {
  const fs = Filesystem as unknown as {
    stat?: (options: { path: string; directory: unknown }) => Promise<{ mtime?: number }>;
  };
  if (typeof fs.stat !== 'function') return null;
  try {
    const info = await fs.stat({ path, directory: Directory.Data });
    return typeof info.mtime === 'number' ? info.mtime : null;
  } catch {
    return null;
  }
}

/** 缓存令牌：封面 data URL 缓存靠它判断自己是否过期 */
export function worksCacheToken(): number {
  return worksCacheVersion;
}

/**
 * 整体作废作品缓存（v2.1 备份恢复专用）：
 * 恢复会整片替换 Data/works，缓存与快照都必须清掉，
 * 否则作品墙会继续显示恢复前的幽灵数据。
 */
export function invalidateAllWorksCache(): void {
  invalidateWorksCache();
}

/**
 * 作废列表缓存。
 *
 * 传了作品名 → 只把那个作品从快照里剔掉（下次只为它深扫，其他作品零成本）；
 * 不传 → 整个快照清掉（改名/迁移这种大动作）。
 */
function invalidateWorksCache(...workNames: string[]): void {
  worksCacheVersion += 1;
  worksCache = null;
  const snap = readSnapshot();
  if (!snap) return;
  if (workNames.length === 0) {
    clearSnapshot();
    return;
  }
  // 本进程刚写过作品：根目录快路径不再可信，下次必须走目录增量扫描
  snap.trusted = false;
  let changed = true;
  for (const name of workNames) {
    if (name in snap.dirMtime) { delete snap.dirMtime[name]; changed = true; }
    const before = snap.works.length;
    snap.works = snap.works.filter(w => w.name !== name);
    if (snap.works.length !== before) changed = true;
  }
  if (changed) writeSnapshot(snap);
}

/**
 * 真正扫盘：顶层 readdir 一遍，然后逐个作品「stat 目录 mtime → 没变就复用快照」，
 * 只有变化的作品才递归读文件清单 + mod.json。作品级限并发 4。
 *
 * v6.1.0 根目录快路径：works/ 根 mtime 没变 + 上次快照可信（本进程之后没写过任何作品），
 * 说明作品集合和内容都没被动过 —— 直接复用上次结果，连 readdir 都省掉
 * （20k 作品：20,002 次原生调用 → 约 3 次）。
 */
async function computeWorks(
  prev: WorksSnapshot | null,
  options?: { force?: boolean },
): Promise<{
  works: WorkInfo[];
  dirMtime: Record<string, number>;
  rootMtime: number | null;
  trusted: boolean;
  /** 这份结果真正的「扫盘时刻」；快路径复用旧结果时保留旧时刻，别把 24h 信任期刷成无限 */
  scannedAt: number;
}> {
  let entries: Array<{ name: string; type?: string }> = [];
  // mkdir 必须单独吞错：web 端对已存在目录会抛，混进同一个 try 会让 readdir 永远走不到
  try {
    await Filesystem.mkdir({ path: WORKS_DIR, directory: Directory.Data, recursive: true });
  } catch {
    /* 已存在 */
  }
  const rootMtime = await statDirMtime(WORKS_DIR);
  if (
    !options?.force &&
    rootMtime !== null &&
    prev?.trusted === true &&
    prev.truncated !== true &&
    prev.rootMtime === rootMtime &&
    Date.now() - prev.at < ROOT_TRUST_MAX_AGE
  ) {
    return { works: prev.works, dirMtime: prev.dirMtime, rootMtime, trusted: true, scannedAt: prev.at };
  }
  try {
    const result = await Filesystem.readdir({ path: WORKS_DIR, directory: Directory.Data });
    entries = (result.files ?? []) as Array<{ name: string; type?: string }>;
  } catch {
    return { works: [], dirMtime: {}, rootMtime: null, trusted: false, scannedAt: Date.now() };
  }

  const out: WorkInfo[] = [];
  const dirMtime: Record<string, number> = {};
  const prevByName = new Map((prev?.works ?? []).map(w => [w.name, w]));
  const prevMtime = prev?.dirMtime ?? {};

  const scanOne = async (entry: { name: string; type?: string }): Promise<void> => {
    const base = entry.name.includes('/') ? entry.name.split('/').pop()! : entry.name;
    if (entry.type === 'directory') {
      const mtime = await statDirMtime(`${WORKS_DIR}/${base}`);
      if (mtime !== null) dirMtime[base] = mtime;
      // 顶层目录 mtime 一致 = 没有增删文件 → 上次的 size/fileCount 仍然成立
      const cached = prevByName.get(base);
      if (cached && mtime !== null && prevMtime[base] === mtime) {
        out.push(cached);
        return;
      }

      const files = await listWorkFiles(base);
      // 空目录不算作品：删除时目录可能没删干净（Android 上 deleteFile 删不掉目录），
      // 残留的空壳会显示成 0 B 卡片，还会占住名字把同名作品挤成 -2。
      if (files.length === 0) {
        delete dirMtime[base];
        return;
      }
      const paths = files.map(f => f.path);
      const manifest = await readWorkManifest(base);
      // v4.2.1：清单声明的封面色必须真的在文件里（用户可能删了图），否则退到约定名
      const declared = manifest?.cover && paths.includes(manifest.cover) ? manifest.cover : null;
      const conventional = declared ? null : findConventionalCover(paths);
      const cover = declared ?? conventional;
      // 顺手把封面体积带出来：列表页据此挡掉超大图，避免为判断大小再读一次目录
      const coverSize = cover ? (files.find(f => f.path === cover)?.size ?? null) : null;
      out.push({
        name: base,
        entry: pickEntry(paths, manifest?.entry),
        isHtml: isHtmlPath(base) || paths.some(p => isHtmlPath(p)),
        size: files.reduce((sum, f) => sum + f.size, 0),
        mtime: files.reduce((max, f) => Math.max(max, f.mtime), 0),
        fileCount: files.length,
        cover,
        coverSource: declared ? 'manifest' : (conventional ? 'file' : null),
        coverSize,
      });
    } else {
      // 容错：works/ 下散落的旧式单文件，也包装成单文件作品展示
      out.push({
        name: base,
        entry: base,
        isHtml: isHtmlPath(base),
        size: typeof (entry as { size?: number }).size === 'number' ? (entry as { size?: number }).size! : 0,
        mtime: typeof (entry as { mtime?: number }).mtime === 'number' ? (entry as { mtime?: number }).mtime! : 0,
        fileCount: 1,
        cover: null,
        coverSource: null,
        coverSize: null,
      });
    }
  };

  for (let i = 0; i < entries.length; i += 4) {
    await Promise.all(entries.slice(i, i + 4).map(scanOne));
  }
  out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name));
  return { works: out, dirMtime, rootMtime, trusted: true, scannedAt: Date.now() };
}

/**
 * 列出全部作品（按修改时间倒序，新改的排前面）。
 * 走「内存缓存 → 持久化快照 + 目录 mtime 增量」两级，详见上面的注释。
 *
 * @param options.force 用户手动「刷新列表」：跳过内存缓存和根目录快路径，
 *                      重新 readdir + 逐作品 stat（外部改了文件时用）
 */
export async function listWorks(options?: { force?: boolean }): Promise<WorkInfo[]> {
  if (
    !options?.force &&
    worksCache &&
    worksCache.version === worksCacheVersion &&
    Date.now() - worksCache.at < WORKS_CACHE_TTL
  ) {
    return worksCache.data.slice();
  }
  const startVersion = worksCacheVersion;
  const prev = readSnapshot();
  const { works, dirMtime, rootMtime, trusted, scannedAt } = await computeWorks(prev, options);
  // 扫盘期间若有写入，这份结果已经旧了：存进去会被当成新缓存，宁可丢掉
  if (startVersion === worksCacheVersion) {
    worksCache = { version: startVersion, at: Date.now(), data: works };
    writeSnapshot({ at: scannedAt, dirMtime, works, rootMtime: rootMtime ?? undefined, trusted });
  }
  return works.slice();
}

export async function workExists(rawName: string): Promise<boolean> {
  const list = await listWorks();
  const name = sanitizeWorkName(rawName);
  return list.some(item => item.name === name);
}

// ===== 读写 =====

/** 读文本（UTF-8；超长截断） */
export async function readWorkText(rawName: string, rel: string): Promise<WorkTextContent | null> {
  const name = sanitizeWorkName(rawName);
  const relPath = sanitizeRelPath(rel);
  const base64 = await readRaw(name, relPath);
  if (base64 === null) return null;
  const text = base64ToText(base64);
  const truncated = text.length > FILE_READ_MAX_CHARS;
  return {
    path: relPath,
    text: truncated ? text.slice(0, FILE_READ_MAX_CHARS) : text,
    truncated,
    size: text.length,
  };
}

/**
 * 读完整文本（不截断）。
 *
 * 给乐谱/JSON 这类「整份必须合法」的文件用：readWorkText 的 20 万字符截断
 * 会把 6000 音符的合法乐谱截成半个 JSON，JSON.parse 直接报格式错。
 * 上限 4MB，和渲染站请求体上限对齐。
 */
export async function readWorkTextFull(rawName: string, rel: string): Promise<string | null> {
  const name = sanitizeWorkName(rawName);
  const relPath = sanitizeRelPath(rel);
  const base64 = await readRaw(name, relPath);
  if (base64 === null) return null;
  if (base64.length * 0.75 > 4 * 1024 * 1024) {
    throw new Error(`${relPath} 超过 4MB，不能作为乐谱读取`);
  }
  return base64ToText(base64);
}

/** 写文本（新建或覆盖）。覆盖前自动存版本快照 */
export async function writeWorkText(
  rawName: string,
  rel: string,
  content: string,
  opts: { reason?: 'save' | 'ai' | 'system' } = {},
): Promise<string> {
  const name = sanitizeWorkName(rawName);
  const relPath = sanitizeRelPath(rel);
  if (!relPath) throw new Error('路径不能为空');
  const existing = await readRaw(name, relPath);
  const nextB64 = textToBase64(content);
  if (existing !== null && existing !== nextB64) {
    try {
      await snapshotVersion(`${name}/${relPath}`, base64ToText(existing), opts.reason ?? 'save');
    } catch {
      // 快照失败不拦写入
    }
  }
  await writeRaw(name, relPath, nextB64);
  emitWorkFileWritten(name, relPath);
  return `${name}/${relPath}`;
}

/** 读二进制（返回 base64 原样，图片用） */
export function readWorkBinary(rawName: string, rel: string): Promise<string | null> {
  return readRaw(sanitizeWorkName(rawName), sanitizeRelPath(rel));
}

/**
 * 按行读文本（v4.2.0）——大文件读全文会直接把上下文撑爆，
 * AI 又有 search_in_work 指到行号，按段读才是正常姿势。
 *
 * @param offset 起始行号（1-based）
 * @param limit  最多返回多少行（1~2000，默认 400）
 */
export async function readWorkTextRange(
  rawName: string,
  rel: string,
  offset = 1,
  limit = 400,
): Promise<{ path: string; text: string; offset: number; lines: number; totalLines: number; chars: number } | null> {
  const name = sanitizeWorkName(rawName);
  const relPath = sanitizeRelPath(rel);
  const base64 = await readRaw(name, relPath);
  if (base64 === null) return null;
  const all = base64ToText(base64);
  const rows = all.split('\n');
  const start = Math.max(1, Math.floor(offset));
  const count = Math.max(1, Math.min(2000, Math.floor(limit)));
  const sliced = rows.slice(start - 1, start - 1 + count);
  return {
    path: relPath,
    text: sliced.join('\n'),
    offset: start,
    lines: sliced.length,
    totalLines: rows.length,
    chars: all.length,
  };
}

/** 把一个作品里的文件原样复制到另一个作品（v4.2.0，copy_file 用，不经模型） */
export async function copyWorkFile(
  fromWork: string,
  fromPath: string,
  toWork: string,
  toPath: string,
): Promise<{ from: string; to: string; bytes: number } | null> {
  const src = await readRaw(sanitizeWorkName(fromWork), sanitizeRelPath(fromPath));
  if (src === null) return null;
  const saved = await writeWorkBinary(toWork, toPath, src);
  return { from: `${sanitizeWorkName(fromWork)}/${sanitizeRelPath(fromPath)}`, to: saved, bytes: Math.floor((src.length * 3) / 4) };
}

/** 写二进制（入参就是 base64，如图片字节） */
export function writeWorkBinary(rawName: string, rel: string, base64: string): Promise<string> {
  const name = sanitizeWorkName(rawName);
  const relPath = sanitizeRelPath(rel);
  if (!relPath) throw new Error('路径不能为空');
  return writeRaw(name, relPath, base64).then(() => {
    emitWorkFileWritten(name, relPath);
    return `${name}/${relPath}`;
  });
}

/**
 * 原生平台取作品文件的 file:// URI。
 *
 * 给音频/视频播放器用：不把 40MB 文件读成 base64 再塞进 WebView，
 * 交给原生 MediaPlayer 从文件流式播放，内存和主线程都轻得多。
 * Web 适配层没有 getUri，返回 null，由调用方退回 Blob。
 */
export async function getWorkFileUri(rawName: string, rel: string): Promise<string | null> {
  const name = sanitizeWorkName(rawName);
  const relPath = sanitizeRelPath(rel);
  const fsAny = Filesystem as unknown as {
    getUri?: (opts: { path: string; directory: Directory }) => Promise<{ uri: string }>;
  };
  if (typeof fsAny.getUri !== 'function') return null;
  try {
    const result = await fsAny.getUri({ path: workPath(name, relPath), directory: Directory.Data });
    return result.uri || null;
  } catch {
    return null;
  }
}

/** 平台附属文件：appData 快照，不作为作品内容展示 */
export const WORK_APPDATA_FILE = '.yiyan-appdata.json';

/**
 * 把 appData 落一份到作品目录（v5.9.0）。
 *
 * 原生文件服务返回宿主脚本时会把这份 JSON 内联到脚本开头，作品首帧就能读到正确的
 * localStorage —— 否则垫片只能先给空对象，用「进页面先读存档」写法的作品会显示成空状态。
 *
 * 这份副本不会出现在作品文件列表里（`listWorkFiles` 会跳过 . 开头的文件）。
 */
export async function writeWorkAppDataSnapshot(
  rawName: string,
  data: Record<string, string>,
): Promise<void> {
  const name = sanitizeWorkName(rawName);
  try {
    await Filesystem.writeFile({
      path: workPath(name, WORK_APPDATA_FILE),
      data: JSON.stringify(data ?? {}),
      directory: Directory.Data,
      encoding: Encoding.UTF8,
      recursive: true,
    });
  } catch {
    /* 落不了不致命：退化成「宿主推送」的异步同步 */
  }
}

/** 删除作品内一个文件 */
export async function deleteWorkFile(rawName: string, rel: string): Promise<void> {
  const name = sanitizeWorkName(rawName);
  const relPath = sanitizeRelPath(rel);
  try {
    await Filesystem.deleteFile({ path: workPath(name, relPath), directory: Directory.Data });
  } catch {
    /* 已不存在就算了 */
  }
  invalidateWorksCache(name);
}

// ===== 作品生命周期 =====
//
// ⚠️ 缓存失效规则：`writeRaw` / `deleteWorkFile` 各自会调 invalidateWorksCache()，
// 所以「经过它们」的写路径都是自动覆盖的。但目录级操作（rmdir）、直接调 Filesystem
// 的地方绕过了这两个函数 —— 那种路径必须在函数末尾自己补一次（下面 deleteWork /
// migrateLegacyFlatFiles 就是这么补的）。新增写路径时先问一句：它经过 writeRaw 吗？

/**
 * 新建作品（默认建入口文件）
 *
 * v5.6.1：这里**不无条件种笔记**，而是走 `shouldSeedNotes` 的正面判据。
 * 新建时只有一个入口文件 → 形状是 `single` → 单页作品本来就不需要说明书，不种。
 * 等它真的长出结构（`pages/`、`assets/`、第二个 html、mod.json）时，
 * 那条写路径会自己把笔记补上。
 *
 * 例外：`entryFile` 本身就带子目录（`pages/index.html`）时，形状已经是 directory，会种。
 */
export async function createWork(rawName: string, entryFile?: string, content = ''): Promise<string> {
  const name = sanitizeWorkName(rawName);
  await ensureWorkDir(name);
  const entry = sanitizeRelPath(entryFile || 'index.html');
  await writeWorkText(name, entry, content, { reason: 'system' });
  if (shouldSeedNotes([], [entry])) await seedWorkNotes(name);
  invalidateWorksCache(name);
  return name;
}

/**
 * 给作品种下 guide.md / README.md / memory.md。
 *
 * 幂等：guide.md 已存在就整体跳过，所以可以放心在「作品可能刚被创建」的每条路径上调用。
 *
 * ⚠️ 判定该不该种的地方是 `shouldSeedNotes(before, after)`，不在这个函数里。
 * 这个函数只负责「种」，谁调谁负责先判断题（v5.6.1：正面判据，见 shouldSeedNotes）。
 *
 * 直接走 writeRaw 而不是 writeWorkText：空作品没有旧版本要快照，少两次读盘。
 */
export async function seedWorkNotes(rawName: string): Promise<boolean> {
  const name = sanitizeWorkName(rawName);
  try {
    if (await readRaw(name, WORK_GUIDE_FILE) !== null) return false;
    await writeRaw(name, WORK_GUIDE_FILE, textToBase64(WORK_GUIDE_MD));
    if (await readRaw(name, WORK_README_FILE) === null) {
      await writeRaw(name, WORK_README_FILE, textToBase64(workReadmeStub(name)));
    }
    if (await readRaw(name, WORK_MEMORY_FILE) === null) {
      await writeRaw(name, WORK_MEMORY_FILE, textToBase64(WORK_MEMORY_STUB));
    }
    return true;
  } catch {
    // 种笔记失败不该拦建作品：没笔记也能写页面
    return false;
  }
}

/**
 * 写操作收尾：重新扫一遍文件，按 `shouldSeedNotes` 决定补不补笔记。
 *
 * 给「手上没有 after 清单」的写路径用（write_image / draw_image / build_catalog）——
 * 它们只知道写前状态、不知道这一批落完之后作品长成什么样，多一次 readdir 换判定准确。
 *
 * 有 after 清单的路径（write_file / write_files / copy_file）直接调 `shouldSeedNotes` 更省一次 IO。
 */
export async function seedNotesAfterWrite(rawName: string, beforePaths: string[]): Promise<boolean> {
  try {
    const after = (await listWorkFiles(rawName)).map(f => f.path);
    if (!shouldSeedNotes(beforePaths, after)) return false;
    return await seedWorkNotes(rawName);
  } catch {
    return false;
  }
}

/** 重命名作品（逐文件搬，资产随名迁移） */export async function renameWork(rawOld: string, rawNew: string): Promise<string> {
  const from = sanitizeWorkName(rawOld);
  const to = sanitizeWorkName(rawNew);
  if (from === to) return to;
  const files = await listWorkFiles(from);
  if (files.length === 0) throw new Error('作品不存在');
  for (const file of files) {
    const raw = await readRaw(from, file.path);
    if (raw !== null) await writeRaw(to, file.path, raw);
    await deleteWorkFile(from, file.path);
  }
  try {
    await migrateFileAssets(from, to);
  } catch {
    /* 资产迁移失败不拦改名 */
  }
  // 改名是结构变化：作品名（缓存键）整体换了，两个名字都要失效
  invalidateWorksCache(from, to);
  // v6.3.0：当前作品是「每个对话各存一份」，改名要把所有会话里的旧名一起换掉，
  // 否则别的对话会指向一个已经不存在的作品
  renameWorkInContexts(from, to);
  return to;
}

/** 复制一份作品：`demo.html` → `demo.html-副本`（重名自动加序号） */
export async function duplicateWork(rawName: string): Promise<string> {
  const name = sanitizeWorkName(rawName);
  const files = await listWorkFiles(name);
  if (files.length === 0) throw new Error('作品不存在');
  const existing = new Set((await listWorks()).map(item => item.name));
  let candidate = `${name}-副本`;
  let i = 2;
  while (existing.has(candidate)) {
    candidate = `${name}-副本${i}`;
    i += 1;
  }
  for (const file of files) {
    const raw = await readRaw(name, file.path);
    if (raw !== null) await writeRaw(candidate, file.path, raw);
  }
  invalidateWorksCache(candidate);
  return candidate;
}

/** 删除整个作品（连带封面/快照/置顶/应用数据） */
export async function deleteWork(rawName: string): Promise<void> {
  const name = sanitizeWorkName(rawName);
  const files = await listWorkFiles(name);
  for (const file of files) {
    await deleteWorkFile(name, file.path);
  }
  // 目录本身也要删：Capacitor 6 有 rmdir（recursive），没有就退化成 deleteFile。
  // 删不掉时 listWorks 会跳过空目录，不至于再显示成 0 B 卡片。
  try {
    const fsAny = Filesystem as unknown as {
      rmdir?: (opts: { path: string; directory: Directory; recursive?: boolean }) => Promise<void>;
    };
    if (typeof fsAny.rmdir === 'function') {
      await fsAny.rmdir({ path: workPath(name), directory: Directory.Data, recursive: true });
    } else {
      await Filesystem.deleteFile({ path: workPath(name), directory: Directory.Data });
    }
  } catch {
    /* 删不掉就让空目录留着，列表会跳过 */
  }
  try {
    await purgeFileAssets(name);
  } catch {
    /* 资产清理失败不拦删除 */
  }
  // 映射和浏览记录必须一起清，否则重新导入同名包会认错升级目标、被挤成 -2
  try {
    forgetWorkIdByWork(name);
  } catch {
    /* ignore */
  }
  try {
    forgetWorkRecent(name);
  } catch {
    /* ignore */
  }
  // 上面那条 rmdir / deleteFile 是目录级删除，不经过 deleteWorkFile，必须自己补失效
  clearWorkInContexts(name);
  invalidateWorksCache(name);
}

/** 重名自动加序号（导入用）：`demo.html` → `demo.html-2` */
export async function uniqueWorkName(rawName: string): Promise<string> {
  const name = sanitizeWorkName(rawName);
  const existing = new Set((await listWorks()).map(item => item.name));
  if (!existing.has(name)) return name;
  let i = 2;
  let candidate = `${name}-${i}`;
  while (existing.has(candidate)) {
    i += 1;
    candidate = `${name}-${i}`;
  }
  return candidate;
}

// ===== 平铺 files/ → works/ 迁移 =====

/**
 * 把 v3.6 时代的平铺 `files/` 迁进作品文件夹：
 * 每个文件 → `<原名>/index.<ext>`；版本快照键同步改写。只跑一次（localStorage 旗标）。
 */
export async function migrateLegacyFlatFiles(): Promise<number> {
  try {
    if (localStorage.getItem(MIGRATED_FLAG)) return 0;
  } catch {
    /* localStorage 不可用就不迁移 */
    return 0;
  }

  let entries: Array<{ name: string; type?: string }> = [];
  try {
    const result = await Filesystem.readdir({ path: LEGACY_DIR, directory: Directory.Data });
    entries = (result.files ?? []) as Array<{ name: string; type?: string }>;
  } catch {
    localStorage.setItem(MIGRATED_FLAG, '1');
    return 0;
  }

  let migrated = 0;
  for (const entry of entries) {
    const base = entry.name.includes('/') ? entry.name.split('/').pop()! : entry.name;
    if (entry.type === 'directory') continue;
    try {
      const { data } = await Filesystem.readFile({ path: `${LEGACY_DIR}/${base}`, directory: Directory.Data });
      const entryFile = entryNameFor(base);
      await writeRaw(base, entryFile, typeof data === 'string' ? data : '');
      await migrateVersionKeys(base, `${base}/${entryFile}`);
      await Filesystem.deleteFile({ path: `${LEGACY_DIR}/${base}`, directory: Directory.Data });
      migrated += 1;
    } catch {
      /* 单个失败不拦整体 */
    }
  }
  localStorage.setItem(MIGRATED_FLAG, '1');
  // 迁移会新建作品文件夹（writeRaw 已失效），这里再兜一次：整个结构都变了
  if (migrated > 0) invalidateWorksCache();
  return migrated;
}

// ===== 展示工具 =====

/** 字节数 → 展示文案 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 / 月-日 */
export function formatRelativeTime(ms: number): string {
  if (!ms) return '';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 172_800_000) return '昨天';
  const date = new Date(ms);
  return `${date.getMonth() + 1}-${date.getDate()}`;
}
