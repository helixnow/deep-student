import React from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { SidebarFrameWithLeftRailIcon } from '@/app/shell/DesktopShellIcons';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { DsButton } from '@/components/ui/DsButton';
import { ChatSessionMaterials } from './ChatSessionMaterials';
import { cn } from '@/utils/cn';

interface ChatRightPanelControlsProps {
  target: HTMLElement;
  sessionId?: string;
  onReturnToMessage?: (id: string, windowId?: string) => void;
  expanded: boolean;
  onToggle: () => void;
  /** Width including the divider. An overlay has no split. */
  width: number;
  setToolbarHost?: (element: HTMLDivElement | null) => void;
}

/** The window owns the only pane toggle. Hosted tools can navigate within the pane,
 * but must not add another button that dismisses the entire pane. */
export function ChatRightPanelControls({
  target, sessionId, onReturnToMessage, expanded, onToggle, width, setToolbarHost,
}: ChatRightPanelControlsProps) {
  const { t } = useTranslation('chatV2');
  const label = t(expanded ? 'page.hideRightSidebar' : 'page.showRightSidebar');
  const split = expanded && width > 0;
  const full = expanded && !split && !!setToolbarHost;

  return createPortal(
    <div
      data-chat-right-controls=""
      data-chat-panel-full={full || undefined}
      className={cn(
        'pointer-events-none order-last ml-auto flex h-full min-w-0 items-center justify-end pr-2',
        full ? 'flex-1' : 'shrink-0',
        split && 'border-l border-[color:var(--shell-inspector-border)]',
      )}
      style={{ width: split ? width : full ? undefined : sessionId ? 70 : 40 }}
    >
      {setToolbarHost && (
        <div ref={setToolbarHost} className="h-full min-w-0 flex-1" />
      )}
      {sessionId && <ChatSessionMaterials key={sessionId} sessionId={sessionId} onReturnToMessage={onReturnToMessage} />}
      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            data-wb-no-drag=""
            data-testid="chat-right-panel-toggle"
            aria-expanded={expanded}
            aria-label={label}
            onPointerDown={event => event.stopPropagation()}
            onDoubleClick={event => event.stopPropagation()}
            onClick={onToggle}
            className={cn(
              'pointer-events-auto !h-[28px] !w-[28px] shrink-0 !rounded-full !p-0 hover:bg-foreground/[0.08]',
              expanded ? 'bg-foreground/[0.07] text-foreground' : 'text-muted-foreground',
            )}
          >
            <SidebarFrameWithLeftRailIcon className="size-[19px] -scale-x-100" />
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    </div>,
    target,
  );
}
