import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Files, FileText, ArrowBendUpLeft } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { resolveSourceWindowId } from '@/utils/sourceWindowId';
import { sessionManager } from '../core/session/sessionManager';
import { getArtifactUserMeta, getSessionArtifacts, type ArtifactEntry } from '../core/store/artifactRegistry';
import type { Message } from '../core/types/message';
import type { ContextRef } from '../context/types';
import { dispatchContextRefPreview } from '../utils/contextRefPreview';
import { getChatMessageListScrollHandle } from './messageListScrollRegistry';

interface Material {
  key: string;
  title: string;
  messageId: string;
  kind: string;
  ref?: ContextRef;
  pathMap?: Record<string, string>;
  targetId?: string;
}

// Build from the visible branch only when the menu opens. No attachment content
// is fetched, no global file index is needed and namesakes remain separate.
export function listSessionMaterials(
  order: string[], messages: Map<string, Message>, artifacts: ArtifactEntry[],
  metadata?: Record<string, unknown> | null,
): Material[] {
  const items = new Map<string, Material>();
  const visible = new Set(order);
  const pinned = new Set<string>();
  const knownSources = new Set<string>();
  for (const messageId of [...order].reverse()) {
    const message = messages.get(messageId);
    const snapshot = message?._meta?.contextSnapshot;
    for (const ref of snapshot?.userRefs ?? []) {
      if (ref.autoLoaded || !['file', 'image', 'textbook', 'note', 'mindmap', 'selection'].includes(ref.typeId)) continue;
      const key = ref.resourceId;
      if (items.has(key)) continue;
      const pathMap = snapshot?.pathMap;
      items.set(key, {
        key, messageId, ref, pathMap, kind: ref.typeId,
        title: ref.displayName || pathMap?.[key]?.split('/').pop() || '',
      });
    }
    for (const attachment of message?.attachments ?? []) {
      if (attachment.status === 'error') continue;
      const targetId = attachment.sourceId || (!snapshot?.userRefs?.some(r => r.typeId === 'file') &&
        attachment.id?.startsWith('file_') ? attachment.id : undefined);
      if (!targetId || knownSources.has(targetId)) continue;
      knownSources.add(targetId);
      const key = attachment.resourceId || targetId;
      if (items.has(key)) continue;
      items.set(key, { key, title: attachment.name, kind: 'file', messageId, targetId });
    }
  }
  for (const artifact of artifacts) {
    const { sourceMessageId: messageId, targetId, title, kind } = artifact;
    const key = targetId || artifact.artifactId;
    if (!visible.has(messageId) || items.has(key) || knownSources.has(key)) continue;
    const meta = getArtifactUserMeta(metadata, artifact.artifactId);
    if (meta.hidden) continue;
    if (meta.pinned) pinned.add(key);
    items.set(key, { key, title: meta.alias || title, messageId, targetId, kind });
  }
  return [...items.values()].sort((a, b) => Number(pinned.has(b.key)) - Number(pinned.has(a.key)));
}

export function ChatSessionMaterials({ sessionId, onReturnToMessage }: {
  sessionId: string;
  onReturnToMessage?: (id: string, windowId?: string) => void;
}) {
  const { t } = useTranslation('chatV2');
  const [items, setItems] = useState<Material[] | null>(null);
  const [query, setQuery] = useState('');
  const [windowId, setWindowId] = useState<string>();
  const update = (open: boolean) => {
    const state = open && sessionManager.peek(sessionId)?.getState();
    setItems(!open ? null : state ? listSessionMaterials(state.messageOrder, state.messageMap, getSessionArtifacts(sessionId), state.sessionMetadata) : []);
    setQuery('');
  };
  const label = t('page.sessionMaterials');
  const search = query.trim().toLocaleLowerCase();
  const visible = items?.filter(item => item.title.toLocaleLowerCase().includes(search) ||
    item.pathMap?.[item.key]?.toLocaleLowerCase().includes(search));
  const openItem = async (item: Material) => {
    setItems(null);
    const source = { sourceSessionId: sessionId, sourceWindowId: windowId, sourceMessageId: item.messageId };
    if (item.ref) {
      dispatchContextRefPreview(item.ref, item.pathMap, source);
    } else if (item.targetId && item.kind !== 'generative-ui' && item.kind !== 'anki-cards') {
      window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
        detail: { ...source, id: item.targetId, type: item.kind, title: item.title },
      }));
    } else if (onReturnToMessage) {
      onReturnToMessage(item.messageId, windowId);
    } else {
      const handle = getChatMessageListScrollHandle(sessionId, windowId);
      const result = await handle?.scrollToMessage(item.messageId).catch(() => null);
      if (result?.status !== 'scrolled') showGlobalNotification('warning', t('page.sourceMessageUnavailable'));
    }
  };
  return (
    <Popover open={items !== null} onOpenChange={update}>
      <PopoverTrigger asChild>
        <DsButton title={label} aria-label={label} data-wb-no-drag="" iconOnly variant="ghost" size="icon"
          onClickCapture={e => setWindowId(resolveSourceWindowId(e.currentTarget))}
          className="pointer-events-auto h-7 w-7 shrink-0 rounded-full text-muted-foreground">
          <Files size={17} />
        </DsButton>
      </PopoverTrigger>
      <PopoverContent align="end" side="bottom" aria-label={label} className="pointer-events-auto flex w-80 max-w-[calc(100vw-24px)] flex-col p-2">
        <div className="flex items-center justify-between px-2 py-1 text-sm font-medium">
          {label}<span className="text-xs text-muted-foreground">{items?.length}</span>
        </div>
        {!!items?.length && (
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder={t('page.findMaterial')}
            aria-label={t('page.findMaterial')} className="my-1 h-8 w-full shrink-0 rounded-md border border-border bg-background px-2 text-xs" />
        )}
        <div className="max-h-[min(52vh,22rem)] min-h-[var(--touch-target-size)] overflow-y-auto overscroll-contain">
          {visible?.map(item => {
            const name = item.title || t('contextDef.' + item.kind + '.label', { defaultValue: t('common:untitled') });
            return (
              <DsButton key={item.key} variant="ghost" size="sm" title={name}
                className="h-9 w-full !justify-start gap-2 px-2 text-left text-xs" onClick={() => void openItem(item)}>
                {item.targetId || item.ref ? <FileText size={15} /> : <ArrowBendUpLeft size={15} />}
                <span className="min-w-0 flex-1 truncate text-left">{name}</span>
              </DsButton>
            );
          })}
          {!visible?.length && <p className="my-3 px-2 text-xs text-muted-foreground">{t(items?.length ? 'page.noMatchingMaterial' : 'page.noSessionMaterials')}</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}
