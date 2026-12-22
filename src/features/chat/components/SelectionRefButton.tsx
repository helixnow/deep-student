import React from 'react';
import { ArrowUpRight, Quotes } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';

// 历史快照只有 buildSelectionDisplayName 生成的本地化展示名。只让标题省略，
// 位置保留在末尾。跳转始终使用资源里的 source，不能从展示名推断页码。
const POSITION_SUFFIX = /(?:^|\s)(第\s*\d+(?:[-,]\d+)*\s*(?:页|张幻灯片|章|节)|(?:p\.|slide|ch\.|section)\s+\d+(?:[-,]\d+)*|[A-Z]+\d+(?:[:,][A-Z]+\d+)*)(?: · ↔\d+% ↕\d+%)?$/;

interface SelectionRefButtonProps {
  label: string;
  title: string;
  draft?: boolean;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
}

/** 输入栏与消息共用的选段入口。移除操作在旁边，点击正文只预览。 */
export function SelectionRefButton({ label, title, draft, onClick }: SelectionRefButtonProps) {
  const suffix = POSITION_SUFFIX.exec(label);
  const name = suffix ? label.slice(0, suffix.index) : label;
  return (
    <DsButton
      size="sm"
      variant="ghost"
      className={cn(
        'group min-w-0 max-w-full gap-1.5 rounded-lg px-2.5 text-left text-xs text-foreground',
        // DsButton 默认 shrink-0，长标题必须让出旁边的移除按钮所需宽度。
        draft ? '!shrink lg:h-7 pr-1' : 'lg:h-9 border-border/60 bg-muted/40',
      )}
      title={title}
      aria-label={title}
      onClick={onClick}
      disabled={!onClick}
    >
      <Quotes className="shrink-0 text-muted-foreground" size={15} weight="fill" aria-hidden />
      {name && <span className="min-w-0 max-w-[16rem] truncate">{name}</span>}
      {suffix && <span className="max-w-[min(12rem,46vw)] shrink-0 truncate rounded bg-primary/10 px-1.5 py-0.5 text-primary tabular-nums">{suffix[1]}</span>}
      {!draft && onClick && <ArrowUpRight className="shrink-0 text-muted-foreground group-hover:text-foreground" size={14} aria-hidden />}
    </DsButton>
  );
}
