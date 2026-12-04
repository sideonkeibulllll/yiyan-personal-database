/**
 * 主题服务（v5.1.0）
 *
 * 一套主题不是"一个色号"，是六个角色：主色、两档浅色、底色色温、文字色温、两团光。
 * 用户只挑一个主色（或一套预设），其余的档位由这里推导 —— 保证对比度和层级永远成立。
 *
 * 推导规则（所有页面共用，不允许页面自己挑色）：
 *   · 面：底色往上按 2.5% / 4.8% / 7.8% / 11.5% 提亮，四级刚好够分层层级
 *   · 字：底与字的混合，66% / 44% / 28% 三档，永远是同色温的灰，不会发花
 *   · 主色：浅两档只往白里混，不偏移色相，按钮和文字始终是同一支颜色
 *   · 主色上的字：亮色配同一色相的深字，暗色配白字（由亮度判定，不靠猜）
 *   · 语义色（完成绿 / 警告黄 / 错误红）不跟随主题：颜色一旦漂移，"红=危险"就废了
 */
import type { ThemeSettings } from '@/types';

export interface ThemePreset {
  id: string;
  /** 名字：两个字，能记住 */
  name: string;
  /** 一句话情绪，选主题时看这句 */
  mood: string;
  accent: string;
  bg: string;
  text: string;
  /** 顶部第一团光（主色的余晖） */
  glowA: string;
  /** 顶部第二团光（冷色陪衬，让黑不死） */
  glowB: string;
}

type Rgb = [number, number, number];

/* ==================== 颜色工具 ==================== */

function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const n = parseInt(full.slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex([r, g, b]: Rgb): string {
  const to = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

/** a 与 b 线性混合，t=0 全 a，t=1 全 b */
function mix(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex([ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t]);
}

/** 带透明度的颜色串，透明度可由主题决定 */
function alpha(hex: string, a: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/** 感知亮度 0~1，用来决定"主色上的字"是深还是浅 */
function brightness(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return (r * 299 + g * 587 + b * 114) / 255000;
}

function rgbToHsl(hex: string): [number, number, number] {
  const [r0, g0, b0] = hexToRgb(hex);
  const r = r0 / 255, g = g0 / 255, b = b0 / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h, s, l];
}

function hsl(h: number, s: number, l: number): string {
  const hue = ((h % 1) + 1) % 1;
  if (s <= 0) {
    const v = Math.round(l * 255);
    return rgbToHex([v, v, v]);
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const to = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return rgbToHex([to(hue + 1 / 3) * 255, to(hue) * 255, to(hue - 1 / 3) * 255]);
}

/* ==================== 预设 ==================== */

/**
 * 八个预设，每个都是一支"有出处的"配色：
 * 珊瑚是本来的身份；其余五套借的是 Vim 配色圈里被用了十几年的情绪，
 * 不是随手调的色号 —— 那些配色之所以活得久，是因为字与底的关系经得起久看。
 */
export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'coral',
    name: '珊瑚',
    mood: '原来的样子：暖橙落在蓝黑上',
    accent: '#ff7a55',
    bg: '#0f0f14',
    text: '#f4f2ee',
    glowA: 'rgba(255, 122, 85, 0.075)',
    glowB: 'rgba(106, 168, 255, 0.045)',
  },
  {
    id: 'pine',
    name: '松针',
    mood: '苔绿与墨绿黑，像会长大的东西',
    accent: '#a7c080',
    bg: '#0f130f',
    text: '#f2f0e6',
    glowA: 'rgba(167, 192, 128, 0.07)',
    glowB: 'rgba(131, 192, 146, 0.04)',
  },
  {
    id: 'night',
    name: '夜航',
    mood: '雾蓝压着深蓝黑，凌晨两点不刺眼',
    accent: '#7aa2f7',
    bg: '#0b0d14',
    text: '#eef1f8',
    glowA: 'rgba(122, 162, 247, 0.08)',
    glowB: 'rgba(187, 154, 247, 0.05)',
  },
  {
    id: 'paper',
    name: '旧纸',
    mood: '琥珀与棕黑，像翻了很多年的笔记',
    accent: '#e0a458',
    bg: '#14110c',
    text: '#f5efe2',
    glowA: 'rgba(224, 164, 88, 0.075)',
    glowB: 'rgba(140, 150, 120, 0.04)',
  },
  {
    id: 'ingot',
    name: '墨金',
    mood: '金落在墨上，安静，有点贵气',
    accent: '#d9b26a',
    bg: '#0c0c0e',
    text: '#f1ede4',
    glowA: 'rgba(217, 178, 106, 0.07)',
    glowB: 'rgba(120, 120, 140, 0.04)',
  },
  {
    id: 'plum',
    name: '梅子',
    mood: '藕粉浸在深紫黑里，柔但不甜',
    accent: '#e39ac0',
    bg: '#120e15',
    text: '#f5eef4',
    glowA: 'rgba(227, 154, 192, 0.08)',
    glowB: 'rgba(160, 140, 255, 0.045)',
  },
  {
    id: 'celadon',
    name: '青瓷',
    mood: '青灰对冷黑，克制到几乎没有表情',
    accent: '#88c0d0',
    bg: '#0c1114',
    text: '#edf2f2',
    glowA: 'rgba(136, 192, 208, 0.075)',
    glowB: 'rgba(143, 167, 180, 0.045)',
  },
  {
    id: 'ash',
    name: '灰烬',
    mood: '没有颜色，只剩明度；最安静的一套',
    accent: '#d8d2c6',
    bg: '#0e0e0f',
    text: '#f2f0ec',
    glowA: 'rgba(216, 210, 198, 0.05)',
    glowB: 'rgba(160, 160, 170, 0.03)',
  },
];

export const DEFAULT_THEME_ID = 'coral';

/** 取一个预设；找不到就回默认，永不返回 undefined */
export function getPreset(id: string | undefined): ThemePreset {
  return THEME_PRESETS.find(p => p.id === id) ?? THEME_PRESETS[0];
}

/**
 * 自定义主色 → 一套完整预设。
 * 用户只给一个色，底色按它的色相取"带色温的黑"，文字取同色相的近白，
 * 第二团光转 150° 做陪衬 —— 这样哪怕用户挑了个很怪的颜色，整页也还是同一个人。
 */
export function presetFromCustom(hex: string): ThemePreset {
  const safe = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#ff7a55';
  const [h, s, l] = rgbToHsl(safe);
  // 太暗的颜色上不了暗底：提亮到能用为止，色相不动
  const accent = l < 0.4 ? hsl(h, Math.min(1, s + 0.06), 0.6) : safe;
  return {
    id: 'custom',
    name: '自定义',
    mood: '你自己取的那一支颜色',
    accent,
    bg: hsl(h, Math.min(0.3, Math.max(0.1, s * 0.42)), 0.055),
    text: hsl(h, 0.07, 0.94),
    glowA: alpha(accent, 0.075),
    glowB: alpha(hsl(h + 150 / 360, 0.35, 0.62), 0.04),
  };
}

/** 当前设置对应的预设 */
export function resolvePreset(theme: ThemeSettings | undefined): ThemePreset {
  if (!theme) return THEME_PRESETS[0];
  if (theme.preset === 'custom') return presetFromCustom(theme.customAccent || '#ff7a55');
  return getPreset(theme.preset);
}

/* ==================== 变量生成 ==================== */

/** 把一套预设摊成一份 CSS 变量表 */
export function buildThemeVars(preset: ThemePreset): Record<string, string> {
  const { accent, bg, text } = preset;
  const ink = brightness(accent) > 0.55 ? mix(accent, '#000000', 0.86) : '#ffffff';
  const [ar, ag, ab] = hexToRgb(accent);
  const [br, bgG, bb] = hexToRgb(bg);

  return {
    /* 底色本身（毛玻璃要用它做半透明，否则暖色主题上会浮出一层蓝黑） */
    '--bg-rgb': `${br}, ${bgG}, ${bb}`,
    /* 浮层底色：比页面亮一档，抽屉/底栏/浮条共用 */
    '--bg-float-rgb': (() => {
      const [fr, fg, fb] = hexToRgb(mix(bg, '#ffffff', 0.078));
      return `${fr}, ${fg}, ${fb}`;
    })(),
    /* 主色 */
    '--accent-rgb': `${ar}, ${ag}, ${ab}`,
    '--color-accent-primary': accent,
    '--color-accent-secondary': mix(accent, '#ffffff', 0.14),
    '--color-accent-tertiary': mix(accent, '#ffffff', 0.34),
    '--color-accent-glow': alpha(accent, 0.18),
    '--color-accent-subtle': alpha(accent, 0.09),
    '--color-accent-ink': ink,

    /* 面：四级提亮，层级靠明度差，不靠边框 */
    '--color-bg-primary': bg,
    '--color-bg-secondary': mix(bg, '#ffffff', 0.025),
    '--color-bg-tertiary': mix(bg, '#ffffff', 0.048),
    '--color-bg-elevated': mix(bg, '#ffffff', 0.078),
    '--color-bg-float': mix(bg, '#ffffff', 0.115),
    '--color-bg-hover': alpha(text, 0.04),

    /* 文字：同色温的三档灰 */
    '--color-text-primary': text,
    '--color-text-secondary': mix(bg, text, 0.66),
    '--color-text-tertiary': mix(bg, text, 0.44),
    '--color-text-disabled': mix(bg, text, 0.28),
    '--color-text-inverse': mix(bg, '#000000', 0.55),

    /* 次要灰阶（少用，但别让它发蓝） */
    '--color-secondary-primary': mix(bg, text, 0.24),
    '--color-secondary-secondary': mix(bg, text, 0.34),
    '--color-secondary-tertiary': mix(bg, text, 0.5),
    '--color-secondary-glow': alpha(text, 0.18),

    /* 描边 */
    '--color-border-primary': alpha(text, 0.07),
    '--color-border-secondary': alpha(text, 0.035),
    '--color-border-strong': alpha(text, 0.12),
    '--color-border-accent': alpha(accent, 0.34),

    /* 光：体背景那两团 */
    '--theme-glow-a': preset.glowA,
    '--theme-glow-b': preset.glowB,

    /* 选中/悬停的浅底，跟着主色走 */
    '--color-primary': accent,
  };
}

/**
 * 把主题写进 root。
 * 只写变量，不动任何类名 —— 页面一行都不用改。
 */
export function applyTheme(theme: ThemeSettings | undefined): ThemePreset {
  const preset = resolvePreset(theme);
  const root = document.documentElement;
  const vars = buildThemeVars(preset);
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  root.dataset.theme = preset.id;
  root.style.colorScheme = 'dark';
  // 状态栏/浏览器 UI 的颜色也跟上，否则换个深绿主题，顶上的黑条还是蓝黑
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', preset.bg);
  return preset;
}
