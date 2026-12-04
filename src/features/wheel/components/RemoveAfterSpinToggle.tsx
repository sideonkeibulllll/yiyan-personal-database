/**
 * 「本轮不重复」勾选框
 *
 * 位于「选项管理」与「场景预设」之间。
 * 勾选后：这一轮里抽过的选项不再被抽中（盘上压暗），但**选项本身一直留在盘上**。
 * 全抽过了就自然开新一轮，盘面重新装满 —— 不需要手动把选项加回来。
 * 开关状态每个转盘独立记忆。
 */

interface RemoveAfterSpinToggleProps {
  checked: boolean;
  /** 旋转中禁用 */
  disabled?: boolean;
  /** 当前选项数量，用于显示提示 */
  optionCount: number;
  /** 本轮已经抽中过几个 */
  drawnCount: number;
  onChange: (checked: boolean) => void;
}

export function RemoveAfterSpinToggle({
  checked,
  disabled,
  optionCount,
  drawnCount,
  onChange,
}: RemoveAfterSpinToggleProps) {
  const tooFew = optionCount <= 1;
  const remaining = Math.max(0, optionCount - drawnCount);
  const exhausted = !tooFew && remaining === 0;

  return (
    <div className={`wheel-remove-toggle ${disabled ? 'disabled' : ''}`}>
      <label className="wheel-remove-label">
        <input
          type="checkbox"
          className="wheel-remove-checkbox"
          checked={checked}
          disabled={disabled}
          onChange={e => onChange(e.target.checked)}
        />
        <span className="wheel-remove-box" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="m3.5 8.5 3 3 6-7" />
          </svg>
        </span>
        <span className="wheel-remove-text">本轮不重复</span>
      </label>
      {checked && (
        <span className={`wheel-remove-hint ${exhausted ? 'warn' : ''}`}>
          {tooFew
            ? '至少需要 2 个选项才能转'
            : exhausted
              ? '这一轮抽完了，下一转自动重新装满'
              : `抽过的不再抽中，还剩 ${remaining} 个没抽`}
        </span>
      )}
    </div>
  );
}
