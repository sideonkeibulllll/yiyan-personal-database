/**
 * 模型能力判别（v7.0.0：从「看常数」改成「看实测」）
 *
 * 旧版的问题（主人原话：近乎智障的判断方式）：
 *  拿一张**名字白名单**给模型判罪 —— qwen3.8-flash 不在名单里，就永远是
 *  「这个模型不接受图片输入」，哪怕官方文档写着支持图片/视频。
 *  每次改名单都要发版，等于用常数假装事实。
 *
 * 现在的口径：
 *  1. **优先看实测**：真的发过一次、对方收了/拒了，结果记进本地探测表
 *     （settings 之外用 localStorage，属于「这台机器上的行为记忆」，不是用户配置）
 *  2. **其次看用户手动勾选**（settings.ai.visionModels，主人说了算）
 *  3. 最后才用名字启发式 —— 只当「不知道」时的软提示，**不再当判决**
 *  4. 不知道 ≠ 禁止：调用方拿到 unknown 时照常发送，失败了由发送层降级重发
 *
 * 事实依据（旧注释保留，仍有效）：
 *  - DeepSeek：V4.1-Flash 支持图像理解；Pro 系列明确「不支持」
 *  - TRAE（SOLO）：image_url 块可识别；video_url 会被静默丢弃（实测 2026-12-10）
 *  - 智谱免费池（`__glm_smart__`）：池内是文本模型
 */
import type { AIProviderId } from '@/types';

/** 模型名命中任一子串即「猜测」支持图像输入（小写比对，仅作提示） */
const VISION_NAME_PATTERNS = [
  'vision',
  'vl',
  'gpt-4o',
  'gpt-4.1',
  'gpt-5',
  'gemini',
  'claude-3',
  'claude-4',
  'claude-sonnet',
  'claude-opus',
  'glm-4v',
  'glm-4.5v',
  'glm-5v',
  'doubao-vision',
  'internvl',
  'llava',
  'pixtral',
  'molmo',
];

/**
 * 一次实测结论（v7.0.0）。
 *
 * 全部字段都是可选的：只记「已知的那部分」，没测过就留空。
 * 这是**事实缓存**，不是配置 —— 所以放 localStorage，不进 settings、不随备份走。
 */
export interface ModelProbe {
  /** 图片：true = 实测被接收，false = 实测被拒（参数错误/通道丢弃） */
  image?: boolean;
  /** 视频：true = 实测被接收，false = 实测被丢（SOLO 的 video_url 就是这种） */
  video?: boolean;
  /** TRAE 走通的那条通道（solo_agent_lite / solo_work_lite…），下次直接用 */
  channel?: string;
  /** TRAE 该模型不吃 reasoning_effort（发过去就 4001），下次别再带 */
  noThink?: boolean;
  /** 最近一次更新时间（毫秒） */
  at: number;
}

/** 探测表的 localStorage 键 */
const PROBE_KEY = 'yiyan_model_probe_v1';

/** 能力三态：知道能 / 知道不能 / 不知道（不知道就照发，别拦） */
export type Capability = 'yes' | 'no' | 'unknown';

/** 手动覆盖表的键：`providerId::model`（与 chat 页模型下拉的复合键同构） */
export function visionKey(providerId: AIProviderId | string | null | undefined, model: string): string {
  return `${providerId ?? ''}::${model}`;
}

/** 兼容旧名（settings 面板与备份逻辑都在用） */
export const probeKey = visionKey;

/** 读整张探测表（读不出来就当空表，绝不抛） */
function loadProbes(): Record<string, ModelProbe> {
  try {
    const raw = localStorage.getItem(PROBE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return {};
    return parsed as Record<string, ModelProbe>;
  } catch {
    return {};
  }
}

/** 写整张表（失败静默：行为记忆丢了不影响功能） */
function saveProbes(probes: Record<string, ModelProbe>): void {
  try {
    localStorage.setItem(PROBE_KEY, JSON.stringify(probes));
  } catch {
    /* 配额满 / 隐私模式 → 忽略 */
  }
}

/** 读某个模型的实测结论（无则 undefined） */
export function getProbe(
  providerId: AIProviderId | string | null | undefined,
  model: string,
): ModelProbe | undefined {
  const key = visionKey(providerId, model);
  return loadProbes()[key];
}

/**
 * 记一条实测结论（合并写入）。
 *
 * 只覆盖传进来的字段，其余保留 —— 例如这次学到「图片能收」，
 * 不该把上次学到的「视频会被丢」抹掉。
 */
export function recordProbe(
  providerId: AIProviderId | string | null | undefined,
  model: string,
  patch: Omit<Partial<ModelProbe>, 'at'> & { at?: number },
): void {
  const name = (model || '').trim();
  if (name.length === 0) return;
  const key = visionKey(providerId, model);
  const probes = loadProbes();
  const prev = probes[key] ?? { at: 0 };
  probes[key] = { ...prev, ...patch, at: patch.at ?? Date.now() };
  saveProbes(probes);
}

/** 清空探测表（设置页「重新探测模型能力」用） */
export function clearProbes(): void {
  try {
    localStorage.removeItem(PROBE_KEY);
  } catch {
    /* 忽略 */
  }
}

/** 名字启发式：只能回答「像不像」，不能当判决 */
function guessVisionByName(
  providerId: AIProviderId | string | null,
  name: string,
): Capability {
  // 智能 GLM 免费池：池内均为文本模型（连手动覆盖都不放行，避免误判）
  if (name === '__glm_smart__') return 'no';

  // DeepSeek 血统：不限提供商。第三方的 deepseek-xxx-flash / v4.1-flash 也认
  if (name.includes('deepseek') && (name.includes('flash') || name.includes('vision'))) return 'yes';
  if (providerId === 'deepseek') {
    if (name.includes('pro')) return 'no';
    return name.includes('flash') || name.includes('vision') ? 'yes' : 'unknown';
  }
  // TRAE 走自定义 SOLO 协议：没测过之前不表态（旧版直接判否，正是主人吐槽的那条）
  if (providerId === 'trae') return 'unknown';
  if (VISION_NAME_PATTERNS.some(p => name.includes(p))) return 'yes';
  return 'unknown';
}

/**
 * 当前模型对图片的真实能力。
 *
 * 判定顺序：手动勾选 > 实测结果 > 名字启发式。
 * 注意启发式返回 unknown 时**不要拦截发送** —— 交给发送层实测。
 */
export function imageCapability(
  providerId: AIProviderId | string | null,
  model: string,
  overrides?: readonly string[],
): Capability {
  const name = (model || '').toLowerCase().trim();
  if (!name) return 'no';

  if (Array.isArray(overrides) && overrides.includes(visionKey(providerId, model))) return 'yes';

  const probe = getProbe(providerId, model);
  if (probe?.image === true) return 'yes';
  if (probe?.image === false) return 'no';

  return guessVisionByName(providerId, name);
}

/** 当前模型对视频的真实能力（同一条判定链） */
export function videoCapability(
  providerId: AIProviderId | string | null,
  model: string,
): Capability {
  const name = (model || '').toLowerCase().trim();
  if (!name) return 'no';
  const probe = getProbe(providerId, model);
  if (probe?.video === true) return 'yes';
  if (probe?.video === false) return 'no';
  // 没测过：所有提供商的 video_url 都可能是非标准字段，一律「不知道」
  return 'unknown';
}

/**
 * 当前模型是否支持图片输入。
 *
 * 兼容旧调用点：返回 true 表示「可以试着发」。
 * 只有**明确知道不能**（实测 false / 已知文本池）才返回 false。
 */
export function supportsVision(
  providerId: AIProviderId | string | null,
  model: string,
  overrides?: readonly string[],
): boolean {
  return imageCapability(providerId, model, overrides) !== 'no';
}

/** 给用户的解释文案（软拦截确认框里展示） */
export const VISION_UNSUPPORTED_HINT =
  '没测出这个模型能不能看图。可以继续发送试试——能收就照常回，收不了会自动改成纯文字重发一次，并把结果记下来，以后不再瞎猜。';
