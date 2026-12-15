/**
 * KWM 输出侧工具（v7.2.0）
 *
 * 解密之后的三件事：
 *   1. FLAC → MP3（WebAudio 解 PCM + LAME WASM 编码，复用 wasm-media-encoders）
 *   2. 元数据：FLAC 的 Vorbis Comment / 文件名 `歌名-歌手-ID` 解析；MP3 写 ID3v2.4
 *   3. 命名与体积格式化
 *
 * 不做任何网络请求；重活全部在本地完成。
 */

export type KwmMp3Bitrate = 128 | 192 | 320;

/** 目标输出格式 */
export type KwmOutputFormat = 'flac' | 'mp3';

const MP3_BITRATES: readonly KwmMp3Bitrate[] = [128, 192, 320];
export function isKwmMp3Bitrate(v: unknown): v is KwmMp3Bitrate {
  return typeof v === 'number' && (MP3_BITRATES as readonly number[]).includes(v);
}

/** 文本编码（带 BOM 的 UTF-16LE 在老旧播放器上兼容性最好，但体积大一倍；这里用 UTF-8） */
const textEncoder = new TextEncoder();

// ==================== 文件名 / 标签 ====================

export interface TrackMeta {
  title: string;
  artist: string;
  /** 文件名尾部的资源 ID（没有则空串） */
  id: string;
}

/**
 * 解析波点/酷我下载的文件名：`歌名-歌手-资源ID`，例如
 * `刻在我心底的名字-卢广仲-184622057`。
 * 规则：先剥掉最后一段纯数字（ID），再按最后一个 `-` 拆歌名 / 歌手。
 * 解析不出来时不乱拆，整串当标题。
 */
export function parseTrackName(fileName: string): TrackMeta {
  const base = fileName.replace(/\.[^.]+$/, '').trim();
  let rest = base;
  let id = '';
  const idMatch = rest.match(/^(.*)-(\d{4,})$/);
  if (idMatch) {
    rest = idMatch[1];
    id = idMatch[2];
  }
  const idx = rest.lastIndexOf('-');
  if (idx > 0 && idx < rest.length - 1) {
    return {
      title: rest.slice(0, idx).trim() || base,
      artist: rest.slice(idx + 1).trim(),
      id,
    };
  }
  return { title: rest || base, artist: '', id };
}

/** 清洗文件名里不能出现的字符 */
export function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, 120) || '未命名';
}

/** 给输出文件起名：`<原名去后缀>.<ext>`（同名冲突由调用方加序号） */
export function buildOutputName(sourceName: string, ext: string): string {
  const base = sourceName.replace(/\.[^.]+$/, '');
  return `${sanitizeFileName(base)}.${ext}`;
}

/** 文件大小展示 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/**
 * 从 FLAC 开头读 Vorbis Comment（只读前 256 KB，覆盖绝大多数内嵌标签）。
 * 解析失败/没有标签都返回 null —— 标签是锦上添花，不能影响转换主流程。
 */
export async function readFlacTags(source: Blob): Promise<{ title?: string; artist?: string } | null> {
  try {
    const head = new Uint8Array(await source.slice(0, Math.min(source.size, 256 * 1024)).arrayBuffer());
    if (head.length < 8) return null;
    if (String.fromCharCode(head[0], head[1], head[2], head[3]) !== 'fLaC') return null;
    let offset = 4;
    while (offset + 4 <= head.length) {
      const header = head[offset];
      const isLast = (header & 0x80) !== 0;
      const type = header & 0x7f;
      const length = (head[offset + 1] << 16) | (head[offset + 2] << 8) | head[offset + 3];
      offset += 4;
      if (offset + length > head.length) break;
      if (type === 4) {
        // VORBIS_COMMENT: vendorLen(4 LE) + vendor + count(4 LE) + [len(4 LE) + "KEY=value"]
        const block = head.subarray(offset, offset + length);
        const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
        let p = 0;
        if (p + 4 > block.length) return null;
        const vendorLen = view.getUint32(p, true);
        p += 4 + vendorLen;
        if (p + 4 > block.length) return null;
        const count = view.getUint32(p, true);
        p += 4;
        const decoder = new TextDecoder('utf-8');
        let title: string | undefined;
        let artist: string | undefined;
        for (let i = 0; i < count && p + 4 <= block.length; i += 1) {
          const len = view.getUint32(p, true);
          p += 4;
          if (p + len > block.length) break;
          const entry = decoder.decode(block.subarray(p, p + len));
          p += len;
          const eq = entry.indexOf('=');
          if (eq <= 0) continue;
          const key = entry.slice(0, eq).toLowerCase();
          const value = entry.slice(eq + 1).trim();
          if (!value) continue;
          if (key === 'title' && !title) title = value;
          if (key === 'artist' && !artist) artist = value;
        }
        if (title || artist) return { title, artist };
        return null;
      }
      offset += length;
      if (isLast) break;
    }
    return null;
  } catch {
    return null;
  }
}

// ==================== ID3v2.4 ====================

function synchsafe(n: number): [number, number, number, number] {
  return [((n >>> 21) & 0x7f), ((n >>> 14) & 0x7f), ((n >>> 7) & 0x7f), (n & 0x7f)];
}

function textFrame(id: string, text: string): Uint8Array {
  const bytes = textEncoder.encode(text);
  const body = new Uint8Array(1 + bytes.length); // 编码字节 0x03 = UTF-8
  body[0] = 0x03;
  body.set(bytes, 1);
  const frame = new Uint8Array(10 + body.length);
  for (let i = 0; i < 4; i += 1) frame[i] = id.charCodeAt(i);
  const size = synchsafe(body.length);
  frame.set(size, 4);
  // flags 6、7 字节保持 0
  frame.set(body, 10);
  return frame;
}

/**
 * 生成 ID3v2.4 标签字节（只有标题 + 歌手）。
 * 编码字节 0x03 表示 UTF-8，现代播放器（含安卓 MediaStore / 各家自带播放器）都认。
 */
export function buildId3v2Tag(meta: { title?: string; artist?: string }): Uint8Array {
  const frames: Uint8Array[] = [];
  if (meta.title) frames.push(textFrame('TIT2', meta.title));
  if (meta.artist) frames.push(textFrame('TPE1', meta.artist));
  if (frames.length === 0) return new Uint8Array(0);
  const bodyLen = frames.reduce((sum, f) => sum + f.length, 0);
  const header = new Uint8Array(10);
  header[0] = 0x49; // 'I'
  header[1] = 0x44; // 'D'
  header[2] = 0x33; // '3'
  header[3] = 0x04; // v2.4
  header[4] = 0x00; // revision
  header[5] = 0x00; // flags
  header.set(synchsafe(bodyLen), 6);
  const out = new Uint8Array(10 + bodyLen);
  out.set(header, 0);
  let at = 10;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
}

// ==================== MP3 编码 ====================

export type Mp3EncoderModule = typeof import('wasm-media-encoders');

let encoderModulePromise: Promise<Mp3EncoderModule> | null = null;

/** 动态加载 LAME WASM（不进首屏；失败允许重试） */
function loadEncoderModule(): Promise<Mp3EncoderModule> {
  if (!encoderModulePromise) {
    encoderModulePromise = import('wasm-media-encoders').catch(err => {
      encoderModulePromise = null;
      throw err;
    });
  }
  return encoderModulePromise;
}

/** LAME 支持的采样率；不在表里就重采样到 44100 */
const LAME_SAMPLE_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

interface DecodedPcm {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
}

function getAudioCtor(): typeof AudioContext {
  const w = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  const Ctor = w.AudioContext || w.webkitAudioContext;
  if (!Ctor) throw new Error('当前环境不支持音频解码（缺少 WebAudio）');
  return Ctor;
}

/** 把音频 Blob 解成双声道浮点 PCM（FLAC/MP3/WAV 都行，靠浏览器解码器） */
async function decodeToPcm(source: Blob): Promise<DecodedPcm> {
  const Ctor = getAudioCtor();
  const ctx = new Ctor();
  try {
    const arrayBuffer = await source.arrayBuffer();
    const audio = await ctx.decodeAudioData(arrayBuffer.slice(0));
    let left = audio.getChannelData(0);
    let right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : left;
    let sampleRate = audio.sampleRate;

    if (!LAME_SAMPLE_RATES.includes(sampleRate)) {
      // 少见的高采样率（如 96k）：用 OfflineAudioContext 重采样到 44100
      const targetRate = 44100;
      const frames = Math.max(1, Math.ceil((audio.duration * targetRate)));
      const offline = new OfflineAudioContext(2, frames, targetRate);
      const src = offline.createBufferSource();
      src.buffer = audio;
      src.connect(offline.destination);
      src.start(0);
      const rendered = await offline.startRendering();
      left = rendered.getChannelData(0);
      right = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : left;
      sampleRate = targetRate;
    }
    return { left, right, sampleRate };
  } finally {
    try { await ctx.close(); } catch { /* 忽略 */ }
  }
}

/** 每帧喂给编码器的样本数：8192 帧 ≈ 186ms，兼顾吞吐与进度粒度 */
const ENCODE_BLOCK_FRAMES = 8192;

/**
 * 把一段音频（通常是解出来的 FLAC）转成 MP3 字节。
 * @param source   FLAC（或任意浏览器能解的音频）Blob
 * @param bitrate  128 / 192 / 320 kbps
 * @param onProgress 0..1 进度（0~0.35 解码，0.35~1 编码）
 */
export async function transcodeToMp3(
  source: Blob,
  bitrate: KwmMp3Bitrate,
  options: { onProgress?: (ratio: number) => void } = {},
): Promise<Uint8Array> {
  const { onProgress } = options;
  onProgress?.(0.02);
  const pcm = await decodeToPcm(source);
  onProgress?.(0.35);

  const mod = await loadEncoderModule();
  const encoder = await mod.createMp3Encoder();
  encoder.configure({ channels: 2, sampleRate: pcm.sampleRate as 44100, bitrate });
  onProgress?.(0.4);

  const len = Math.min(pcm.left.length, pcm.right.length);
  const parts: Uint8Array[] = [];
  let total = 0;
  const keep = (chunk: Uint8Array) => {
    if (!chunk.length) return;
    parts.push(chunk.slice());
    total += chunk.length;
  };

  for (let i = 0; i < len; i += ENCODE_BLOCK_FRAMES) {
    const end = Math.min(i + ENCODE_BLOCK_FRAMES, len);
    keep(encoder.encode([pcm.left.subarray(i, end), pcm.right.subarray(i, end)]));
    onProgress?.(0.4 + 0.58 * (end / len));
  }
  keep(encoder.finalize());

  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  onProgress?.(1);
  return out;
}

/** 给 MP3 字节加上 ID3v2.4 标签头（标题/歌手） */
export function tagMp3(bytes: Uint8Array, meta: { title?: string; artist?: string }): Blob {
  const tag = buildId3v2Tag(meta);
  const blob = new Blob([tag as BlobPart, bytes as BlobPart], { type: 'audio/mpeg' });
  return blob;
}

/** 常见格式 → MIME */
export function mimeOfFormat(format: string): string {
  switch (format) {
    case 'flac': return 'audio/flac';
    case 'mp3': return 'audio/mpeg';
    case 'ogg': return 'audio/ogg';
    case 'wav': return 'audio/wav';
    default: return 'application/octet-stream';
  }
}
