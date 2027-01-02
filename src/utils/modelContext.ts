/**
 * 模型上下文预算表（v5.6.0）
 *
 * 额度面板要显示「上下文占用 %」，分母必须是**当前通道真实的窗口大小**，
 * 不能拍一个固定值。数据来源：TRAE 客户端 model_list_map（实测 2026-12-05）。
 *
 * TRAE 按「agent 通道」给同一个模型分配不同配额，我们走的是 solo_agent_lite：
 * - DeepSeek-V4.1-Flash / GLM-5.3 / Kimi-K3 … → 1M 窗口，prompt 上限 936K，输出 64K
 * - 回退通道 solo_work_lite → 200K 窗口，prompt 上限 168K，输出 32K
 *
 * 其它 OpenAI 兼容的第三方（硅基流动、直连 DeepSeek 等）各家窗口不同且拿不到
 * 权威值，这里给保守默认值，UI 上要标「估算」。
 */

export interface ContextBudget {
  /** 上下文窗口（tokens） */
  window: number;
  /** 单次请求允许的最大输入（tokens）—— 额度百分比按这个算最诚实 */
  promptMax: number;
  /** 单次输出上限 */
  outputMax: number;
  /** 数值是估算的（第三方/未知模型） */
  estimated: boolean;
}

/** TRAE 托管模型在 solo_agent_lite 通道下的配额（1M 档） */
const TRAE_AGENT_LITE: Record<string, ContextBudget> = {
  'DeepSeek-V4.1-Flash': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'DeepSeek-V4-Pro': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'GLM-5.3': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'GLM-5.3-Flash': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'GLM-5.3-FlashX': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'Kimi-K3': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'Kimi-K3.2-Flash': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'Kimi-K3.1-Pro': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'MiMo-V2.6-Flash': { window: 981_504, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'MiMo-V2.6-Pro': { window: 981_504, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'MiniMax-M3': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'MiniMax-M3.1-Flash': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'MiniMax-M4': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'Qwen3.8-Max': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  // v6.3.0：Flash 与 Max 同组（配置表快照），额度按同档计；万一落到 work_lite，
  // 请求会 4001 自愈换通道，这里的百分比误差只影响展示，不影响功能。
  'Qwen3.8-Flash': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  // 2027-01-02 新增：目录 context_window_tokens dev/max 均 1M（Seed-2.2-Turbo dev 256K / max 1M，
  // 任务通道走 Max 档窗口，按 1M 计）；Seed-Code 目录只剩 256K，按 256K 记。
  'Seed-2.2-Turbo': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'Coze-2.2-Turbo': { window: 1_000_000, promptMax: 936_000, outputMax: 64_000, estimated: false },
  'Seed-Code': { window: 256_000, promptMax: 200_000, outputMax: 32_000, estimated: false },
};

/** 只能走 solo_work_lite 的模型（200K 档） */
const TRAE_WORK_LITE: Record<string, ContextBudget> = {
  'GLM-5.2': { window: 200_000, promptMax: 168_000, outputMax: 32_000, estimated: false },
};

/** 未知模型 / 第三方通道的保守默认 */
const FALLBACK: ContextBudget = {
  window: 128_000,
  promptMax: 100_000,
  outputMax: 8_192,
  estimated: true,
};

/** 未知 TRAE 模型：按 solo_work_lite 的保守配额（200K / 168K） */
const TRAE_UNKNOWN: ContextBudget = { window: 200_000, promptMax: 168_000, outputMax: 32_000, estimated: true };

/**
 * 取当前模型/通道的上下文预算。
 *
 * @param providerId 提供商 id（`trae` 走专用表，其它给默认）
 * @param model UI 展示名或模型 id
 */
export function getContextBudget(providerId: string, model: string): ContextBudget {
  if (providerId === 'trae') {
    const name = model.includes('__') ? model.split('__')[0]! : model;
    return TRAE_AGENT_LITE[name] ?? TRAE_WORK_LITE[name] ?? TRAE_UNKNOWN;
  }
  return FALLBACK;
}

/**
 * 粗略 token 估算（没有 tokenizer 时的兜底）。
 *
 * 经验系数：中日韩字符 ≈ 1 token/字；拉丁字符 ≈ 0.3 token/字符；
 * JSON/代码里的符号偏多，字符串本身按同规则算已够用。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other * 0.3);
}
