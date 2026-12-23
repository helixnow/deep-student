/**
 * 聚焦模式（zoom in）面包屑导航 - Clean Style。
 * 路径变化时逐段淡入/滑动过渡（reduced-motion 退化为瞬时）；
 * 按节点 id + 标题做相等性比对，专注分支内编辑子节点时不重渲染面包屑。
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { House, CaretRight } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { cn } from '@/utils/cn';
import { tweenFast, transitionInstant } from '@/styles/motion-springs';
import type { MindMapNode } from '../../types';

export interface OutlineBreadcrumbProps {
  path: MindMapNode[];
  onNavigate: (nodeId: string | null) => void;
}

const OutlineBreadcrumbImpl: React.FC<OutlineBreadcrumbProps> = ({ path, onNavigate }) => {
  const { t } = useTranslation('mindmap');
  const prefersReducedMotion = useReducedMotion();
  const trail = React.useRef<HTMLDivElement>(null);
  const currentId = path.at(-1)?.id;
  React.useLayoutEffect(() => {
    if (trail.current) trail.current.scrollLeft = trail.current.scrollWidth;
  }, [currentId]);
  if (path.length <= 1) return null;

  const transition = prefersReducedMotion ? transitionInstant : tweenFast;

  return (
    <div
      className="outline-breadcrumb flex min-w-0 items-center gap-0.5 px-4 py-2 text-sm text-[var(--mm-text-secondary)] select-none sticky top-0 bg-[var(--mm-bg)] z-10"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            size="icon"
            onClick={() => onNavigate(null)}
            className="rounded hover:bg-[var(--mm-bg-hover)] transition-colors"
            aria-label={t('outline.exitFocusMode')}
          >
            <House size={14} />
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom" shortcut="Esc">
          {t('outlineV2.breadcrumbHome', { defaultValue: '返回完整大纲' })}
        </TooltipContent>
      </Tooltip>
      <div ref={trail} className="scrollbar-none flex min-w-0 items-center gap-0.5 overflow-x-auto overscroll-x-contain">
        <AnimatePresence initial={false}>
          {path.map((node, index) => {
            const isCurrent = index === path.length - 1;
            return (
              <motion.span
                key={node.id}
                className="flex shrink-0 items-center gap-0.5"
                initial={prefersReducedMotion ? false : { opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                exit={prefersReducedMotion ? undefined : { opacity: 0, x: 6 }}
                transition={transition}
              >
                <CaretRight
                  size={11}
                  weight="bold"
                  className="text-[var(--mm-text-muted)] flex-shrink-0 opacity-70"
                  aria-hidden="true"
                />
                <DsButton
                  variant="ghost"
                  onClick={() => {
                    if (!isCurrent) onNavigate(node.id);
                  }}
                  aria-current={isCurrent ? 'page' : undefined}
                  className={cn(
                    'px-1 py-0.5 rounded hover:bg-[var(--mm-bg-hover)] transition-colors max-w-[120px]',
                    isCurrent ? 'text-[var(--mm-text)] font-medium' : '',
                  )}
                  title={node.text || t('outline.untitled')}
                >
                  <span className="truncate">{node.text || t('outline.untitled')}</span>
                </DsButton>
              </motion.span>
            );
          })}
        </AnimatePresence>
      </div>
    </div>
  );
};

function areBreadcrumbPropsEqual(
  prev: Readonly<OutlineBreadcrumbProps>,
  next: Readonly<OutlineBreadcrumbProps>,
): boolean {
  if (prev.onNavigate !== next.onNavigate) return false;
  if (prev.path.length !== next.path.length) return false;
  for (let i = 0; i < prev.path.length; i += 1) {
    if (prev.path[i]!.id !== next.path[i]!.id || prev.path[i]!.text !== next.path[i]!.text) {
      return false;
    }
  }
  return true;
}

export const OutlineBreadcrumb = React.memo(OutlineBreadcrumbImpl, areBreadcrumbPropsEqual);
OutlineBreadcrumb.displayName = 'OutlineBreadcrumb';
