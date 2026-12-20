/**
 * 图片附件服务
 *
 * 负责：
 * - 跨平台选图（Android 相册/拍照；Web 文件选择器）
 * - 图片压缩（Canvas API，原图长边≤1920 质量90%，缩略图长边400 质量75%）
 * - 文件系统存储与读取（通过 filesystemAdapter，Android 自动适配）
 * - 删除附件文件
 *
 * 存储路径约定：
 *   attachments/<entryId>/<fileName>_orig.jpg
 *   attachments/<entryId>/<fileName>_thumb.jpg
 *
 * 文件名与 attachment.id 解耦（用时间戳+随机数生成），便于先存文件再写 DB。
 */
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from './filesystemAdapter';
import { mirrorChatImageToDocuments } from './chatMediaExport';
import { getDatabase } from './database';
// v6.4.0：卡片附件的图统一进媒体库（内容寻址 + 去重 + 320 小图）。
// 别担心循环依赖：媒体库只依赖 filesystemAdapter / database，不认识这里。
import {
  put as mediaVaultPut,
  thumbPath as mediaVaultThumbPath,
  attach as mediaVaultAttach,
  detach as mediaVaultDetach,
  shaFromPath as mediaVaultShaFromPath,
} from './mediaVault';
import type { Attachment } from '@/types';

/** 选中的图片（未压缩的原始 base64，不含 data: 前缀） */
export interface SelectedImage {
  base64: string;
  mimeType: string;
}

/** 压缩参数 */
interface CompressOptions {
  maxSize: number;   // 长边最大像素
  quality: number;   // 0-1
}

const ATTACHMENT_DIR = 'attachments';

/**
 * 系统文件选择器（v7.0.0：常驻 input + 只认 change/cancel）
 *
 * ## 旧实现为什么会「第一次选了等于没选」
 *
 * 旧代码每次 new 一个 input，然后用 `window.focus + 300ms` 猜「用户取消了」。
 * 在 Android WebView 里，回到前台触发的 focus 往往**早于** change 事件：
 * focus 回调看到 `input.files.length === 0` → 判成取消 → resolve([]) 并把
 * input 从 DOM 里摘掉 → 随后到达的 change 没有宿主，选好的文件凭空消失。
 * 第二次之所以「又能选上」，只是因为这一套竞态的时序变了 —— 判断方式本身就是错的。
 *
 * 现在的口径：
 *  - input **常驻 DOM**（create 一次，反复用），不再一选完就扔
 *  - 只认 `change`（真的选了）和 `cancel`（浏览器明确说取消了，Chrome 113+）
 *  - 彻底不用 focus 猜取消；万一某个 WebView 不发 cancel，promise 也不会卡死：
 *    下一次选择会先把上一次以「空」收尾
 */
let pickInput: HTMLInputElement | null = null;
let pickResolver: ((files: File[]) => void) | null = null;

/** 结束上一次未完成的选择（避免 promise 永远悬着） */
function settlePick(files: File[]): void {
  const resolver = pickResolver;
  pickResolver = null;
  if (resolver) resolver(files);
}

/** 取（或建）那个常驻 input */
function ensurePickInput(): HTMLInputElement {
  if (pickInput && pickInput.isConnected) return pickInput;
  const input = document.createElement('input');
  input.type = 'file';
  input.style.position = 'fixed';
  input.style.left = '-9999px';
  input.style.opacity = '0';
  input.style.pointerEvents = 'none';

  input.addEventListener('change', () => {
    const files = input.files ? Array.from(input.files) : [];
    // 同一文件再选一次也要能触发 change
    input.value = '';
    settlePick(files);
  });
  // Chrome 113+ / Android WebView 新版：选择器被取消时发 cancel
  input.addEventListener('cancel', () => settlePick([]));

  document.body.appendChild(input);
  pickInput = input;
  return input;
}

/**
 * 弹一次系统文件选择器。
 *
 * @param accept   限定类型（如 `image/*`），不传表示不限
 * @param multiple 是否多选
 */
export function pickFilesFromDevice(options: { accept?: string; multiple?: boolean } = {}): Promise<File[]> {
  if (typeof document === 'undefined') return Promise.resolve([]);
  // 上一次还没收尾（用户中途退出了选择器）→ 先按空收尾，避免两个 promise 抢同一个 input
  settlePick([]);

  const input = ensurePickInput();
  input.accept = options.accept ?? '';
  input.multiple = options.multiple !== false;

  return new Promise<File[]>(resolve => {
    pickResolver = resolve;
    input.click();
  });
}

// ==================== 选图 ====================

/**
 * 从相册选图（多选）
 * - Android：优先用 @capacitor/camera（动态 import，未装则回退到 input）
 * - Web：用 <input type="file" multiple accept="image/*">
 *
 * 注意：Android 上 Camera.pickImages 与 input 回退只能二选一，
 * 不能先试 Camera 再“回退”到 input——因为 Camera 的取消会触发 resolve([])，
 * 之后又弹 input 会造成“跳出 2 次”。
 *
 * @param limit 最多选几张（仅 Android Camera 有效）
 */
export async function pickImages(limit = 9): Promise<SelectedImage[]> {
  // Android：用原生 Camera 插件，不再回退到 input
  if (Capacitor.getPlatform() === 'android') {
    try {
      const { Camera } = await import('@capacitor/camera');
      const photo = await Camera.pickImages({
        quality: 90,
        limit,
      });
      const result: SelectedImage[] = [];
      for (const p of photo.photos ?? []) {
        const base64 = await readUriAsBase64(p.webPath || p.path || '');
        if (base64) {
          result.push(base64);
        }
      }
      return result;
    } catch (err) {
      // Camera 插件取消或失败，直接返回空，不再回退到 input（避免双重弹出）
      console.warn('[attachment] Camera.pickImages 失败或取消:', err);
      return [];
    }
  }
  // 其他平台：用 input
  return pickImagesViaInput(true);
}

/**
 * 拍照（仅 Android）
 * - Web 不支持拍照，返回 null
 */
export async function takePhoto(): Promise<SelectedImage | null> {
  if (Capacitor.getPlatform() !== 'android') {
    return null;
  }
  try {
    const { Camera, CameraResultType, CameraSource } = await import('@capacitor/camera');
    const photo = await Camera.getPhoto({
      quality: 90,
      allowEditing: false,
      resultType: CameraResultType.Base64,
      source: CameraSource.Camera,
      saveToGallery: false,
    });
    if (!photo.base64String) return null;
    return {
      base64: photo.base64String,
      mimeType: photo.format ? `image/${photo.format}` : 'image/jpeg',
    };
  } catch (err) {
    console.warn('[attachment] takePhoto 失败:', err);
    return null;
  }
}

/** 用 <input type="file"> 选图（Web / 非 Android 回退） */
async function pickImagesViaInput(multiple: boolean): Promise<SelectedImage[]> {
  const files = await pickFilesFromDevice({ accept: 'image/*', multiple });
  const result: SelectedImage[] = [];
  for (const file of files) {
    const base64 = await fileToBase64(file);
    result.push(base64);
  }
  return result;
}

// ==================== 选择文件（v3.6.3）====================

/**
 * 选中的文本文件（v4.2.0 起：内容拼进正文 + 原始字节落一份本地副本）。
 *
 * 为什么现在要落盘：以前只有文本，AI 想「把这个文件放进作品」只能重打一遍内容。
 * 落地后消息里会给出 `chat-files/…` 路径，AI 用 copy_file 字节级搬运即可（零 token）。
 * 缓存是临时的（60 天 / 300MB），作品里那份才是长期的。
 */
export interface SelectedTextFile {
  /** 原始文件名（拼进消息里给模型看） */
  name: string;
  /** 原始字节数（展示用） */
  size: number;
  /** 文件内容（已按上限截断） */
  text: string;
  /** 是否因为超长被截断 */
  truncated: boolean;
  /** v4.2.0：发送时落地的本地副本路径（chat-files/…），失败则没有 */
  cachePath?: string;
}

/** 内联进消息正文的字符上限（v4.2.0）：超过只贴开头 */
export const CHAT_FILE_INLINE_MAX_CHARS = 30_000;
/** 超长文件内联时保留的开头字数 */
export const CHAT_FILE_PREVIEW_CHARS = 2_000;

/**
 * 拼一个聊天文件块（`【文件：…】…【文件结束：…】`）。
 *
 * v6.5.0 改了协议，因为旧版把系统元信息**混进正文第一行**，出了两个真问题：
 * 1. 卡片上的「1133 字」把元信息那 ~66 字也算进去了，用户看到的字数一直是错的；
 * 2. 文件本身带序号（`1:a` `2:b`）时，正文里又出现「本地副本 / 按行读」这类话，
 *    模型会把「文件自带序号」和「行号」混成一锅（真实事故：它得出「编号被行号覆盖」）。
 * 现在：元信息全部收进文件头，正文保持原样，终止符带上文件名（防止正文里的
 * `【文件结束】` 提前截断块）。老消息由 splitChatFileBlocks 兼容。
 *
 * 三种形态：
 * - 有本地副本且内容不长 → 全文
 * - 有本地副本且超 3 万字 → 只贴开头 2000 字 + 提示用 read_upload / copy_file
 * - 没有本地副本（落盘失败/超大）→ 退回老行为：全文照贴，别让 AI 两眼一抹黑
 */
export function buildChatFileBlock(file: {
  name: string;
  text: string;
  truncated?: boolean;
  cachePath?: string;
}): string {
  const note = file.truncated ? '（内容过长已截断）' : '';
  const label = `${file.name}${note}`;
  const lines = file.text.length > 0 ? file.text.split('\n').length : 0;
  // 元信息字段用「｜」分隔；顺序固定：文件名｜N 行｜N 字｜副本 路径
  const fields = [label, `${lines} 行`, `${file.text.length} 字`];
  if (file.cachePath) fields.push(`副本 ${file.cachePath}`);
  const header = `【文件：${fields.join('｜')}】`;
  const footer = `【文件结束：${label}】`;
  const tooLong = !!file.cachePath && file.text.length > CHAT_FILE_INLINE_MAX_CHARS;
  if (!tooLong) {
    return `${header}\n${file.text}\n${footer}`;
  }
  const preview = file.text.slice(0, CHAT_FILE_PREVIEW_CHARS);
  const rest = file.text.length - CHAT_FILE_PREVIEW_CHARS;
  return `${header}\n${preview}\n…（后面 ${rest} 字没有贴出来；要细节用 read_upload 按行读，要整份放进作品用 copy_file）\n${footer}`;
}

/** 单文件读取上限（字符） */
export const CHAT_FILE_MAX_CHARS = 100_000;
/** 一次发送里所有文件合计上限（字符）——防止一口气把上下文撑爆 */
export const CHAT_FILES_TOTAL_MAX_CHARS = 300_000;
/** 超过这个字节数直接不读（绝大多数是二进制/日志，读了也是垃圾） */
const CHAT_FILE_MAX_BYTES = 5 * 1024 * 1024;

/** 允许按文本读取的扩展名（小写，不含点） */
const TEXT_EXTENSIONS = [
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'log', 'yaml', 'yml',
  'xml', 'html', 'htm', 'css', 'scss', 'less', 'ini', 'conf', 'toml', 'env',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'py', 'java', 'kt', 'kts', 'c',
  'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'swift', 'sh', 'bat', 'ps1',
  'sql', 'gradle', 'properties', 'srt', 'vtt',
];

/** 文件名扩展名（小写，不含点；没有扩展名返回空串） */
function fileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

/** 是否是「按文本读」的文件（MIME 为 text/* 或扩展名白名单） */
export function isTextLikeFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true;
  if (file.type === 'application/json' || file.type === 'application/xml') return true;
  return TEXT_EXTENSIONS.includes(fileExtension(file.name));
}

/**
 * 弹出系统文件选择器（多选，不限类型）。
 *
 * 只负责拿 File 对象 —— 图片/文本分流由调用方做（ChatPage），
 * 这样这里不用关心 UI 语义。
 *
 * v7.0.0：改用常驻 input + 只认 change/cancel（见 {@link pickFilesFromDevice}），
 * 修掉「第一次选了文件但没传进来」的竞态。
 */
export function pickChatFiles(): Promise<File[]> {
  return pickFilesFromDevice({ multiple: true });
}

/** 解码：先按 UTF-8 严格解，失败退 GBK（国内 txt 很常见），都不行返回 null */
function decodeTextBuffer(buffer: ArrayBuffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder('gbk').decode(buffer);
    } catch {
      return null;
    }
  }
}

/** 二进制嗅探：前 8KB 里出现 NUL 基本可以判定不是文本 */
function looksBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

/**
 * 把 File 读成文本（带上限与编码兜底）。
 *
 * @returns null 表示不是可读文本（二进制/超大/解码失败）
 */
export async function readTextFile(
  file: File,
  maxChars: number = CHAT_FILE_MAX_CHARS,
): Promise<SelectedTextFile | null> {
  if (file.size <= 0 || file.size > CHAT_FILE_MAX_BYTES) return null;
  try {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (looksBinary(bytes)) return null;
    const decoded = decodeTextBuffer(buffer);
    if (decoded === null) return null;
    const text = decoded.trim();
    if (text.length === 0) return null;
    const truncated = text.length > maxChars;
    return {
      name: file.name,
      size: file.size,
      text: truncated ? text.slice(0, maxChars) : text,
      truncated,
    };
  } catch {
    return null;
  }
}

/** 字节数上限（文档比纯文本大得多，放宽到 15MB） */
const CHAT_DOC_MAX_BYTES = 15 * 1024 * 1024;

/** 可解析的文档类型（v3.6.4：PDF / Word / Excel 直接读成文本，省得用户自己转） */
export type ChatDocKind = 'pdf' | 'docx' | 'xlsx';

/** 按扩展名/ MIME 判断文档类型 */
export function docKindOf(file: File): ChatDocKind | null {
  const ext = fileExtension(file.name);
  if (ext === 'pdf' || file.type === 'application/pdf') return 'pdf';
  if (ext === 'docx' || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (ext === 'xlsx' || ext === 'xls' || file.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  return null;
}

/** PDF → 纯文本（逐页抽，最多 300 页） */
async function extractPdfText(buffer: ArrayBuffer): Promise<string> {
  const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const workerUrl = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useWorkerFetch: false,
  }).promise;
  const pages: string[] = [];
  const limit = Math.min(doc.numPages, 300);
  for (let i = 1; i <= limit; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const line = content.items
      .map((item: { str?: string }) => (typeof item.str === 'string' ? item.str : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (line) pages.push(`--- 第 ${i} 页 ---\n${line}`);
  }
  try { await doc.destroy(); } catch { /* ignore */ }
  return pages.join('\n\n');
}

/** DOCX → 纯文本（mammoth 只抽正文，不保留样式） */
async function extractDocxText(buffer: ArrayBuffer): Promise<string> {
  // @ts-expect-error 浏览器构建没有独立类型声明，运行时导出与主包一致
  const mammoth: any = await import('mammoth/mammoth.browser.js');
  const result = await (mammoth.default ?? mammoth).extractRawText({ arrayBuffer: buffer });
  return String(result?.value ?? '').trim();
}

/** XLSX/XLS → 文本（每个工作表转 CSV） */
async function extractSheetText(buffer: ArrayBuffer): Promise<string> {
  const XLSX: any = await import('xlsx');
  const book = XLSX.read(new Uint8Array(buffer), { type: 'array' });
  const parts: string[] = [];
  for (const sheetName of book.SheetNames as string[]) {
    const sheet = book.Sheets[sheetName];
    if (!sheet) continue;
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false }).trim();
    if (csv) parts.push(`--- 工作表：${sheetName} ---\n${csv}`);
  }
  return parts.join('\n\n');
}

/**
 * 读取 PDF / Word / Excel 并抽成文本（v3.6.4）。
 *
 * @returns null 表示读不出来（扫描版 PDF、加密文档、损坏文件等）
 */
export async function readDocumentFile(
  file: File,
  maxChars: number = CHAT_FILE_MAX_CHARS,
): Promise<SelectedTextFile | null> {
  const kind = docKindOf(file);
  if (kind === null) return null;
  if (file.size <= 0 || file.size > CHAT_DOC_MAX_BYTES) return null;
  try {
    const buffer = await file.arrayBuffer();
    const raw = kind === 'pdf'
      ? await extractPdfText(buffer)
      : kind === 'docx'
        ? await extractDocxText(buffer)
        : await extractSheetText(buffer);
    const text = raw.replace(/\n{3,}/g, '\n\n').trim();
    if (text.length === 0) return null;
    const truncated = text.length > maxChars;
    return {
      name: file.name,
      size: file.size,
      text: truncated ? text.slice(0, maxChars) : text,
      truncated,
    };
  } catch (error) {
    console.warn('[attachment] 文档解析失败:', file.name, error);
    return null;
  }
}

/** File 转 base64 */
function fileToBase64(file: File): Promise<SelectedImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const comma = dataUrl.indexOf(',');
      const base64 = dataUrl.substring(comma + 1);
      const mimeType = file.type || 'image/jpeg';
      resolve({ base64, mimeType });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/** 把 URI（webPath/path）读取为 base64 */
async function readUriAsBase64(uri: string): Promise<SelectedImage | null> {
  if (!uri) return null;
  try {
    const res = await fetch(uri);
    const blob = await res.blob();
    const base64 = await blobToBase64(blob);
    return { base64, mimeType: blob.type || 'image/jpeg' };
  } catch {
    return null;
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      resolve(dataUrl.substring(dataUrl.indexOf(',') + 1));
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// ==================== 压缩 ====================

/**
 * 用 Canvas 压缩图片
 * - 输出统一为 image/jpeg（减小体积，PNG 透明会丢失但附件场景可接受）
 */
async function compressImage(
  image: SelectedImage,
  options: CompressOptions
): Promise<SelectedImage> {
  const dataUrl = `data:${image.mimeType};base64,${image.base64}`;
  const img = await loadImage(dataUrl);

  const ratio = Math.min(1, options.maxSize / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * ratio));
  const h = Math.max(1, Math.round(img.height * ratio));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    // Canvas 不可用，返回原图
    return image;
  }
  ctx.drawImage(img, 0, 0, w, h);
  const outMime = 'image/jpeg';
  const outDataUrl = canvas.toDataURL(outMime, options.quality);
  return {
    base64: outDataUrl.substring(outDataUrl.indexOf(',') + 1),
    mimeType: outMime,
  };
}

/**
 * 预算内的「性价比压缩」（v6.3.0）
 *
 * 目标不是「压到某个尺寸」，而是「在 targetBytes 以内尽量好看」。所以顺序是：
 * 1. 先用原始分辨率、质量 0.95 试一次；
 * 2. 不行就只降质量（0.9 / 0.88），分辨率不动；
 * 3. 还不行才逐级缩长边（3584 → 3072 → 2560），每级配一个不丢脸的质量。
 *
 * 手机上一次 JPEG 编码约 200–400ms，通常第一次或第二次就命中，不会有感知。
 * 最坏情况（一张 50MB 的 8000px 长图）也只会走完 5 档，结果仍在 2048+ 量级，
 * 远好于以前直接砍成 1600。
 */
async function compressImageToBudget(
  image: SelectedImage,
  targetBytes: number,
  maxEdge = 4096,
): Promise<SelectedImage> {
  let img: HTMLImageElement;
  try {
    img = await loadImage(`data:${image.mimeType};base64,${image.base64}`);
  } catch {
    // 解不开（畸形文件/超大内存）→ 原样落盘，让用户至少还拿得到文件
    return image;
  }
  const w0 = img.naturalWidth || img.width;
  const h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) return image;

  const plan = [
    { edge: maxEdge, q: 0.95 },
    { edge: maxEdge, q: 0.9 },
    { edge: Math.min(maxEdge, 3584), q: 0.88 },
    { edge: Math.min(maxEdge, 3072), q: 0.86 },
    { edge: Math.min(maxEdge, 2560), q: 0.84 },
  ];

  let last: SelectedImage = image;
  for (const step of plan) {
    const scale = Math.min(1, step.edge / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    try {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return last;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      const outDataUrl = canvas.toDataURL('image/jpeg', step.q);
      const base64 = outDataUrl.substring(outDataUrl.indexOf(',') + 1);
      if (!base64) return last;
      last = { base64, mimeType: 'image/jpeg' };
      if (Math.floor(base64.length * 0.75) <= targetBytes) return last;
    } catch {
      return last;
    }
  }
  return last;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/**
 * 从 base64 头部嗅出真实图片类型（v6.3.0）。
 *
 * 为什么不看扩展名：聊天图有三种来源（相册 JPEG、截图 PNG、粘贴的 WebP），
 * 以前一律写 `_orig.jpg` + `data:image/jpeg`，PNG 被声明成 JPEG 时：
 * - 浏览器多半靠内容嗅探还能显示；
 * - 但「保存到设备」会存出一个后缀与内容不符的文件；
 * - 发给模型时 data URL 的 MIME 也会骗人。
 * 只读前 16 个字符就够判断，成本可忽略。
 */
export function mimeOfBase64(base64: string): string {
  const head = base64.slice(0, 16);
  if (head.startsWith('/9j/')) return 'image/jpeg';
  if (head.startsWith('iVBOR')) return 'image/png';
  if (head.startsWith('R0lGOD')) return 'image/gif';
  if (head.startsWith('UklGR')) return 'image/webp';
  if (head.startsWith('Qk0')) return 'image/bmp';
  if (head.startsWith('AAAA')) return 'image/avif';
  return 'image/jpeg';
}

/** MIME → 落盘扩展名 */
export function extOfMime(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  if (mime === 'image/bmp') return 'bmp';
  if (mime === 'image/avif') return 'avif';
  return 'jpg';
}

// ==================== 存储 ====================

/** 生成文件名（不含扩展名，与 attachment.id 解耦） */
function genFileName(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
}

/**
 * 保存图片为某条目的附件（v6.4.0：进媒体库）
 *
 * 录入数据时选图上传走的就是这里。和聊天图片同一套口径：
 * ≤10MB 原样存，>10MB 压到 ≤6MB 后当作原图（不存两份）。
 * 顺手做的两件事：同图去重（一条图被多个条目引用只占一份盘）、生成 320 小图。
 *
 * 写进 attachments 表的还是普通路径（media/blobs/… 与 media/deriv/…），
 * 所以详情页、备份、导出这些老代码一个字都不用改。
 *
 * @returns 附件记录（不含 id，由 DB 层生成）
 */
export async function saveImageForEntry(
  entryId: string,
  image: SelectedImage
): Promise<Omit<Attachment, 'id'>> {
  const srcMime = image.mimeType && image.mimeType.startsWith('image/')
    ? image.mimeType
    : mimeOfBase64(image.base64);
  const srcBytes = Math.floor(image.base64.length * 0.75);

  // v6.4.0：不再无条件重编码成 jpg —— 老逻辑会把透明 PNG 的 alpha 和动图直接毁掉。
  const orig: SelectedImage = srcBytes <= IMAGE_KEEP_BYTES
    ? { base64: image.base64, mimeType: srcMime }
    : await compressImageToBudget(image, IMAGE_TARGET_BYTES, IMAGE_KEEP_EDGE);

  const stored = await mediaVaultPut(orig.base64, orig.mimeType, { source: 'entry' });
  if (!stored) throw new Error('图片写入媒体库失败');

  const thumb = (await mediaVaultThumbPath(stored.sha)) ?? stored.path;
  // 归属到条目：删条目/删附件时能精确解引用，gc 才敢回收没人在用的 blob
  await mediaVaultAttach(stored.sha, 'entry', entryId);

  return {
    entryId,
    filePath: stored.path,
    thumbPath: thumb,
    mimeType: stored.mime,
    sortOrder: 0,
    createdAt: Date.now(),
  };
}

/**
 * 读取图片为 data URL（可直接放 <img src=...>）
 */
export async function readImageAsSrc(path: string): Promise<string> {
  try {
    const { data } = await Filesystem.readFile({
      path,
      directory: Directory.Data,
    });
    const base64 = String(data ?? '');
    if (!base64) return '';
    // v6.3.0：按内容嗅探 MIME —— 原图现在可能是 png/webp（不再强制转 jpg），
    // 写死 image/jpeg 会让「保存到设备」存出后缀与内容不符的文件。
    return `data:${mimeOfBase64(base64)};base64,${base64}`;
  } catch (err) {
    console.warn('[attachment] readImageAsSrc failed:', path, err);
    return '';
  }
}

/**
 * 读取缩略图为 data URL
 */
export async function readThumbAsSrc(path: string): Promise<string> {
  return readImageAsSrc(path);
}

// ==================== 删除 ====================

/**
 * 删除单张附件文件（原图+缩略图）
 */
export async function deleteAttachmentFiles(att: Attachment): Promise<void> {
  // v6.4.0：媒体库里的图是**共享**的（同一张图可能被多个条目引用），
  // 这里绝不能直接删 blob —— 只解除本条目的引用，盘上的字节交给
  // mediaVault.gc()（没人引用 + 超过冷静期才收）。
  const vaultSha = mediaVaultShaFromPath(att.filePath);
  if (vaultSha) {
    await mediaVaultDetach(vaultSha, 'entry', att.entryId);
    return;
  }

  const tasks: Promise<void>[] = [];
  if (att.filePath) {
    tasks.push(
      Filesystem.deleteFile({ path: att.filePath, directory: Directory.Data })
        .catch(() => {})
    );
  }
  if (att.thumbPath) {
    tasks.push(
      Filesystem.deleteFile({ path: att.thumbPath, directory: Directory.Data })
        .catch(() => {})
    );
  }
  await Promise.all(tasks);
}

/**
 * 批量删除条目：先把附件文件删掉，再让数据层清条目 + 关联表。
 * 数据管理页的批量删除走这里，避免「记录没了、图片还留在磁盘」。
 */
export async function deleteEntriesWithFiles(entryIds: string[]): Promise<void> {
  if (entryIds.length === 0) return;
  const db = await getDatabase();
  const attachments = await db.getAttachmentsByEntryIds(entryIds);
  // 文件删除按 4 个一批，避免一次开太多原生文件句柄
  for (let i = 0; i < attachments.length; i += 4) {
    await Promise.all(attachments.slice(i, i + 4).map(deleteAttachmentFiles));
  }
  await db.deleteEntries(entryIds);
}

/* ============================================================
 *  聊天图片（v3.5.3）
 *
 *  与条目附件完全独立的一套存储：
 *    chat-images/<sessionId>/<fileName>_orig.jpg   （长边≤1600，给「看大图」用）
 *    chat-images/<sessionId>/<fileName>_thumb.jpg  （长边≤400，消息里显示）
 *
 *  为什么不复用条目附件表：聊天图片属于「对话」而非「记忆库卡片」，
 *  没有 entryId 可言，且删会话时要整目录清理。消息 JSON 里只存两个路径，
 *  不存 base64 —— 否则 chat_sessions.messages 会随图片爆炸。
 * ============================================================ */

const CHAT_IMAGE_DIR = 'chat-images';
/**
 * 原图直存上限（v6.3.0）。
 *
 * 以前的策略是「一律重编码成长边 1600 / 质量 0.85」——手机截图 1080×2400
 * 被砍成 720×1600，聊天记录里的字直接糊成一片；一张 654KB 的原图
 * 落到 App 里只剩 12KB，用户拿回来当然认不出。
 *
 * 现在的规矩：**小于 10MB 的图一个字节都不动**。超过的才「按性价比压」——
 * 先保分辨率、让 JPEG 质量逐级让步，最后才缩尺寸，目标是 ≤6MB 且肉眼无损。
 *
 * v6.4.0：这套口径**所有图片通用**（卡片附件 / 聊天），而且「原图」只有一份语义 ——
 * 超过 10MB 时压过的那份就是原图，不保留「真原始 + 优化版」两套。
 */
const IMAGE_KEEP_BYTES = 10 * 1024 * 1024;
/** 超过直存上限时的压缩目标 */
const IMAGE_TARGET_BYTES = 6 * 1024 * 1024;
/** 压缩时允许保留的最大长边（再大就没意义了，手机屏也放不下） */
const IMAGE_KEEP_EDGE = 4096;
/** 缩略图：消息列表里显示。400 太小，长截图缩完看不清，720 刚好 */
const CHAT_THUMB_COMPRESS: CompressOptions = { maxSize: 720, quality: 0.8 };
/** 发给模型的中图：长边 1568（多数视觉模型的有效输入上限附近，再大只烧 token） */
const MODEL_IMAGE_COMPRESS: CompressOptions = { maxSize: 1568, quality: 0.85 };
/** base64 字符数上限（≈675KB 二进制）；未超限的原图直接发，省一次重编码 */
const MODEL_BASE64_LIMIT = 900_000;

/** 已落盘的聊天图片引用（写进 ChatMessage.images） */
export interface ChatImageRef {
  path: string;
  thumbPath: string;
  mimeType: string;
}

/**
 * 保存一张聊天图片（原图 + 缩略图，双份落盘）
 *
 * v6.3.0：原图不再无条件重编码。≤10MB 原样落盘（后缀按真实 MIME），
 * 超了才「先保分辨率、再降质量、最后缩尺寸」地压到 6MB 以内。
 */
export async function saveChatImage(
  sessionId: string,
  image: SelectedImage
): Promise<ChatImageRef> {
  const fileName = genFileName();
  const dir = `${CHAT_IMAGE_DIR}/${sessionId}`;

  const srcMime = image.mimeType && image.mimeType.startsWith('image/')
    ? image.mimeType
    : mimeOfBase64(image.base64);
  const srcBytes = Math.floor(image.base64.length * 0.75);
  const orig: SelectedImage = srcBytes <= IMAGE_KEEP_BYTES
    ? { base64: image.base64, mimeType: srcMime }
    : await compressImageToBudget(image, IMAGE_TARGET_BYTES, IMAGE_KEEP_EDGE);

  const origFile = `${fileName}_orig.${extOfMime(orig.mimeType)}`;
  const origPath = `${dir}/${origFile}`;
  const thumbPath = `${dir}/${fileName}_thumb.jpg`;

  let thumb: SelectedImage;
  try {
    thumb = await compressImage({ base64: orig.base64, mimeType: orig.mimeType }, CHAT_THUMB_COMPRESS);
  } catch {
    thumb = orig;
  }

  await Filesystem.writeFile({
    path: origPath,
    data: orig.base64,
    directory: Directory.Data,
    recursive: true,
  });
  await Filesystem.writeFile({
    path: thumbPath,
    data: thumb.base64,
    directory: Directory.Data,
    recursive: true,
  });

  // v4.2.6：顺手镜像一份到公共 Documents（MT / 文件管理器里能直接找到）。
  // 不 await——私有目录那份才是功能依赖，公共目录只是出口，失败也不能拖慢发消息。
  void mirrorChatImageToDocuments(origFile, orig.base64);

  return { path: origPath, thumbPath, mimeType: orig.mimeType };
}

/**
 * 读取聊天原图并转成「可直接喂给模型」的 base64。
 * 体积不大时原样返回；否则压到长边 1568 再返回。
 * @returns null 表示文件缺失/读取失败（调用方降级为纯文本）
 */
export async function readChatImageForModel(path: string): Promise<SelectedImage | null> {
  try {
    const { data } = await Filesystem.readFile({ path, directory: Directory.Data });
    const base64 = typeof data === 'string' ? data : '';
    if (!base64) return null;
    const mimeType = mimeOfBase64(base64);
    if (base64.length <= MODEL_BASE64_LIMIT) {
      return { base64, mimeType };
    }
    return await compressImage({ base64, mimeType }, MODEL_IMAGE_COMPRESS);
  } catch (err) {
    console.warn('[attachment] readChatImageForModel failed:', path, err);
    return null;
  }
}

/**
 * v7.3.0：给模型读图的进程内缓存（按原图路径）。
 *
 * 为什么缓存：历史图片每轮都要重发，必须与上一轮**逐字节一致**（否则前缀变、
 * 缓存不命中）；同时省掉每轮重复读盘+重压缩。缓存只存成功结果，失败不缓存
 * （临时 IO 错误还有机会恢复）。
 */
const modelImageCache = new Map<string, SelectedImage>();
/** 缓存上限（防多图会话把内存撑爆；超了从最旧插入的淘汰） */
const MODEL_IMAGE_CACHE_MAX = 32;

/** 带缓存的 readChatImageForModel：同一路径永远返回同一份 base64 */
export async function readChatImageForModelCached(path: string): Promise<SelectedImage | null> {
  const hit = modelImageCache.get(path);
  if (hit) return hit;
  const loaded = await readChatImageForModel(path);
  if (loaded) {
    if (modelImageCache.size >= MODEL_IMAGE_CACHE_MAX) {
      const oldest = modelImageCache.keys().next().value;
      if (oldest !== undefined) modelImageCache.delete(oldest);
    }
    modelImageCache.set(path, loaded);
  }
  return loaded;
}

/**
 * 抽出视频首帧当海报（v6.3.0）
 *
 * 两个用途：
 * - 消息里显示一张能看的封面（否则只有文件名）；
 * - 视频超过内联上限时，用它顶替「给模型看整段视频」——
 *   模型至少知道画面里是什么，而完整文件仍然躺在 chat-files 里可被 copy_file。
 *
 * 取 10% 处而不是第 0 秒：很多视频开头是黑场/台标，抽出来是纯黑。
 */
export async function extractVideoPoster(file: Blob, maxEdge = 1280, quality = 0.85): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  video.src = url;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('视频元数据超时')), 8000);
      video.onloadedmetadata = () => { window.clearTimeout(timer); resolve(); };
      video.onerror = () => { window.clearTimeout(timer); reject(new Error('视频无法解码')); };
    });

    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const target = duration > 0 ? Math.min(duration * 0.1, 2) : 0;
    await new Promise<void>(resolve => {
      const timer = window.setTimeout(resolve, 2500); // 部分容器不触发 seeked
      video.onseeked = () => { window.clearTimeout(timer); resolve(); };
      video.onerror = () => { window.clearTimeout(timer); resolve(); };
      try {
        video.currentTime = target;
      } catch {
        window.clearTimeout(timer);
        resolve();
      }
    });

    const w0 = video.videoWidth;
    const h0 = video.videoHeight;
    if (!w0 || !h0) return null;
    const scale = Math.min(1, maxEdge / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', quality);
  } catch (err) {
    console.warn('[attachment] 抽视频首帧失败:', err);
    return null;
  } finally {
    video.removeAttribute('src');
    try { video.load(); } catch { /* ignore */ }
    URL.revokeObjectURL(url);
  }
}

/**
 * 抽视频的 N 张关键帧（v7.0.0）。
 *
 * 为什么需要：`video_url` 是 OpenAI 的非标准字段，TRAE 的 SOLO 通道会**静默丢弃**
 * 它（实测：模型自述「只有字段，没有视频本身」），而 vision 模型对 image_url
 * 是能吃下的。所以视频不再赌「通道认不认 video_url」，一律补关键帧，
 * 让模型至少真的看见画面内容；完整 mp4 仍然原样落到 chat-files 供 copy_file。
 *
 * 抽帧点数取 8% / 34% / 60% / 86%，避开首尾黑帧；单帧 960px 长边。
 * 任何一步失败都只跳过那一帧，不整体失败。
 */
export async function extractVideoFrames(
  file: Blob,
  count = 4,
  maxEdge = 960,
  quality = 0.8,
): Promise<string[]> {
  if (typeof document === 'undefined') return [];
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  video.src = url;

  const frames: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('视频元数据超时')), 8000);
      video.onloadedmetadata = () => { window.clearTimeout(timer); resolve(); };
      video.onerror = () => { window.clearTimeout(timer); reject(new Error('视频无法解码')); };
    });

    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    if (!Number.isFinite(duration) || duration <= 0) return [];
    const ratios = count <= 1
      ? [0.1]
      : Array.from({ length: count }, (_, i) => 0.08 + (0.78 * i) / (count - 1));

    for (const ratio of ratios) {
      const at = Math.min(duration - 0.05, Math.max(0, duration * ratio));
      await new Promise<void>(resolve => {
        const timer = window.setTimeout(resolve, 2000); // 部分容器不触发 seeked
        video.onseeked = () => { window.clearTimeout(timer); resolve(); };
        video.onerror = () => { window.clearTimeout(timer); resolve(); };
        try {
          video.currentTime = at;
        } catch {
          window.clearTimeout(timer);
          resolve();
        }
      });
      const w0 = video.videoWidth;
      const h0 = video.videoHeight;
      if (!w0 || !h0) continue;
      const scale = Math.min(1, maxEdge / Math.max(w0, h0));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w0 * scale));
      canvas.height = Math.max(1, Math.round(h0 * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        if (dataUrl.length > 32) frames.push(dataUrl);
      } catch {
        /* 单帧失败跳过 */
      }
    }
  } catch (err) {
    console.warn('[attachment] 抽视频关键帧失败:', err);
  } finally {
    video.removeAttribute('src');
    try { video.load(); } catch { /* ignore */ }
    URL.revokeObjectURL(url);
  }
  return frames;
}

/** 把视频海报存进 chat-images（路径进消息，base64 不进） */
export async function saveChatVideoPoster(sessionId: string, dataUrl: string): Promise<string | null> {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const base64 = dataUrl.slice(comma + 1);
  if (!base64) return null;
  const path = `${CHAT_IMAGE_DIR}/${sessionId}/${genFileName()}_poster.jpg`;
  try {
    await Filesystem.writeFile({ path, data: base64, directory: Directory.Data, recursive: true });
    return path;
  } catch (err) {
    console.warn('[attachment] 存视频海报失败:', err);
    return null;
  }
}

/**
 * 删除某会话的全部聊天图片（删除会话时级联清理）。
 * Filesystem 没有 rmdir，只能 readdir + 逐个删；空目录留着不影响功能。
 */
export async function deleteChatImageDir(sessionId: string): Promise<void> {
  const dir = `${CHAT_IMAGE_DIR}/${sessionId}`;
  try {
    const result = await Filesystem.readdir({ path: dir, directory: Directory.Data });
    const files = Array.isArray(result?.files) ? result.files : [];
    await Promise.all(
      files.map(async f => {
        const name = f?.name;
        if (!name) return;
        try {
          await Filesystem.deleteFile({ path: `${dir}/${name}`, directory: Directory.Data });
        } catch {
          /* 单文件删除失败不阻塞其余 */
        }
      })
    );
  } catch {
    /* 目录不存在（从未发过图）或读取失败，忽略 */
  }
}

/**
 * 删除某条目所有附件文件（级联删除，删完整条 entry 时调用）
 */
export async function deleteEntryAttachmentFiles(attachments: Attachment[]): Promise<void> {
  if (attachments.length === 0) return;
  await Promise.all(attachments.map(a => deleteAttachmentFiles(a)));

  // 尝试删除空目录（entryId 目录）
  const entryId = attachments[0].entryId;
  const dir = `${ATTACHMENT_DIR}/${entryId}`;
  try {
    const result = await Filesystem.readdir({ path: dir, directory: Directory.Data });
    if (!result.files || result.files.length === 0) {
      // Filesystem 没有 rmdir API，空目录留着不影响功能
      // Android 会忽略空目录
    }
  } catch {
    // 目录不存在或读取失败，忽略
  }
}
