/**
 * 主题色面板（v5.1.0，v5.2.0 加配色强度）
 *
 * 四块：
 * 1. 一张"预览"——不是色块，是把这个库的一角按当前主题渲染出来（标题、灰字、按钮、进度）
 * 2. 八个预设——每个只给一个主色圆点和一句情绪，选中即生效，没有"保存"
 * 3. 配色强度——同一支颜色，三档铺法：温柔 / 浸润 / 浓染
 * 4. 自定义——取一个色，深浅五档由系统推导；推导规则写在一行小字里，让人敢用
 */
import { useState } from 'react';
import { useSettingsStore } from '@/stores/settingsStore';
import {
  THEME_PRESETS,
  THEME_STRENGTHS,
  normalizeStrength,
  presetFromCustom,
  resolvePreset,
} from '@/services/themeService';
import './ThemePanel.css';

export function ThemePanel() {
  const theme = useSettingsStore(s => s.settings.theme);
  const updateTheme = useSettingsStore(s => s.updateTheme);
  const current = resolvePreset(theme);
  const [customHex, setCustomHex] = useState(theme.customAccent || '#8fb8ff');

  const isCustom = theme.preset === 'custom';
  const strength = normalizeStrength(theme.strength);
  const strengthNow = THEME_STRENGTHS.find(s => s.id === strength) ?? THEME_STRENGTHS[0];

  return (
    <div className="theme-panel">
      {/* === 预览：拿真实变量渲染一小块库 === */}
      <div className="theme-preview">
        <div className="tp-preview-head">
          <span className="tp-preview-eyebrow">预览</span>
          <span className="tp-preview-name">{current.name} · {strengthNow.name}</span>
        </div>

        <div className="tp-preview-card">
          <p className="tp-preview-title">今天想到一句话</p>
          <p className="tp-preview-text">
            记忆不是存档，是随时能被重新点亮的东西。
          </p>
          <div className="tp-preview-row">
            <span className="tp-preview-btn">记录</span>
            <span className="tp-preview-chip">#灵感</span>
            <span className="tp-preview-meta">11月26日</span>
          </div>
          <div className="tp-preview-bar"><i /></div>
        </div>
      </div>

      {/* === 预设 === */}
      <div className="tp-section">
        <div className="tp-section-head">
          <span className="tp-section-title">预设</span>
          <span className="tp-section-hint">点一下当场换，不满意再点回来</span>
        </div>

        <div className="tp-grid">
          {THEME_PRESETS.map(p => {
            const on = !isCustom && theme.preset === p.id;
            return (
              <button
                key={p.id}
                type="button"
                className={`tp-preset${on ? ' is-on' : ''}`}
                aria-pressed={on}
                onClick={() => updateTheme({ preset: p.id })}
                style={{ background: p.bg }}
              >
                <span className="tp-dot" style={{ background: p.accent }} />
                <span className="tp-preset-text">
                  <span className="tp-preset-name">{p.name}</span>
                  <span className="tp-preset-mood">{p.mood}</span>
                </span>
                <span className="tp-preset-check" style={{ background: p.accent }} />
              </button>
            );
          })}
        </div>
      </div>

      {/* === 配色强度：同一支颜色，三档铺法 === */}
      <div className="tp-section">
        <div className="tp-section-head">
          <span className="tp-section-title">配色强度</span>
          <span className="tp-section-hint">同一支颜色，三档铺法</span>
        </div>

        <div className="tp-strength" role="group" aria-label="配色强度">
          {THEME_STRENGTHS.map(s => {
            const on = strength === s.id;
            return (
              <button
                key={s.id}
                type="button"
                className={`tp-strength-btn${on ? ' is-on' : ''}`}
                aria-pressed={on}
                onClick={() => updateTheme({ strength: s.id })}
              >
                {s.name}
              </button>
            );
          })}
        </div>

        <p className="tp-strength-note">{strengthNow.mood}</p>
      </div>

      {/* === 自定义 === */}
      <div className="tp-section">
        <div className="tp-section-head">
          <span className="tp-section-title">自定义</span>
          <span className="tp-section-hint">选一个色就够了，深浅由系统推</span>
        </div>

        <div className={`tp-custom${isCustom ? ' is-on' : ''}`}>
          <label className="tp-color-wrap" aria-label="选择主色">
            <input
              type="color"
              className="tp-color-input"
              value={customHex}
              onChange={e => {
                const v = e.target.value;
                setCustomHex(v);
                updateTheme({ preset: 'custom', customAccent: v });
              }}
            />
            <span className="tp-color-swatch" style={{ background: customHex }} />
          </label>

          <div className="tp-custom-body">
            <p className="tp-custom-title">我的颜色</p>
            <p className="tp-custom-hint">
              底色、灰字、按钮上的字都会跟着它推导；完成绿、警告黄、错误红保持不变。
            </p>
            <div className="tp-custom-ramp">
              {(() => {
                const p = presetFromCustom(customHex);
                return [p.accent, p.text, p.bg, p.glowA].map((c, i) => (
                  <span key={i} className="tp-ramp-cell" style={{ background: c }} />
                ));
              })()}
            </div>
          </div>
        </div>
      </div>

      <p className="tp-foot">
        主题只改"光"和"色温"，不改字号、间距和位置。强度决定主色铺多少 ——
        温柔只染动作，浓染连底栏都上色。换完还是同一个库，肌肉记忆不会丢。
      </p>
    </div>
  );
}
