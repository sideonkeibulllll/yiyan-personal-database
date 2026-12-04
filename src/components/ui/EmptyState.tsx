/**
 * 空状态
 *
 * 各页之前自己拼「图标 + 一句话 + 灰提示」，行高和间距都不一样。
 * 统一成一个居中块，图标可省。
 */
import type { ReactNode } from 'react';
import './EmptyState.css';

type EmptyStateProps = {
  icon?: ReactNode;
  title: string;
  hint?: string;
  /** 空状态里的动作，例如「去添加一个」 */
  action?: ReactNode;
  className?: string;
};

export function EmptyState({ icon, title, hint, action, className = '' }: EmptyStateProps) {
  return (
    <div className={`ui-empty${className ? ` ${className}` : ''}`}>
      {icon && <div className="ui-empty-icon">{icon}</div>}
      <p className="ui-empty-title">{title}</p>
      {hint && <p className="ui-empty-hint">{hint}</p>}
      {action && <div className="ui-empty-action">{action}</div>}
    </div>
  );
}
