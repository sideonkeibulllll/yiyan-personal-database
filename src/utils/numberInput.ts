/**
 * 数字输入框 —— 「提交时才归一化」工具（v5.0.2）
 *
 * 背景（主人实测报回来的坑）：
 * 以前校验塞在 onChange 里 —— 用户把 15 删空的瞬间 `parseInt('') || 7` 立刻
 * 把框填回 7，再敲 5 就变成 75。onChange 是用户的**中间态**（空串、单个数字、
 * 前导 0 都还不是最终值），任何时刻的即时纠正都是在抢方向盘。
 *
 * 现在的约定：
 * - 输入框用 `defaultValue`（非受控），打字过程交还浏览器，一个字都不纠正
 * - 只在 blur / 回车时调 commitNumberInput() 归一化：空/非法 → 回落原值，
 *   越界 → clamp，最后把结果回显到框里
 * - 回车要主动 blur：手机数字键盘点「完成」不保证触发 blur
 */

/**
 * 归一化输入框里的数字并回显。
 *
 * @param el       输入框元素（onBlur 里传 e.currentTarget）
 * @param fallback 空值 / 非法值时的回落（**传上一次的有效值**，不是默认值）
 * @param min      下限（含）
 * @param max      上限（含）
 * @param float    true = 允许小数（temperature 这类），默认整数
 * @returns 归一化后的数值（调用方据此决定是否写 store）
 */
export function commitNumberInput(
  el: HTMLInputElement,
  fallback: number,
  min?: number,
  max?: number,
  float = false,
): number {
  const raw = el.value.trim();
  const parsed = float ? parseFloat(raw) : parseInt(raw, 10);
  let v = Number.isFinite(parsed) ? parsed : fallback;
  if (min !== undefined) v = Math.max(min, v);
  if (max !== undefined) v = Math.min(max, v);
  // 回显归一化结果：用户删空后离开，框里要变回一个确定的数，而不是留白
  el.value = String(v);
  return v;
}

/** 回车即提交（等价于失焦），供 onKeyDown 直接绑定 */
export function blurOnEnter(e: { key: string; currentTarget: HTMLInputElement }): void {
  if (e.key === 'Enter') e.currentTarget.blur();
}
