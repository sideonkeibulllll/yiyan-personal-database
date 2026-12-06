/**
 * MP3 编码（v5.10.0）
 *
 * 引擎出浮点干声 → LAME(WASM) 编 MP3。压缩对上层完全透明：
 * 调用方只拿到一段 mp3 字节，不再接触 wav 中间态。
 *
 * 为什么用 wasm 版 LAME 而不是纯 JS 的 lamejs：
 * 同一首 57.9s 曲子 96k 实测 —— wasm 744ms（78x 实时），纯 JS 3916ms（15x 实时）；
 * 240 秒的曲子差出十几秒，够用户怀疑「是不是卡死了」。另外 lamejs 1.2.1
 * 在 ESM 下会直接抛 `MPEGMode is not defined`，只有修复分叉能用，不值得为此赌。
 *
 * 代价是包体：改包把 wasm 内联进 index.mjs（约 780KB）。所以这里全部走
 * 动态 import —— 只有真的渲染音乐时才加载，不进首屏、不影响别的页面。
 */

export type Mp3Bitrate = 96 | 128 | 192;

type EncoderModule = typeof import('wasm-media-encoders');

let modulePromise: Promise<EncoderModule> | null = null;

function loadModule(): Promise<EncoderModule> {
  if (!modulePromise) {
    modulePromise = import('wasm-media-encoders').catch(err => {
      modulePromise = null;
      throw err;
    });
  }
  return modulePromise;
}

/** 单次喂给编码器的帧数：4096 帧 ≈ 93ms，够大也不至于一次性压住内存 */
const BLOCK_FRAMES = 4096;

/**
 * 浮点干声 → MP3。
 * @param left/right 等长的左右声道（-1..1）
 * @param sampleRate 采样率，必须是 LAME 支持的值（这里固定 44100）
 * @param bitrate 96 迭代试听 / 128 交付 / 192 需要更厚的时候
 */
export async function encodeMp3(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  bitrate: Mp3Bitrate,
): Promise<Uint8Array> {
  const len = Math.min(left.length, right.length);
  if (len <= 0) return new Uint8Array(0);

  const mod = await loadModule();
  const encoder = await mod.createMp3Encoder();
  encoder.configure({ channels: 2, sampleRate, bitrate });

  const parts: Uint8Array[] = [];
  let total = 0;
  /** 编码器每次返回的是同一块内部缓冲区的视图，必须立刻拷走，否则后面全被覆盖 */
  const keep = (chunk: Uint8Array) => {
    if (!chunk.length) return;
    parts.push(chunk.slice());
    total += chunk.length;
  };

  for (let i = 0; i < len; i += BLOCK_FRAMES) {
    const end = Math.min(i + BLOCK_FRAMES, len);
    keep(encoder.encode([left.subarray(i, end), right.subarray(i, end)]));
  }
  keep(encoder.finalize());

  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * MP3 合法性粗检：在文件开头找一个帧同步字（0xFF 0xEx/0xFx）。
 * 不直接看第 0 字节 —— LAME 有时会在最前面写 ID3 / LAME 标记。
 */
export function looksLikeMp3(bytes: Uint8Array): boolean {
  if (bytes.length < 1024) return false;
  const limit = Math.min(2048, bytes.length - 1);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0) return true;
  }
  return false;
}
