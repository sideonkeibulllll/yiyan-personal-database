/**
 * KWM 解密核心（v7.2.0）
 *
 * 波点音乐 / 酷我音乐的 `.kwm` 容器：固定 0x400 字节头 + 32 字节循环 XOR 加密的音频流。
 *   - 头 0x00..0x10：魔数 `yeelion-kuwo-tme` 或 `yeelion-kuwo\0\0\0\0`
 *   - 头 0x18..0x20：8 字节小端资源 ID → 十进制串 → 补/截成 32 位
 *   - 头 0x30..0x38：`<码率数字><音频后缀>`（本样本是 `flac`）
 *   - 掩码 mask[i] = 预置串[i] ^ 密钥串[i]，音频第 n 字节 ^= mask[n & 0x1F]
 *
 * 本文件**不依赖任何 DOM / Capacitor**，方便 Node 单测与复用。
 * 算法已用真实样本做过逐字节比对（解出的 FLAC 与参考文件完全一致）。
 */

/** 容器头长度（固定 1 KiB） */
export const KWM_HEADER_SIZE = 0x400;

/** 预置掩码串（32 字节，与密钥串等长异或） */
export const KWM_KEY_PREDEFINED = 'MoOtOiTvINGwd2E6n0E1i7L5t2IoOoNk';

/** 掩码长度 */
const MASK_LEN = 32;

/** 分块解密时每块字节数（3 MiB：既是 32 的倍数，也是 3 的倍数，方便后续 base64 分块写） */
const DECRYPT_CHUNK_BYTES = 3 * 1024 * 1024;

/** 错误码：界面按码给用户翻译成能看懂的话 */
export type KwmErrorCode =
  | 'TOO_SMALL'
  | 'BAD_MAGIC'
  | 'BAD_HEADER'
  | 'NO_AUDIO'
  | 'BAD_OUTPUT'
  | 'ABORTED';

export class KwmError extends Error {
  readonly code: KwmErrorCode;
  constructor(code: KwmErrorCode, message: string) {
    super(message);
    this.name = 'KwmError';
    this.code = code;
  }
}

/** 解析出的容器头信息 */
export interface KwmHeaderInfo {
  /** 资源 ID（十进制串，与文件名末尾数字对应） */
  resourceId: string;
  /** 头部声明的原始格式（小写，如 flac / mp3；识别不了时为空串） */
  format: string;
  /** 头部声明的码率（解析不到为 0） */
  bitrate: number;
  /** 32 字节 XOR 掩码 */
  mask: Uint8Array;
}

const MAGIC_PRIMARY = 'yeelion-kuwo-tme';
const MAGIC_LEGACY = 'yeelion-kuwo\u0000\u0000\u0000\u0000';

function bytesToLatin1(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

/**
 * 由 8 字节密钥（头 0x18..0x20）生成 32 字节掩码。
 * 密钥按小端 u64 读成十进制串；不足 32 位就循环自补，超了截断。
 */
export function buildKwmMask(keyBytes: Uint8Array): Uint8Array {
  if (keyBytes.length < 8) throw new KwmError('BAD_HEADER', 'KWM 头部密钥缺失');
  let keyInt = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    keyInt = (keyInt << 8n) | BigInt(keyBytes[i]);
  }
  const raw = keyInt.toString(10);
  let keyStr = raw;
  if (keyStr.length === 0) keyStr = '';
  if (keyStr.length > 0) {
    while (keyStr.length < MASK_LEN) keyStr += keyStr;
    keyStr = keyStr.slice(0, MASK_LEN);
  }
  const mask = new Uint8Array(MASK_LEN);
  for (let i = 0; i < MASK_LEN; i += 1) {
    const k = keyStr.length > 0 ? keyStr.charCodeAt(i) : 0;
    mask[i] = KWM_KEY_PREDEFINED.charCodeAt(i) ^ k;
  }
  return mask;
}

/** 解析 0x30..0x38 的「码率 + 后缀」字段 */
function parseBitrateAndExt(field: Uint8Array): { bitrate: number; format: string } {
  let text = '';
  for (let i = 0; i < field.length; i += 1) {
    if (field[i] === 0) break;
    text += String.fromCharCode(field[i]);
  }
  text = text.trim();
  let sep = 0;
  while (sep < text.length && text.charCodeAt(sep) >= 48 && text.charCodeAt(sep) <= 57) sep += 1;
  const bitrate = sep > 0 ? Number.parseInt(text.slice(0, sep), 10) || 0 : 0;
  const format = text.slice(sep).toLowerCase().replace(/^\./, '');
  return { bitrate, format };
}

/**
 * 校验并解析 KWM 头部（至少 0x400 字节）。
 * 不是 KWM、或头部不完整，一律抛 KwmError。
 */
export function parseKwmHeader(header: Uint8Array): KwmHeaderInfo {
  if (header.length < KWM_HEADER_SIZE) {
    throw new KwmError('TOO_SMALL', '文件太小，不像是 KWM 音频');
  }
  const magic = bytesToLatin1(header.subarray(0, 16));
  if (magic !== MAGIC_PRIMARY && magic !== MAGIC_LEGACY) {
    throw new KwmError('BAD_MAGIC', '文件头不是 KWM 魔数（可能不是波点/酷我下载的加密文件）');
  }
  const keyBytes = header.subarray(0x18, 0x20);
  const mask = buildKwmMask(keyBytes);
  let resourceId = '0';
  let idInt = 0n;
  for (let i = 7; i >= 0; i -= 1) idInt = (idInt << 8n) | BigInt(keyBytes[i]);
  resourceId = idInt.toString(10);
  const { bitrate, format } = parseBitrateAndExt(header.subarray(0x30, 0x38));
  return { resourceId, format, bitrate, mask };
}

/**
 * 就地解密一段音频数据（跳过 0x400 头之后的部分）。
 * @param data    待解密字节（会被原地修改并返回）
 * @param mask    buildKwmMask 的结果
 * @param offset  这段数据在**音频区**里的起始偏移（从 0 开始，不含头部）
 */
export function decryptKwmChunk(data: Uint8Array, mask: Uint8Array, offset: number): Uint8Array {
  const start = offset & (MASK_LEN - 1);
  for (let i = 0; i < data.length; i += 1) {
    data[i] ^= mask[(start + i) & (MASK_LEN - 1)];
  }
  return data;
}

/** 根据解出内容的前几个字节粗判真实音频格式（用于二次校验） */
export function sniffAudioFormat(head: Uint8Array): 'flac' | 'mp3' | 'ogg' | 'wav' | '' {
  if (head.length >= 4) {
    const s = bytesToLatin1(head.subarray(0, 4));
    if (s === 'fLaC') return 'flac';
    if (s === 'OggS') return 'ogg';
    if (s === 'RIFF') return 'wav';
  }
  if (head.length >= 3 && bytesToLatin1(head.subarray(0, 3)) === 'ID3') return 'mp3';
  // MP3 帧同步字：11 个 1
  for (let i = 0; i < Math.min(head.length - 1, 2048); i += 1) {
    if (head[i] === 0xff && (head[i + 1] & 0xe0) === 0xe0) return 'mp3';
  }
  return '';
}

/** 解密结果 */
export interface DecryptKwmResult {
  /** 解出的音频 Blob（含原格式真实内容） */
  blob: Blob;
  /** 容器声明的格式（小写） */
  declaredFormat: string;
  /** 由内容嗅探出的真实格式（更可信） */
  sniffedFormat: ReturnType<typeof sniffAudioFormat>;
  /** 资源 ID */
  resourceId: string;
  /** 原始文件大小 */
  sourceSize: number;
  /** 解出音频字节数 */
  audioSize: number;
}

/** 读取 Blob 前 n 字节 */
async function readSlice(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  const buf = await blob.slice(start, end).arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * 流式解密一个 KWM Blob：按 3 MiB 分块读取 + XOR，不把整份文件拷成一个大 buffer。
 * @param onProgress 0..1 进度回调（可选；按字节进度）
 * @param signal     中止信号（可选；每块之间检查）
 */
export async function decryptKwmBlob(
  file: Blob,
  options: {
    onProgress?: (ratio: number) => void;
    signal?: { aborted: boolean };
  } = {},
): Promise<DecryptKwmResult> {
  const { onProgress, signal } = options;
  if (file.size < KWM_HEADER_SIZE + 4) {
    throw new KwmError('TOO_SMALL', '文件太小，不像是 KWM 音频');
  }
  const header = await readSlice(file, 0, KWM_HEADER_SIZE);
  const info = parseKwmHeader(header);

  const audioSize = file.size - KWM_HEADER_SIZE;
  if (audioSize <= 0) throw new KwmError('NO_AUDIO', 'KWM 里没有音频数据');

  const parts: Uint8Array[] = [];
  let done = 0;

  while (done < audioSize) {
    if (signal?.aborted) throw new KwmError('ABORTED', '已取消');
    const end = Math.min(done + DECRYPT_CHUNK_BYTES, audioSize);
    const bytes = await readSlice(file, KWM_HEADER_SIZE + done, KWM_HEADER_SIZE + end);
    decryptKwmChunk(bytes, info.mask, done);
    parts.push(bytes);
    done = end;
    onProgress?.(done / audioSize);
  }

  // 二次校验：解出来的开头必须像某种音频，否则说明密钥/格式对不上
  const sniffed = sniffAudioFormat(parts[0].subarray(0, 4096));
  if (!sniffed) {
    throw new KwmError('BAD_OUTPUT', '解出来的内容不是可识别的音频（文件可能损坏）');
  }

  const mime = sniffed === 'flac' ? 'audio/flac'
    : sniffed === 'mp3' ? 'audio/mpeg'
    : sniffed === 'ogg' ? 'audio/ogg'
    : sniffed === 'wav' ? 'audio/wav'
    : 'application/octet-stream';

  return {
    blob: new Blob(parts as BlobPart[], { type: mime }),
    declaredFormat: info.format,
    sniffedFormat: sniffed,
    resourceId: info.resourceId,
    sourceSize: file.size,
    audioSize,
  };
}
