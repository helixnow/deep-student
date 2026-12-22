import React, { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowBendUpLeft, CaretDown, ChatCircleText, Check, Code, Columns, CornersIn,
  CornersOut, DotsThree, FolderSimple, X, type Icon,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { TabPanelContainer, TabBar } from '@/features/learning-hub';
import { SelectionTargetSessionProvider } from '@/shared/selection/SelectionTargetSessionContext';
import { MOBILE_MINDMAP_HOST_ID } from '../components/mobileMindmapHost';
import { ComposerResourceName } from '../components/input-bar/ComposerResourceName';
import { CHAT_PANEL_PDF_FOCUS_SCOPE } from './chatPdfFocus';
import type { useChatReaderTabs } from './useChatReaderTabs';

interface ReaderProps {
  reader: ReturnType<typeof useChatReaderTabs>;
  sessionId?: string;
  mobile: boolean;
  focus: boolean;
  readAlong: boolean;
  compare: boolean;
  onClose: (tabId: string) => void;
}

interface HeaderProps extends ReaderProps {
  fileIcon: Icon;
  openIcon: Icon;
  toggleFocus?: () => void;
  toggleReading?: () => void;
  openCanvas?: () => void;
  canvasTitle?: string;
  showLibrary: () => void;
  openInHub: () => void;
  returnToMessage: (id: string) => void;
  notesSlot: React.Ref<HTMLDivElement>;
}

const buttonClass = 'h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground';
const menuRow = 'h-9 w-full !justify-start gap-2 px-2 text-sm [@media(pointer:coarse)]:min-h-11';

/** Use the window's existing title slot. A compact title opens the same files
 * and commands as the desktop strip, without taking a second row. */
export function ChatReaderHeader({
  reader, sessionId, mobile, focus, readAlong, compare, onClose, toggleFocus, toggleReading,
  openCanvas, canvasTitle, showLibrary, returnToMessage, openInHub, fileIcon: FileIcon, openIcon: OpenIcon, notesSlot,
}: HeaderProps) {
  const { t } = useTranslation('chatV2');
  const { tabs, activeTabId, openApp, splitView, select, split, setTabs } = reader;
  const host = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element || mobile) return;
    const measure = () => setWide(element.clientWidth >= 430);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [mobile]);
  const source = openApp?.sourceMessageId && sessionId &&
    (!openApp.sourceSessionId || openApp.sourceSessionId === sessionId) ? openApp.sourceMessageId : null;
  const another = tabs.find(tab => tab.tabId !== activeTabId);
  const showTabs = !mobile && wide && tabs.length > 1;
  const titleMenu = mobile || (!showTabs && tabs.length > 1);
  const currentId = reader.focusedRight && splitView ? splitView.rightTabId : activeTabId;
  const title = openApp?.title || t('common:untitled');
  const label = t('page.materialActions');
  const toggleCompare = () => split(splitView ? null : another?.tabId ?? null);
  const compareLabel = t(splitView ? 'page.endCompare' : 'page.compareFiles');
  const focusLabel = t(focus ? 'page.exitFocusReading' : 'page.focusReading');
  const readingLabel = t(readAlong ? 'page.backToChatLayout' : 'page.readAlong');
  const backLabel = t('page.backToSourceMessage');
  const run = (action: () => void) => {
    setExpanded(false);
    action();
  };
  const menu = (
    <Popover open={expanded} onOpenChange={setExpanded}>
      <PopoverTrigger asChild>
        {titleMenu ? (
          <DsButton variant="ghost" size="sm" data-document-title=""
            className={mobile ? 'max-w-full !h-11 min-w-0 gap-1 px-1 text-base font-semibold'
              : 'h-7 min-w-0 max-w-full !shrink gap-1 px-1 font-medium'}
            aria-label={title + ' · ' + label} aria-expanded={expanded}>
            <ComposerResourceName name={title} />
            {!mobile && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">+{tabs.length - 1}</span>}
            <CaretDown size={14} className="shrink-0 text-muted-foreground" />
          </DsButton>
        ) : (
          <DsButton variant="ghost" iconOnly size="icon" className={buttonClass}
            title={label} aria-label={label} aria-expanded={expanded}><DotsThree size={20} weight="bold" /></DsButton>
        )}
      </PopoverTrigger>
      <PopoverContent fitToTriggerSide align={mobile ? 'center' : titleMenu ? 'start' : 'end'} aria-label={label}
        className="pointer-events-auto max-h-[min(70dvh,28rem)] w-72 max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain p-1">
        {!showTabs && tabs.length > 1 && (
          <div className="mb-1 border-b border-border/50 pb-1">
            {tabs.map(tab => (
              <div key={tab.tabId} className="flex min-w-0 items-center">
                <DsButton size="sm" variant="ghost" className={menuRow + ' min-w-0 !shrink flex-1'}
                  aria-current={tab.tabId === currentId ? 'page' : undefined}
                  onClick={() => run(() => select(tab.tabId))}>
                  <Check size={15} className={tab.tabId === currentId ? 'shrink-0' : 'invisible shrink-0'} />
                  <ComposerResourceName name={tab.title} />
                </DsButton>
                <DsButton size="icon" variant="ghost" iconOnly className="h-9 w-9 shrink-0 [@media(pointer:coarse)]:size-11"
                  aria-label={t('page.closeMaterial') + ' · ' + tab.title} onClick={() => run(() => onClose(tab.tabId))}>
                  <X size={14} />
                </DsButton>
              </div>
            ))}
          </div>
        )}
        {source && mobile && (
          <DsButton variant="ghost" size="sm" className={menuRow} onClick={() => run(() => returnToMessage(source))}>
            <ArrowBendUpLeft size={16} />{backLabel}
          </DsButton>
        )}
        {openCanvas && (
          <DsButton variant="ghost" size="sm" className={menuRow} onClick={() => run(openCanvas)}>
            <Code size={16} /><span className="truncate">{canvasTitle}</span>
          </DsButton>
        )}
        {!mobile && (
          <DsButton variant="ghost" size="sm" className={menuRow} onClick={() => run(openInHub)}>
            <OpenIcon size={16} />{t('page.openInLearningHub')}
          </DsButton>
        )}
        <DsButton variant="ghost" size="sm" className={menuRow} onClick={() => run(showLibrary)}>
          <FolderSimple size={16} />{t('page.backToLibrary')}
        </DsButton>
        {currentId && tabs.length === 1 && (
          <DsButton variant="ghost" size="sm" className={menuRow} onClick={() => run(() => onClose(currentId))}>
            <X size={16} />{t('page.closeMaterial')}
          </DsButton>
        )}
      </PopoverContent>
    </Popover>
  );
  return (
    <div ref={host} data-wb-no-drag="" className="pointer-events-auto flex h-full w-full min-w-0 items-center gap-0.5">
      {mobile ? <div className="flex w-full min-w-0 justify-center [&>div]:min-w-0 [&>div]:max-w-full">{menu}</div> : (
        <>
          {showTabs ? (
            <div className="min-w-0 flex-1" data-chat-reader-tabs="">
              <TabBar embedded tabs={tabs} activeTabId={activeTabId} onSwitch={select} onClose={onClose} setTabs={setTabs}
                splitView={compare ? splitView : null}
                onSplitView={compare ? split : undefined} onCloseSplitView={compare ? () => split(null) : undefined} />
            </div>
          ) : titleMenu ? (
            <div className="min-w-0 flex-1 [&>div]:min-w-0 [&>div]:max-w-full">{menu}</div>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-sm font-medium" data-document-title="" title={title}>
              <FileIcon size={15} className="shrink-0 text-muted-foreground" />
              <ComposerResourceName name={title} />
            </div>
          )}
          {openApp?.type === 'note' && <div ref={notesSlot} className="notes-tab-actions-slot flex items-center gap-1" data-tab-actions-slot />}
          {source && (
            <DsButton variant="ghost" iconOnly size="icon" className={buttonClass} title={backLabel}
              aria-label={backLabel} onClick={() => returnToMessage(source)}><ArrowBendUpLeft size={16} /></DsButton>
          )}
          {toggleReading && !focus && (
            <DsButton variant="ghost" size="icon" iconOnly className={buttonClass}
              data-testid="chat-reading-layout-toggle" aria-pressed={readAlong}
              title={readingLabel} aria-label={readingLabel} onClick={toggleReading}><ChatCircleText size={16} /></DsButton>
          )}
          {compare && another && (
            <DsButton variant="ghost" size="icon" iconOnly className={buttonClass} onClick={toggleCompare}
              aria-label={compareLabel} title={compareLabel} aria-pressed={!!splitView}><Columns size={16} /></DsButton>
          )}
          {toggleFocus && (
            <DsButton variant="ghost" iconOnly size="icon" className={buttonClass}
              title={focusLabel} aria-label={focusLabel} aria-pressed={focus} onClick={toggleFocus}>
              {focus ? <CornersIn size={16} /> : <CornersOut size={16} />}
            </DsButton>
          )}
          {!titleMenu && menu}
        </>
      )}
    </div>
  );
}

export function ChatReaderPane({
  reader, sessionId, mobile, active, focus, readAlong, compare, onClose,
}: ReaderProps & { active: boolean }) {
  return (
    <SelectionTargetSessionProvider value={sessionId}>
      <TabPanelContainer
        tabs={reader.mountedTabs} activeTabId={reader.activeTabId} onPaneFocus={reader.focusPane}
        inlineComparison splitView={compare ? reader.splitView : null}
        onClose={onClose} onTitleChange={reader.rename} isSurfaceActive={active}
        focusScopeId={CHAT_PANEL_PDF_FOCUS_SCOPE}
        mindmapHostWindowId={mobile ? MOBILE_MINDMAP_HOST_ID : undefined}
        pdfToolbarVariant={readAlong || focus ? 'reader' : 'preview'}
        managedClose
      />
    </SelectionTargetSessionProvider>
  );
}
