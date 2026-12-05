/**
 * 云端音乐渲染客户端
 *
 * 把作品里的 score.json 发给渲染站，拿回 wav 存回作品。
 * 配置（地址 / token / 自动渲染）存在 localStorage，token 只在请求头里出现。
 */
import { readWorkText, writeWorkText, writeWorkBinary } from './workLibrary';
import { bytesToBase64 } from './traeImage';

const CONFIG_KEY = 'yiyan_music_render_v1';

export interface MusicRenderConfig {
  /** 渲染站地址，例如 https://yf-music.traesite.cn */
  url: string;
  /** 访问令牌（X-Render-Token） */
  token: string;
  /** 写入 score.json 后是否自动渲染 */
  auto: boolean;
}

export interface MusicRenderResult {
  ok: boolean;
  bytes?: number;
  durationSec?: number;
  error?: string;
}

const DEFAULT_CONFIG: MusicRenderConfig = {
  url: 'https://yf-music.traesite.cn',
  token: '',
  auto: true,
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
      auto: parsed.auto !== false,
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

/** 输出文件与乐谱同目录：music/score.json → music/render.wav */
function outputPaths(scorePath: string): { wav: string; meta: string } {
  const parts = scorePath.split('/');
  parts.pop();
  const dir = parts.join('/');
  return {
    wav: dir ? `${dir}/render.wav` : 'render.wav',
    meta: dir ? `${dir}/render.json` : 'render.json',
  };
}

/**
 * 渲染一个作品里的乐谱
 *
 * @param work 作品名
 * @param scorePath 乐谱相对路径，默认 score.json
 */
export async function renderWorkScore(
  work: string,
  scorePath = 'score.json',
): Promise<MusicRenderResult> {
  const cfg = loadMusicRenderConfig();
  const url = normalizeUrl(cfg.url);
  const out = outputPaths(scorePath);

  const fail = async (message: string): Promise<MusicRenderResult> => {
    try {
      await writeWorkText(
        work,
        out.meta,
        `${JSON.stringify({ status: 'error', error: message, at: Date.now(), score: scorePath }, null, 2)}\n`,
        { reason: 'system' },
      );
    } catch {
      /* 状态写不进去也要把错误抛给调用方 */
    }
    return { ok: false, error: message };
  };

  if (!url) return fail('未配置渲染站地址');
  if (!cfg.token) return fail('未配置访问令牌');

  const file = await readWorkText(work, scorePath);
  if (!file) return fail(`找不到 ${scorePath}`);
  try {
    JSON.parse(file.text);
  } catch (err) {
    return fail(`乐谱 JSON 解析失败：${err instanceof Error ? err.message : '格式错误'}`);
  }

  try {
    const res = await fetch(`${url}/api/render`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Render-Token': cfg.token,
      },
      body: file.text,
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data && data.error) detail = data.error;
      } catch {
        /* 非 JSON 错误体 */
      }
      return fail(detail);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length < 44) return fail('返回的音频为空');
    await writeWorkBinary(work, out.wav, bytesToBase64(bytes));
    const durationSec = Number(res.headers.get('X-Audio-Seconds') || 0);
    await writeWorkText(
      work,
      out.meta,
      `${JSON.stringify(
        {
          status: 'ok',
          score: scorePath,
          audio: out.wav,
          bytes: bytes.length,
          durationSec,
          renderedAt: Date.now(),
        },
        null,
        2,
      )}\n`,
      { reason: 'system' },
    );
    return { ok: true, bytes: bytes.length, durationSec };
  } catch (err) {
    return fail(err instanceof Error ? err.message : '渲染请求失败');
  }
}
