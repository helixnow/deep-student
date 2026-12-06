/**
 * 节点内联装饰角标：
 * - 优先级徽标（1–6，颜色分级）
 * - 进度环（0–100）
 * - 超链接图标（点击经安全白名单打开）
 * - 完成态 checkbox（style.showCheckbox 开启时替代纯划线视觉）
 *
 * 全部为内联小尺寸元素，不引入模态；样式见 styles/node-edge-enhancements.css。
 */

import React from 'react';
import { Check, LinkSimple } from '@phosphor-icons/react';
import { openUrl } from '@/utils/urlOpener';
import { useMindMapTranslate } from '../../hooks/useMindMapTheme';

const PRIORITY_STYLE_P1: React.CSSProperties = Object.freeze({
  backgroundColor: 'hsl(var(--destructive))',
  color: 'hsl(var(--destructive-foreground))',
});

const PRIORITY_STYLE_P2: React.CSSProperties = Object.freeze({
  backgroundColor: 'hsl(var(--warning, 38 92% 50%))',
  color: 'hsl(var(--warning-foreground, 222 47% 11%))',
});

const PRIORITY_STYLE_P3: React.CSSProperties = Object.freeze({
  backgroundColor: 'hsl(var(--primary))',
  color: 'hsl(var(--primary-foreground))',
});

const PRIORITY_STYLE_DEFAULT: React.CSSProperties = Object.freeze({
  backgroundColor: 'var(--mm-text-muted)',
  color: 'var(--mm-bg-elevated)',
});

/** 优先级 -> 语义底色与配对前景色（1 最高），复用冻结常量对象 */
function priorityStyle(priority: number): React.CSSProperties {
  if (priority <= 1) return PRIORITY_STYLE_P1;
  if (priority === 2) return PRIORITY_STYLE_P2;
  if (priority === 3) return PRIORITY_STYLE_P3;
  return PRIORITY_STYLE_DEFAULT;
}

const PriorityBadgeComponent: React.FC<{ priority: number }> = ({ priority }) => {
  const t = useMindMapTranslate();
  const level = Math.max(1, Math.min(6, Math.round(priority)));
  const label = t('node.priorityBadge', {
    level,
    defaultValue: `优先级 ${level}`,
  });
  return (
    <span
      className="mm-deco-priority select-none"
      style={priorityStyle(level)}
      title={label}
      aria-label={label}
    >
      {level}
    </span>
  );
};

export const PriorityBadge = React.memo(PriorityBadgeComponent);
PriorityBadge.displayName = 'PriorityBadge';

const ProgressRingComponent: React.FC<{ progress: number }> = ({ progress }) => {
  const t = useMindMapTranslate();
  const percent = Math.max(0, Math.min(100, Math.round(progress)));
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  const dash = (percent / 100) * circumference;
  const label = t('node.progressLabel', {
    percent,
    defaultValue: `进度 ${percent}%`,
  });
  return (
    <span
      className="mm-deco-progress select-none"
      title={label}
      aria-label={label}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke="var(--mm-border)"
          strokeWidth="2"
        />
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke={percent >= 100 ? 'hsl(var(--success, 142 71% 45%))' : 'hsl(var(--primary))'}
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circumference - dash}`}
          transform="rotate(-90 7 7)"
        />
      </svg>
    </span>
  );
};

export const ProgressRing = React.memo(ProgressRingComponent);
ProgressRing.displayName = 'ProgressRing';

const NodeLinkButtonComponent: React.FC<{ href: string }> = ({ href }) => {
  const t = useMindMapTranslate();
  const label = t('node.openLink', { defaultValue: '打开链接' });
  return (
    <button
      type="button"
      className="mm-deco-link nodrag nopan"
      title={href}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        void openUrl(href);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <LinkSimple weight="bold" aria-hidden="true" />
    </button>
  );
};

export const NodeLinkButton = React.memo(NodeLinkButtonComponent);
NodeLinkButton.displayName = 'NodeLinkButton';

const CompletedCheckboxComponent: React.FC<{
  completed: boolean;
  disabled?: boolean;
  onToggle?: () => void;
}> = ({ completed, disabled = false, onToggle }) => {
  const t = useMindMapTranslate();
  const label = t('node.toggleComplete', { defaultValue: '切换完成状态' });
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={completed}
      disabled={disabled}
      className={`mm-deco-checkbox nodrag nopan${completed ? ' is-checked' : ''}`}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onToggle?.();
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {completed && <Check weight="bold" aria-hidden="true" />}
    </button>
  );
};

export const CompletedCheckbox = React.memo(CompletedCheckboxComponent);
CompletedCheckbox.displayName = 'CompletedCheckbox';
