// WAV → MP3（渲染站侧，v2.6.0）
//
// 客户端只想要一个几百 KB 的文件，不想把 40MB 的 WAV 拉过网络。
// 所以服务端渲染完直接压：LAME 用 wasm 版，240 秒的曲子约 1 秒。
// 依赖是可选的：npm 装不上时 server.js 会退回发 WAV，客户端自己压。

const MP3_BITRATES = new Set([96, 128, 192]);

/** 16bit PCM WAV → 左右声道 Float32 */
export function wavToFloat(wav) {
  if (wav.length < 44) return null;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let offset = 12;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataStart = 44;
  let dataLen = Math.max(0, wav.length - 44);
  while (offset + 8 <= wav.length) {
    const id = String.fromCharCode(wav[offset], wav[offset + 1], wav[offset + 2], wav[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      channels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      bits = view.getUint16(offset + 22, true);
    } else if (id === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(size, Math.max(0, wav.length - dataStart));
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (bits !== 16 || (channels !== 1 && channels !== 2)) return null;

  const frames = Math.floor(dataLen / (2 * channels));
  if (frames <= 0) return null;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  let peak = 0;
  let clipping = 0;
  for (let i = 0; i < frames; i++) {
    const base = dataStart + i * 2 * channels;
    const l = view.getInt16(base, true) / 32768;
    const r = channels === 2 ? view.getInt16(base + 2, true) / 32768 : l;
    left[i] = l;
    right[i] = r;
    const a = l < 0 ? -l : l;
    const b = r < 0 ? -r : r;
    if (a > peak) peak = a;
    if (b > peak) peak = b;
    if (a >= 0.999) clipping++;
    if (b >= 0.999) clipping++;
  }
  return {
    left,
    right,
    sampleRate,
    peakDb: peak > 0 ? Number((20 * Math.log10(peak)).toFixed(1)) : -120,
    clipping,
  };
}

let modulePromise = null;

function loadEncoder() {
  if (!modulePromise) modulePromise = import('wasm-media-encoders');
  return modulePromise;
}

/**
 * @param wav 引擎输出的 16bit WAV
 * @param kbps 96 / 128 / 192
 * @returns { bytes, peakDb, clipping } 或 null（依赖缺失 / 参数不支持）
 */
export async function wavToMp3(wav, kbps) {
  const bitrate = MP3_BITRATES.has(Number(kbps)) ? Number(kbps) : 128;
  const pcm = wavToFloat(wav);
  if (!pcm) return null;

  const mod = await loadEncoder();
  const encoder = await mod.createMp3Encoder();
  encoder.configure({ channels: 2, sampleRate: pcm.sampleRate, bitrate });

  const BLOCK = 4096;
  const parts = [];
  let total = 0;
  // encode() 返回的是内部缓冲区的视图，必须拷走再攒
  const keep = chunk => {
    if (!chunk.length) return;
    parts.push(Uint8Array.from(chunk));
    total += chunk.length;
  };
  for (let i = 0; i < pcm.left.length; i += BLOCK) {
    const end = Math.min(i + BLOCK, pcm.left.length);
    keep(encoder.encode([pcm.left.subarray(i, end), pcm.right.subarray(i, end)]));
  }
  keep(encoder.finalize());

  const bytes = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return { bytes, peakDb: pcm.peakDb, clipping: pcm.clipping };
}
