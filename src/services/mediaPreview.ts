/**
 * 媒体预览（v5.9.0）
 *
 * 「作品里的文件怎么打开」只有两件事难：拿到一个能交给 <audio>/<video> 的地址，
 * 以及在不解码整份文件的前提下画出一条波形。其余都是排版。
 *
 * 取址走三级，从快到慢：
 *   1. 原生文件 URI —— Capacitor 的 WebView 本地服务直接流式读文件，零拷贝、可 seek。
 *      这是首选：40MB 的 wav 不会在 JS 堆里留下任何东西。
 *   2. Blob URL —— 读字节建 Blob。只用于原生通道失败，或者干脆没有原生通道（Web/Electron）。
 *   3. 降级提示 —— 真的大到读不动（>128MB）时不再硬撑，给一句实话。
 *
 * ⚠️ 不要用 `fetch('data:...;base64,')` 转 Blob：
 * 60MB 的 base64 字符串会在 fetch 内部再被拷贝一遍，主线程要等两次全量编码。
 * 这里 atob 一次、直接写进 Uint8Array，中间只多一份二进制。
 */
import { Capacitor } from '@capacitor/core';
import { getWorkFileUri, readWorkBinary } from './workLibrary';

/* ==================== 格式表 ==================== */

const AUDIO_MIME: Record<string, string> = {
  wav: 'audio/wav',
  wave: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  weba: 'audio/webm',
  amr: 'audio/amr',
};

const VIDEO_MIME: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
  '3gp': 'video/3gpp',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
};

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  ico: 'image/x-icon',
};

export type MediaKind = 'audio' | 'video' | 'image';

/** 扩展名（小写，不含点） */
export function extOf(path: string): string {
  const clean = (path || '').split('?')[0].split('#')[0];
  const dot = clean.lastIndexOf('.');
  return dot < 0 ? '' : clean.slice(dot + 1).toLowerCase();
}

/** 这个路径属于哪类可预览媒体；不是媒体返回 null */
export function mediaKindOf(path: string): MediaKind | null {
  const ext = extOf(path);
  if (!ext) return null;
  if (AUDIO_MIME[ext]) return 'audio';
  if (VIDEO_MIME[ext]) return 'video';
  if (IMAGE_MIME[ext]) return 'image';
  return null;
}

/** 媒体 MIME；非媒体按二进制处理 */
export function mimeOfPath(path: string): string {
  const ext = extOf(path);
  return AUDIO_MIME[ext] || VIDEO_MIME[ext] || IMAGE_MIME[ext] || 'application/octet-stream';
}

export function isWavPath(path: string): boolean {
  const ext = extOf(path);
  return ext === 'wav' || ext === 'wave';
}

/** 读不动就别硬撑：超过这个数就不再整份搬进 JS */
export const MEDIA_BYTE_LIMIT = 128 * 1024 * 1024;

/* ==================== 字节工具 ==================== */

/**
 * base64 → 字节。
 *
 * 分块 atob：一次性 atob 60MB 字符串会让主线程停住好几秒，
 * 按 1MB 一段喂进去，每段之间还能让出一次事件循环。
 * 块长取 2^20（能被 4 整除），保证 base64 的 4 字符分组不会跨块错位。
 */
export function base64ToBytes(input: string): Uint8Array {
  if (!input) return new Uint8Array(0);
  const b64 = input.includes(',') ? input.slice(input.indexOf(',') + 1) : input;
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  const size = Math.max(0, Math.floor((b64.length / 4) * 3) - pad);
  const out = new Uint8Array(size);

  const CHUNK = 1 << 20;
  let at = 0;
  for (let i = 0; i < b64.length; i += CHUNK) {
    const bin = atob(b64.slice(i, Math.min(i + CHUNK, b64.length)));
    for (let j = 0; j < bin.length; j++) out[at++] = bin.charCodeAt(j);
  }
  return at === size ? out : out.subarray(0, at);
}

/* ==================== 取址 ==================== */

/**
 * 原生平台的本地播放地址。
 *
 * ⚠️ 这里最容易踩的是编码：`Filesystem.getUri` 回来的路径里有中文
 * （`music/晚自习之后.wav`），直接拼进 URL 会得到一串没编码的非 ASCII。
 * 交给 URL 构造器规范化一次，路径段会被转成 percent-encoding，
 * 而 scheme / authority / `_capacitor_file_` 前缀都保持原样。
 */
export async function resolveNativeMediaUrl(work: string, path: string): Promise<string | null> {
  const platform = Capacitor.getPlatform();
  if (platform !== 'android' && platform !== 'ios') return null;
  try {
    const uri = await getWorkFileUri(work, path);
    if (!uri) return null;
    const raw = Capacitor.convertFileSrc(uri);
    try {
      return new URL(raw).href;
    } catch {
      return raw;
    }
  } catch {
    return null;
  }
}

export interface MediaBlobResult {
  url: string;
  bytes: Uint8Array;
  size: number;
}

/**
 * 读字节建 Blob URL。
 * @param onStage 给界面用的阶段提示（读文件 / 转二进制），大文件时用户要知道在等什么
 */
export async function loadMediaBlob(
  work: string,
  path: string,
  onStage?: (stage: 'reading' | 'decoding') => void,
): Promise<MediaBlobResult | null> {
  onStage?.('reading');
  const b64 = await readWorkBinary(work, path);
  if (!b64) return null;
  onStage?.('decoding');
  // 让一帧出去，loading 文案才会真的刷新
  await new Promise<void>(resolve => { setTimeout(resolve, 16); });
  const bytes = base64ToBytes(b64);
  if (bytes.length === 0) return null;
  const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: mimeOfPath(path) });
  return { url: URL.createObjectURL(blob), bytes, size: bytes.length };
}

/** 释放 Blob URL（原生地址不是 blob: 开头，直接跳过） */
export function releaseMediaUrl(url: string): void {
  if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
}

/* ==================== 波形 ==================== */

export interface MediaPeaks {
  /** 每个桶的最小值（-1~1） */
  min: Float32Array;
  /** 每个桶的最大值（-1~1） */
  max: Float32Array;
  /** 总时长（秒），算不出来就是 0 */
  duration: number;
  sampleRate: number;
  channels: number;
  /** 数据是不是完整解出来的（false = 只抽样看了包络） */
  exact: boolean;
}

function tag4(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

interface WavHeader {
  /** 1 = 整型 PCM，3 = IEEE float */
  format: number;
  channels: number;
  sampleRate: number;
  bits: number;
  /** data 块第一个采样在文件里的绝对偏移 */
  dataStart: number;
  /** data 块声明的字节数（可能大于文件实际长度） */
  dataLen: number;
}

function parseWavHeader(bytes: Uint8Array): WavHeader | null {
  if (bytes.length < 44 || tag4(bytes, 0) !== 'RIFF' || tag4(bytes, 8) !== 'WAVE') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataStart = -1;
  let dataLen = 0;

  while (offset + 8 <= bytes.length) {
    const id = tag4(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      format = view.getUint16(offset + 8, true);
      channels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      bits = view.getUint16(offset + 22, true);
    } else if (id === 'data') {
      dataStart = offset + 8;
      dataLen = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }

  if (dataStart < 0) return null;
  if (format !== 1 && format !== 3) return null;
  if (!channels || !sampleRate || !bits) return null;
  return { format, channels, sampleRate, bits, dataStart, dataLen };
}

function readSampleAt(view: DataView, at: number, format: number, bits: number): number {
  if (format === 3) {
    if (bits === 32 && at + 4 <= view.byteLength) return view.getFloat32(at, true);
    return 0;
  }
  if (bits === 8) return (view.getUint8(at) - 128) / 128;
  if (bits === 16) return view.getInt16(at, true) / 32768;
  if (bits === 24) {
    const lo = view.getUint8(at);
    const mid = view.getUint8(at + 1);
    const hi = view.getInt8(at + 2);
    return ((hi << 16) | (mid << 8) | lo) / 8388608;
  }
  if (bits === 32) return view.getInt32(at, true) / 2147483648;
  return 0;
}

/**
 * 直接读 PCM 画包络（字节已经在手里时用）。
 *
 * 走这条路而不是 decodeAudioData：45MB 的 wav 解码成 AudioBuffer 要再占 100MB+ 的
 * Float32（立体声 44.1k × 300 秒）。波形只是"哪一段响"，不需要采样级精度，
 * 在原始字节上抽样就够，而且一个字节都不用多分配。
 */
export function wavPeaks(bytes: Uint8Array, buckets: number): MediaPeaks | null {
  if (buckets <= 0) return null;
  const header = parseWavHeader(bytes);
  if (!header) return null;

  const { format, channels, sampleRate, bits, dataStart } = header;
  const bytesPerSample = bits / 8;
  const frameSize = bytesPerSample * channels;
  if (!Number.isFinite(bytesPerSample) || frameSize <= 0) return null;

  const available = Math.max(0, bytes.length - dataStart);
  const dataLen = Math.min(header.dataLen, available);
  const frames = Math.floor(dataLen / frameSize);
  if (frames <= 0) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const min = new Float32Array(buckets).fill(1);
  const max = new Float32Array(buckets).fill(-1);
  const framesPerBucket = frames / buckets;
  // 每个桶最多看 160 帧：45MB 的 wav（约 1180 万帧）也只是一万多字节的读取量
  const step = Math.max(1, Math.floor(framesPerBucket / 160));

  for (let bucket = 0; bucket < buckets; bucket++) {
    const from = Math.floor(bucket * framesPerBucket);
    const to = Math.min(frames, Math.floor((bucket + 1) * framesPerBucket));
    let lo = 1;
    let hi = -1;
    for (let frame = from; frame < to; frame += step) {
      const base = dataStart + frame * frameSize;
      if (base + frameSize > bytes.length) break;
      for (let ch = 0; ch < channels; ch++) {
        const value = readSampleAt(view, base + ch * bytesPerSample, format, bits);
        if (value < lo) lo = value;
        if (value > hi) hi = value;
      }
    }
    if (lo > hi) { lo = 0; hi = 0; }
    min[bucket] = Math.max(-1, lo);
    max[bucket] = Math.min(1, hi);
  }

  return { min, max, duration: frames / sampleRate, sampleRate, channels, exact: false };
}

/** 取一段字节；服务端不支持 Range 时返回 null，调用方自己降级 */
async function fetchRange(url: string, start: number, end: number): Promise<Uint8Array | null> {
  try {
    const resp = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
    if (!resp.ok || resp.status === 416) return null;
    return new Uint8Array(await resp.arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * 边走 Range 边算包络（v5.9.0）。
 *
 * 这是"40MB 的 wav 不该把渲染进程顶爆"的正面答案：
 * 不把文件读进 JS，而是按 1MB 一块向 WebView 要，算完就丢，
 * 内存峰值恒定在一块以内。只读前 maxSeconds 秒 —— 波形是取形状，不需要整首。
 *
 * 前提是文件服务支持 Range（WorkAssetServer 自己实现了，没用 Capacitor 那套假的）。
 */
export async function fetchWavPeaks(
  url: string,
  buckets: number,
  maxSeconds = 90,
): Promise<MediaPeaks | null> {
  if (buckets <= 0) return null;

  // 头最多 256KB：fmt + data 的定位信息都在最前面
  const head = await fetchRange(url, 0, 256 * 1024 - 1);
  if (!head) return null;
  const header = parseWavHeader(head);
  if (!header) return null;

  const { format, channels, sampleRate, bits, dataStart } = header;
  const bytesPerSample = bits / 8;
  const frameSize = bytesPerSample * channels;
  if (!Number.isFinite(frameSize) || frameSize <= 0) return null;

  const totalFrames = Math.floor(header.dataLen / frameSize);
  if (totalFrames <= 0) return null;

  const framesWanted = Math.min(totalFrames, Math.floor(maxSeconds * sampleRate));
  const bytesWanted = framesWanted * frameSize;

  const min = new Float32Array(buckets).fill(1);
  const max = new Float32Array(buckets).fill(-1);
  const stepFrames = Math.max(1, Math.floor(framesWanted / (buckets * 160)));
  const CHUNK = 1 << 20;

  for (let offset = 0; offset < bytesWanted; offset += CHUNK) {
    const end = Math.min(bytesWanted, offset + CHUNK) - 1;
    const chunk = await fetchRange(url, dataStart + offset, dataStart + end);
    if (!chunk || chunk.length < frameSize) break;
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const baseFrame = Math.floor(offset / frameSize);
    const framesHere = Math.floor(chunk.length / frameSize);
    for (let frame = 0; frame < framesHere; frame += stepFrames) {
      const frameIndex = baseFrame + frame;
      const bucket = Math.min(buckets - 1, Math.floor((frameIndex / framesWanted) * buckets));
      for (let ch = 0; ch < channels; ch++) {
        const value = readSampleAt(view, frame * frameSize + ch * bytesPerSample, format, bits);
        if (value < min[bucket]) min[bucket] = value;
        if (value > max[bucket]) max[bucket] = value;
      }
    }
  }

  for (let i = 0; i < buckets; i++) {
    if (min[i] > max[i]) { min[i] = 0; max[i] = 0; }
  }

  return {
    min,
    max,
    duration: totalFrames / sampleRate,
    sampleRate,
    channels,
    exact: false,
  };
}

/**
 * 用 Web Audio 解码取包络，给 mp3 / m4a / flac 这类没有裸 PCM 的格式用。
 * 只该在小文件上调用（整份解码的内存是"秒数 × 48000 × 声道 × 4 字节"）。
 */
export async function decodePeaks(url: string, buckets: number): Promise<MediaPeaks | null> {
  const Ctx = window.AudioContext
    || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx || buckets <= 0) return null;
  let ctx: AudioContext | null = null;
  try {
    ctx = new Ctx();
    const response = await fetch(url);
    const buffer = await response.arrayBuffer();
    const audio = await ctx.decodeAudioData(buffer);
    const data = audio.getChannelData(0);
    const min = new Float32Array(buckets).fill(1);
    const max = new Float32Array(buckets).fill(-1);
    const per = data.length / buckets;
    const step = Math.max(1, Math.floor(per / 160));
    for (let bucket = 0; bucket < buckets; bucket++) {
      const from = Math.floor(bucket * per);
      const to = Math.min(data.length, Math.floor((bucket + 1) * per));
      let lo = 1;
      let hi = -1;
      for (let i = from; i < to; i += step) {
        const value = data[i];
        if (value < lo) lo = value;
        if (value > hi) hi = value;
      }
      if (lo > hi) { lo = 0; hi = 0; }
      min[bucket] = Math.max(-1, lo);
      max[bucket] = Math.min(1, hi);
    }
    return {
      min,
      max,
      duration: audio.duration,
      sampleRate: audio.sampleRate,
      channels: audio.numberOfChannels,
      exact: true,
    };
  } catch {
    return null;
  } finally {
    if (ctx) void ctx.close().catch(() => undefined);
  }
}

/** 秒 → 3:07 / 1:02:03 */
export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
