/**
 * 云端音乐渲染客户端
 *
 * 只负责「把乐谱发给渲染站，拿回 WAV」；落盘、备份、状态交给 render_music 工具。
 * 配置（地址 / token）存在 localStorage，token 只在请求头里出现。
 */

const CONFIG_KEY = 'yiyan_music_render_v1';

export interface MusicRenderConfig {
  /** 渲染站地址，例如 https://yf-music.traesite.cn */
  url: string;
  /** 访问令牌（X-Render-Token） */
  token: string;
}

const DEFAULT_CONFIG: MusicRenderConfig = {
  url: 'https://yf-music.traesite.cn',
  token: '',
};

export function loadMusicRenderConfig(): MusicRenderConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<MusicRenderConfig> | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG };
    return {
      url: typeof parsed.url === 'string' && parsed.url ? parsed.url : DEFAULT_CONFIG.url,
      token: typeof parsed.token === 'string' ? parsed.token : '',
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveMusicRenderConfig(patch: Partial<MusicRenderConfig>): MusicRenderConfig {
  const next = { ...loadMusicRenderConfig(), ...patch };
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(next));
  } catch {
    /* 存不进去本次仍生效 */
  }
  return next;
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/** 测试渲染站连通性与 token */
export async function testMusicStation(
  config?: MusicRenderConfig,
): Promise<{ ok: boolean; version?: string; latencyMs?: number; error?: string }> {
  const cfg = config ?? loadMusicRenderConfig();
  const url = normalizeUrl(cfg.url);
  if (!url) return { ok: false, error: '未填写渲染站地址' };
  if (!cfg.token) return { ok: false, error: '未填写访问令牌' };
  const started = Date.now();
  try {
    const health = await fetch(`${url}/api/health`);
    if (!health.ok) return { ok: false, error: `健康检查失败（HTTP ${health.status}）` };
    const info = (await health.json()) as { version?: string };
    const probe = await fetch(`${url}/api/templates`, {
      headers: { 'X-Render-Token': cfg.token },
    });
    if (probe.status === 401) return { ok: false, error: '令牌无效' };
    if (!probe.ok) return { ok: false, error: `接口返回 HTTP ${probe.status}` };
    return { ok: true, version: info.version, latencyMs: Date.now() - started };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '连接失败' };
  }
}

/**
 * 只负责「把乐谱发给渲染站，拿回 WAV」。
 * 文件落盘/状态/备份交给 render_music 工具，避免这里再判断文件时序。
 */
export async function renderOnStation(score: unknown): Promise<{ wav: Uint8Array; duration: number }> {
  const cfg = loadMusicRenderConfig();
  const url = normalizeUrl(cfg.url);
  if (!url) throw new Error('未配置渲染站地址');
  if (!cfg.token) throw new Error('未配置访问令牌（设置 → 音乐渲染 → 令牌）');

  // 240 秒的曲子在慢机器上可能要渲染一会儿，但不能无限挂住 agent loop
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  let res: Response;
  try {
    res = await fetch(`${url}/api/render`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Render-Token': cfg.token,
      },
      body: JSON.stringify(score),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('渲染站 180 秒没有返回（超时）');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data && data.error) detail = data.error;
    } catch {
      /* 非 JSON 错误体 */
    }
    throw new Error(detail);
  }
  const wav = new Uint8Array(await res.arrayBuffer());
  if (wav.length < 44) throw new Error('渲染站返回的音频为空');
  const duration = Number(res.headers.get('X-Audio-Seconds') || 0);
  return { wav, duration };
}

/**
 * 云端渲染，直接要 MP3（v5.10.0）
 *
 * 服务端支持 `format=mp3` 就直接回压缩流；老版本渲染站（只会回 WAV）
 * 会在这里返回 null，由调用方决定「本地再压一遍」还是直接落 WAV。
 */
export async function renderOnStationMp3(
  score: unknown,
  bitrate: number,
): Promise<{ mp3: Uint8Array; duration: number; peakDb?: number; clipping?: number } | null> {
  const cfg = loadMusicRenderConfig();
  const url = normalizeUrl(cfg.url);
  if (!url) throw new Error('未配置渲染站地址');
  if (!cfg.token) throw new Error('未配置访问令牌（设置 → 音乐渲染 → 令牌）');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  let res: Response;
  try {
    res = await fetch(`${url}/api/render?format=mp3&kbps=${bitrate}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Render-Token': cfg.token,
      },
      body: JSON.stringify(score),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('渲染站 180 秒没有返回（超时）');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data && data.error) detail = data.error;
    } catch {
      /* 非 JSON 错误体 */
    }
    throw new Error(detail);
  }

  const type = (res.headers.get('Content-Type') || '').toLowerCase();
  const bytes = new Uint8Array(await res.arrayBuffer());
  const duration = Number(res.headers.get('X-Audio-Seconds') || 0);
  if (!type.includes('mpeg') && !type.includes('mp3')) return null;
  if (bytes.length < 1024) return null;

  // 峰值只有渲染站有（压完就量不出来了），有就带回来给自检用
  const peakHeader = res.headers.get('X-Peak-Db');
  const clipHeader = res.headers.get('X-Clipping');
  const peakDb = peakHeader === null ? undefined : Number(peakHeader);
  const clipping = clipHeader === null ? undefined : Number(clipHeader);
  return {
    mp3: bytes,
    duration,
    peakDb: Number.isFinite(peakDb as number) ? peakDb : undefined,
    clipping: Number.isFinite(clipping as number) ? clipping : undefined,
  };
}
