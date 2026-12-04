/**
 * 页面标题栏
 *
 * v5：不再是一个"胶囊按钮 + 大标题居中"的顶条。
 * 现在的顶条只做三件事：一个没有底的返回箭头、一行小标题、右侧一个动作。
 * 标题压到 16 号，是因为它只是"你在这里"的坐标，不该和内容抢注意力。
 * 视觉重量交给页面里的第一行内容。
 */
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { IconBack } from '@/components/icons';
import './PageHeader.css';

type PageHeaderProps = {
  title: string;
  /** 标题下的一行说明，可省 */
  subtitle?: string;
  /** 是否显示返回键，默认不显示（Tab 根页面没有上一页） */
  showBack?: boolean;
  /** 自定义返回行为，默认后退一步 */
  onBack?: () => void;
  /** 右侧动作，例如「新增」按钮 */
  right?: ReactNode;
  /** 滚动时吸顶 */
  sticky?: boolean;
  className?: string;
};

export function PageHeader({
  title,
  subtitle,
  showBack = false,
  onBack,
  right,
  sticky = false,
  className = '',
}: PageHeaderProps) {
  const navigate = useNavigate();
  const handleBack = onBack ?? (() => navigate(-1));

  return (
    <header className={`ui-page-head${sticky ? ' is-sticky' : ''}${className ? ` ${className}` : ''}`}>
      <div className="ui-page-side ui-page-side--left">
        {showBack && (
          <button type="button" className="ui-page-back" onClick={handleBack} aria-label="返回">
            <IconBack size={20} />
          </button>
        )}
      </div>

      <div className="ui-page-titles">
        <h1 className="ui-page-title">{title}</h1>
        {subtitle && <p className="ui-page-sub">{subtitle}</p>}
      </div>

      <div className="ui-page-side ui-page-side--right">{right}</div>
    </header>
  );
}
