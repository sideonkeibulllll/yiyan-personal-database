/**
 * 实用页面（v7.2.0）
 *
 * 把散落各处的官方工具页收进设置：它们各有独立路由，但此前只能从首页 chip
 * 或别的面板角落偶然点进去。这里只做一件事 —— 一张卡片一行，点进去直达。
 */
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { IconChevronRight } from '@/components/icons';
import './ToolsPanel.css';

interface ToolEntry {
  path: string;
  title: string;
  hint: string;
  icon: ReactNode;
}

const stroke = {
  width: 20,
  height: 20,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

const KWM_ICON = (
  <svg {...stroke}><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></svg>
);
const HEART_ICON = (
  <svg {...stroke}><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" /></svg>
);
const MEMO_ICON = (
  <svg {...stroke}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M8 13h8M8 17h5" /></svg>
);
const WHEEL_ICON = (
  <svg {...stroke}><circle cx="12" cy="12" r="9" /><path d="M12 3v9l6.5 5.2M12 12l-6.5 5.2" /><circle cx="12" cy="12" r="1.4" fill="currentColor" /></svg>
);
const SEARCH_ICON = (
  <svg {...stroke}><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
);
const STATUS_ICON = (
  <svg {...stroke}><path d="M3 12h4l2-7 4 14 2-7h6" /></svg>
);
const TAGS_ICON = (
  <svg {...stroke}><path d="M12 2H2v10l9.3 9.3a1.5 1.5 0 0 0 2.1 0l7.9-7.9a1.5 1.5 0 0 0 0-2.1z" /><circle cx="7" cy="7" r="1.3" fill="currentColor" /></svg>
);

const TOOL_ENTRIES: ToolEntry[] = [
  {
    path: '/tools/kwm',
    title: 'KWM 转换器',
    hint: '波点音乐 .kwm → FLAC / MP3 · 全程本地 · 支持批量与历史',
    icon: KWM_ICON,
  },
  {
    path: '/worries',
    title: '怕了么',
    hint: '把担心写下来，交给 AI 一起调和',
    icon: HEART_ICON,
  },
  {
    path: '/memo',
    title: '备忘录',
    hint: 'Markdown 实时预览笔记',
    icon: MEMO_ICON,
  },
  {
    path: '/wheel',
    title: '转盘',
    hint: '随机决定转盘，选项不纠结',
    icon: WHEEL_ICON,
  },
  {
    path: '/search',
    title: '搜索',
    hint: '全库多关键词加权搜索',
    icon: SEARCH_ICON,
  },
  {
    path: '/sleepy',
    title: '状态页',
    hint: '在线状态页的本地镜像 · 只读',
    icon: STATUS_ICON,
  },
  {
    path: '/tags',
    title: '标签管理',
    hint: '增删改标签、合并与整理',
    icon: TAGS_ICON,
  },
];

export function ToolsPanel() {
  const navigate = useNavigate();

  return (
    <div className="settings-panel-content">
      <h2 className="panel-title">实用页面</h2>
      <div className="form-hint tools-intro">
        这些是独立在外的官方工具页，不在底部四个 Tab 里。天喵把它们收到一起，以后找起来不用翻主页喵。
      </div>

      <div className="tools-list">
        {TOOL_ENTRIES.map(entry => (
          <button
            key={entry.path}
            type="button"
            className="tools-entry"
            onClick={() => navigate(entry.path)}
          >
            <span className="tools-entry-icon" aria-hidden>{entry.icon}</span>
            <span className="tools-entry-text">
              <span className="tools-entry-title">{entry.title}</span>
              <span className="tools-entry-hint">{entry.hint}</span>
            </span>
            <IconChevronRight size={18} />
          </button>
        ))}
      </div>
    </div>
  );
}
