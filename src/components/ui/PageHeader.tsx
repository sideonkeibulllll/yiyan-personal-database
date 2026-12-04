/**
 * 页面标题栏
 *
 * 之前这套结构在导出页 / 标签页 / 连线页各抄了一遍，类名相同但样式不同，
 * 谁后加载谁生效。这里收成唯一实现，标题永远居中，左侧固定返回位、右侧固定动作位。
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
      <div className="ui-page-side">
        {showBack && (
          <button type="button" className="ui-page-back" onClick={handleBack} aria-label="返回">
            <IconBack size={18} />
          </button>
        )}
      </div>

      <div className="ui-page-titles">
        <h1 className="ui-page-title">{title}</h1>
        {subtitle && <p className="ui-page-sub">{subtitle}</p>}
      </div>

      <div className="ui-page-side">{right}</div>
    </header>
  );
}
