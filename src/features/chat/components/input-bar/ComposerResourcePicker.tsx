import { ComposerResourceName } from './ComposerResourceName';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Article,
  Cards,
  CaretRight,
  Exam,
  FilePdf,
  FileText,
  Folder,
  Image,
  MagnifyingGlass,
  NotePencil,
  Plus,
  Translate,
  TreeStructure,
  X,
  type Icon,
} from '@phosphor-icons/react';
import type { StoreApi } from 'zustand';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog } from '@/components/ui/DsDialog';
import { coarseHitClassFor36 } from '@/components/ui/coarseHit';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dstu, isInternalMemoryVfsNode, type DstuNode } from '@/dstu';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useDebounce } from '@/hooks/useDebounce';
import { mimeTypeFromFileName } from '@/hooks/useTauriDragAndDrop';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import type { ChatStore } from '../../core/types';
import { isValidVfsResourceType } from '../../context/types';
import { vfsRefApi } from '../../context/vfsRefApi';
import { isCurrentChatModelMultimodal } from '../../hooks/useAvailableModels';
import { resourceStoreApi } from '../../resources';
import { buildDefaultInjectModes, getAttachmentMediaType } from './injectModeUtils';
import { fetchLibraryAttachmentProcessing } from './libraryAttachmentProcessing';

export const COMPOSER_PICKER_FOLDER_LIMIT = 200;

function isPickableResourceNode(node: DstuNode): boolean {
  if (isInternalMemoryVfsNode(node)) return false;
  return node.type === 'folder' || node.type === 'mindmap' || isValidVfsResourceType(node.type);
}

// Mixed host searches can return a PDF in both textbook and file results.
// Keep the first pickable representation. Pagination still uses raw counts.
function appendPickerItems(previous: DstuNode[], page: DstuNode[]): DstuNode[] {
  const byId = new Map(previous.map(node => [node.id, node]));
  for (const node of page) {
    if (!byId.has(node.id) && isPickableResourceNode(node)) byId.set(node.id, node);
  }
  return [...byId.values()];
}

function duplicateNameDetails(items: DstuNode[], language: string) {
  const byName = new Map<string, DstuNode[]>();
  for (const node of items) {
    const group = byName.get(node.name);
    if (group) group.push(node);
    else byName.set(node.name, [node]);
  }
  const details = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const descriptions = group.map(node => {
      const size = node.size ?? node.metadata?.size;
      const folder = node.path?.slice(0, node.path.lastIndexOf('/'));
      return [
        typeof size === 'number' && size.toLocaleString(language, { style: 'unit', unit: 'byte' }),
        folder,
        node.updatedAt && new Date(node.updatedAt).toLocaleString(language, { dateStyle: 'short', timeStyle: 'short' }),
      ].filter(Boolean).join(' · ');
    });
    group.forEach((node, i) => {
      const detail = descriptions[i];
      const tied = descriptions.indexOf(detail) !== descriptions.lastIndexOf(detail);
      details.set(node.id, tied ? [detail, node.id].filter(Boolean).join(' · ') : detail);
    });
  }
  return details;
}

function getResourceNodeIcon(node: DstuNode): Icon {
  if (node.type === 'folder') return Folder;
  if (node.type === 'mindmap' || node.previewType === 'mindmap') return TreeStructure;
  if (node.type === 'note') return NotePencil;
  if (node.type === 'exam' || node.previewType === 'exam') return Exam;
  if ((node.type as string) === 'card' || node.previewType === 'card') return Cards;
  if (node.type === 'essay') return Article;
  if (node.type === 'translation') return Translate;

  const rawMime = typeof node.metadata?.mimeType === 'string'
    ? node.metadata.mimeType
    : mimeTypeFromFileName(node.name);
  if (node.type === 'image' || node.previewType === 'image' || rawMime?.startsWith('image/')) {
    return Image;
  }
  if (
    node.type === 'textbook'
    || node.previewType === 'pdf'
    || rawMime === 'application/pdf'
    || /\.pdf$/i.test(node.name)
  ) {
    return FilePdf;
  }
  return FileText;
}

async function attachResource(
  store: StoreApi<ChatStore>,
  node: DstuNode,
  signal: AbortSignal,
  effectiveChatModelId?: string | null,
) {
  const { type, name, metadata } = node;
  if (isInternalMemoryVfsNode(node)) return false;
  if (type !== 'mindmap' && !isValidVfsResourceType(type)) return false;
  const sourceId = node.sourceId || node.id;
  const refs = await vfsRefApi.getResourceRefsV2([sourceId], false, 1);
  if (!refs.ok) throw new Error(refs.error.toUserMessage());
  if (!refs.value.refs.length || signal.aborted) return false;

  const mimeType = (typeof metadata?.mimeType === 'string' && metadata.mimeType)
    || mimeTypeFromFileName(name)
    || (type === 'textbook' ? 'application/pdf' : 'application/octet-stream');
  const mediaType = getAttachmentMediaType(mimeType, name);
  const { modelId, model2OverrideId } = store.getState().chatParams;
  const resolvedModelId = effectiveChatModelId !== undefined ? effectiveChatModelId : modelId;
  const [resource, multimodal, processing] = await Promise.all([
    resourceStoreApi.createOrReuse({
      type,
      data: JSON.stringify(refs.value),
      sourceId,
      metadata: { ...metadata, name },
    }),
    isCurrentChatModelMultimodal(resolvedModelId, model2OverrideId),
    fetchLibraryAttachmentProcessing({ mimeType, name, sourceId }),
  ]);
  if (signal.aborted) return false;

  const injectModes = buildDefaultInjectModes(mediaType, { multimodal });
  const state = store.getState();
  state.addContextRef({
    resourceId: resource.resourceId,
    hash: resource.hash,
    typeId: type,
    displayName: name,
    injectModes,
  });
  state.addAttachment({
    id: crypto.randomUUID(),
    name,
    type: mediaType === 'image' || type === 'image' ? 'image' : 'document',
    mimeType,
    size: node.size ?? 0,
    status: 'ready',
    resourceId: resource.resourceId,
    sourceId,
    injectModes,
    previewUrl: typeof metadata?.previewUrl === 'string' ? metadata.previewUrl : undefined,
    ...processing,
  });
  return true;
}

export function ComposerResourcePicker({
  store,
  effectiveChatModelId,
  onClose,
}: {
  store: StoreApi<ChatStore>;
  effectiveChatModelId?: string | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation(['chatV2', 'learningHub', 'common', 'notes']);
  const isMobileSheet = useIsMobile();
  const titleId = useId();
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebounce(query, 200);
  const queryPending = query.trim() !== debouncedQuery.trim();
  const [folders, setFolders] = useState<DstuNode[]>([]);
  const [items, setItems] = useState<DstuNode[] | null>(null);
  const details = useMemo(() => duplicateNameDetails(items ?? [], i18n.language), [items, i18n.language]);
  const [nextOffset, setNextOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const loadScopeRef = useRef(0);
  const currentFolder = folders.at(-1);
  const parentTitle = folders.length > 1
    ? folders[folders.length - 2]!.name
    : t('chatV2:inputBar.resourceLibrary');
  const folderId = currentFolder?.id ?? 'root';

  useEffect(() => {
    return () => pending.current?.abort();
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (queryPending) return;
    const scopeId = ++loadScopeRef.current;
    const keyword = debouncedQuery.trim();
    const isSubfolder = !keyword && folderId !== 'root';
    const load = keyword
      ? dstu.search(keyword, { limit: COMPOSER_PICKER_FOLDER_LIMIT })
      : isSubfolder
        ? dstu.list('/', { folderId, limit: COMPOSER_PICKER_FOLDER_LIMIT, offset: 0 })
        : dstu.list('/', { folderId });
    void load.then((result) => {
      if (cancelled || loadScopeRef.current !== scopeId) return;
      if (!result.ok) {
        setLoadError(result.error.toUserMessage());
        setHasMore(false);
        return;
      }
      setItems(appendPickerItems([], result.value));
      setNextOffset(result.value.length);
      setHasMore(isSubfolder && result.value.length >= COMPOSER_PICKER_FOLDER_LIMIT);
    });
    return () => { cancelled = true; };
  }, [folderId, debouncedQuery, queryPending]);

  const resetListingState = () => {
    setItems(null);
    setNextOffset(0);
    setHasMore(false);
    setLoadError(null);
  };

  const handleNavigateBack = () => {
    resetListingState();
    if (query) setQuery('');
    setFolders((path) => path.slice(0, -1));
  };

  const handleClearQuery = () => {
    resetListingState();
    setQuery('');
  };

  const loadMore = async () => {
    if (loadingMore || busy || !hasMore || debouncedQuery.trim() || folderId === 'root') return;
    const scopeId = loadScopeRef.current;
    setLoadingMore(true);
    try {
      const result = await dstu.list('/', {
        folderId,
        limit: COMPOSER_PICKER_FOLDER_LIMIT,
        offset: nextOffset,
      });
      if (loadScopeRef.current !== scopeId) return;
      if (!result.ok) {
        setLoadError(result.error.toUserMessage());
        return;
      }
      setItems((prev) => appendPickerItems(prev ?? [], result.value));
      setNextOffset((prev) => prev + result.value.length);
      setHasMore(result.value.length >= COMPOSER_PICKER_FOLDER_LIMIT);
    } finally {
      if (loadScopeRef.current === scopeId) {
        setLoadingMore(false);
      }
    }
  };

  const select = async (node: DstuNode) => {
    if (pending.current) return;
    if (node.type === 'folder') {
      setQuery('');
      resetListingState();
      setFolders((path) => [...path, node]);
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const added = await attachResource(store, node, controller.signal, effectiveChatModelId);
      if (controller.signal.aborted) return;
      if (!added) {
        showGlobalNotification('warning', t('notes:reference.resource_not_found'));
        return;
      }
      showGlobalNotification('success', t('notes:reference.to_chat_success'));
      onClose();
    } catch (error) {
      if (!controller.signal.aborted) showGlobalNotification('error', t('notes:reference.to_chat_failed'), getErrorMessage(error));
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <DsDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      showClose={false}
      maxWidth="max-w-md"
      aria-labelledby={titleId}
    >
      <div
        data-testid="composer-resource-picker-header"
        className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3.5"
      >
        {currentFolder ? (
          <DsButton
            variant="ghost"
            size="sm"
            aria-label={t('common:back')}
            onClick={handleNavigateBack}
            disabled={busy}
            className="-ml-1.5 min-w-0 max-w-full !justify-start gap-1.5 !rounded-md !border-0 !bg-transparent !px-1.5 text-left !font-normal text-foreground hover:!bg-muted/50"
          >
            <span className="flex shrink-0 items-center text-muted-foreground">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </span>
            <span className="flex min-w-0 items-center gap-1 text-sm">
              <span className="max-w-24 shrink-0 truncate text-muted-foreground">
                {parentTitle}
              </span>
              <span className="shrink-0 text-muted-foreground/50" aria-hidden="true">/</span>
              <span id={titleId} className="min-w-0 truncate font-semibold text-foreground">
                {currentFolder.name}
              </span>
            </span>
          </DsButton>
        ) : (
          <h3 id={titleId} className="min-w-0 truncate text-sm font-semibold text-foreground">
            {t('chatV2:inputBar.resourceLibrary')}
          </h3>
        )}
        {isMobileSheet && (
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={t('common:actions.close')}
            onClick={onClose}
            className="-mr-2 shrink-0 !border-0 !bg-transparent text-muted-foreground hover:!bg-muted/50 hover:text-foreground"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </DsButton>
        )}
      </div>

      <div className="shrink-0 px-3 pt-2.5 pb-2">
        <div className="relative flex h-9 items-center rounded-lg border border-border/70 bg-muted/30 transition-colors focus-within:border-border focus-within:bg-background">
          <MagnifyingGlass
            className="pointer-events-none ml-2.5 h-4 w-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <input
            type="search"
            aria-label={t('learningHub:finder.search.title')}
            placeholder={t('learningHub:finder.search.placeholder')}
            value={query}
            disabled={busy}
            onChange={(event) => {
              resetListingState();
              setQuery(event.currentTarget.value);
            }}
            className={cn(
              'ds-search-input h-full min-w-0 flex-1 bg-transparent pl-2 text-base text-foreground placeholder:text-muted-foreground/60 outline-none disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm [@media(pointer:coarse)]:text-lg [&::-webkit-search-cancel-button]:hidden',
              query ? 'pr-9' : 'pr-2.5',
              coarseHitClassFor36,
            )}
          />
          {query.length > 0 && !busy && (
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t('chatV2:common.clearSearch')}
              onClick={handleClearQuery}
              className="absolute right-0 top-1/2 z-10 -translate-y-1/2 !border-0 !bg-transparent text-muted-foreground hover:!bg-transparent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </DsButton>
          )}
        </div>
      </div>

      <div
        className="min-h-0 flex-1 pb-2"
        aria-busy={busy || loadingMore || (!items && !loadError)}
      >
        {loadError ? (
          <p role="alert" className="px-3.5 py-6 text-center text-sm text-destructive">
            {loadError}
          </p>
        ) : items === null ? (
          <p role="status" className="px-3.5 py-6 text-center text-sm text-muted-foreground">
            {t('common:loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="px-3.5 py-6 text-center text-sm text-muted-foreground">
            {t('learningHub:finder.search.noResults')}
          </p>
        ) : (
          <ScrollArea className="max-h-72 sm:max-h-80" viewportClassName="pr-0">
            <ul className="divide-y divide-border/40 border-t border-border/40">
              {items.map((node) => {
                const ItemIcon = getResourceNodeIcon(node);
                const isFolder = node.type === 'folder';
                const detail = details.get(node.id);
                const label = detail ? `${node.name} · ${detail}` : node.name;
                return (
                  <li key={node.id} data-resource-type={node.type}>
                    <DsButton
                      variant="ghost"
                      size="lg"
                      className="group !h-auto w-full min-w-0 !justify-start gap-2.5 !rounded-none !border-0 !bg-transparent !px-3.5 py-2.5 text-left !font-normal hover:!bg-muted/40 active:!bg-muted/60"
                      onClick={() => { void select(node); }}
                      disabled={busy}
                      aria-label={label}
                      title={label}
                    >
                      <span
                        data-slot="leading-icon"
                        className="flex shrink-0 items-center text-muted-foreground"
                      >
                        <ItemIcon className="h-4 w-4" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                        <ComposerResourceName name={node.name} />
                        {detail && (
                          <span className="mt-0.5 block whitespace-normal text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {detail}
                          </span>
                        )}
                      </span>
                      <span
                        data-slot="trailing-indicator"
                        className="flex shrink-0 items-center text-muted-foreground/60 transition-colors group-hover:text-muted-foreground"
                      >
                        {isFolder ? (
                          <CaretRight className="!h-4 !w-4" aria-hidden="true" />
                        ) : (
                          <Plus className="!h-3.5 !w-3.5" aria-hidden="true" />
                        )}
                      </span>
                    </DsButton>
                  </li>
                );
              })}
            </ul>
            {hasMore && (
              <div className="border-t border-border/40 px-3 pt-2">
                <DsButton
                  variant="ghost"
                  size="sm"
                  className="w-full !justify-center !border-0 !bg-transparent text-xs text-muted-foreground hover:!bg-muted/40 hover:text-foreground"
                  disabled={busy || loadingMore}
                  onClick={() => { void loadMore(); }}
                >
                  {loadingMore ? t('common:loading') : t('learningHub:resourceView.loadMore')}
                </DsButton>
              </div>
            )}
          </ScrollArea>
        )}
      </div>
    </DsDialog>
  );
}
