import React from 'react';
import { useTranslation } from 'react-i18next';
import { AppMenuSub, AppMenuSubContent, AppMenuSubTrigger } from '@/components/ui/app-menu';
import { Z_INDEX } from '@/config/zIndex';
import './MindMapSubmenu.css';

interface MindMapSubmenuProps {
  label: string;
  icon: React.ReactNode;
  /** 画布有自己的点击外部判断，大纲由 AppMenu 处理。 */
  owner?: string;
  children: React.ReactNode;
}

// 色板、样式工具条等保留按钮和 aria-pressed 语义，也参与菜单的方向键漫游。
function navigateControls(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
  const panel = event.currentTarget;
  if (!panel.querySelector('button:not([role="menuitem"])')) return;
  const controls = Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled), [role="menuitem"]:not(button):not([aria-disabled="true"])'));
  if (!controls.length) return;
  event.preventDefault();
  event.stopPropagation();
  const current = controls.indexOf(document.activeElement as HTMLElement);
  const next = event.key === 'Home' ? 0
    : event.key === 'End' || (current < 0 && event.key === 'ArrowUp') ? controls.length - 1
    : (current + (event.key === 'ArrowUp' ? -1 : 1) + controls.length) % controls.length;
  controls[next]?.focus({ preventScroll: true });
  controls[next]?.scrollIntoView?.({ block: 'nearest' });
}

export function MindMapSubmenu({ label, icon, owner, children }: MindMapSubmenuProps) {
  const { t } = useTranslation('mindmap');
  return (
    <AppMenuSub>
      <AppMenuSubTrigger icon={icon} data-mm-menuitem="">{label}</AppMenuSubTrigger>
      <AppMenuSubContent
        className="mindmap-container fixed mm-node-submenu"
        data-mm-menu-owner={owner}
        aria-label={label}
        backLabel={t('common:back')}
        style={owner ? { zIndex: Z_INDEX.contextMenu + 1 } : undefined}
        onKeyDown={navigateControls}
      >
        {children}
      </AppMenuSubContent>
    </AppMenuSub>
  );
}
