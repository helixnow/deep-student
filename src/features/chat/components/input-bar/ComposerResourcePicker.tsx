import { ComposerResourceName } from './ComposerResourceName';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Article,
  Cards,
  CaretRight,
  Check,
  CircleNotch,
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
import { useStore, type StoreApi } from 'zustand';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog } from '@/components/ui/DsDialog';
import { coarseHitClassFor36 } from '@/components/ui/coarseHit';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dstu, isInternalMemoryVfsNode, type DstuNode } from '@/dstu';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { mimeTypeFromFileName } from '@/hooks/useTauriDragAndDrop';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { pMap } from '@/utils/concurrency';
import type { ChatStore } from '../../core/types';
import { isValidVfsResourceType } from '../../context/types';
import { vfsRefApi } from '../../context/vfsRefApi';
import { isCurrentChatModelMultimodal } from '../../hooks/useAvailableModels';
import { resourceStoreApi } from '../../resources';
import { buildDefaultInjectModes, getAttachmentMediaType } from './injectModeUtils';
import { fetchLibraryAttachmentProcessing } from './libraryAttachmentProcessing';
import {
  getPickerFolder,
  useComposerResourceListing,
  usePickerNameDetails,
  type PickerNameDetail,
} from './useComposerResourceListing';

export { COMPOSER_PICKER_FOLDER_LIMIT } from './useComposerResourceListing';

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

async function readReference(sourceId: string) {
  const result = await vfsRefApi.getResourceRefsV2([sourceId], false, 1);
  if (!result.ok) throw new Error(result.error.toUserMessage());
  const [ref] = result.value.refs;
  if (result.value.refs.length !== 1 || ref?.sourceId !== sourceId) return null;
  return result.value;
}

async function hasRestoredReference(store: StoreApi<ChatStore>, node: DstuNode, signal: AbortSignal) {
  const { attachments, pendingContextRefs } = store.getState();
  // A restored note can have a context chip without an attachment. The wrapper
  // ID changes with each revision, but both versions resolve to the live source.
  const linked = new Set(attachments.filter(item => item.sourceId).map(item => item.resourceId));
  const restored = pendingContextRefs.filter(ref => ref.typeId === node.type
    && !ref.isSticky && !ref.autoLoaded && !linked.has(ref.resourceId));
  const sourceId = node.sourceId || node.id;
  const matches = await pMap(restored, async ref => {
    if (signal.aborted) return false;
    // One unreadable old wrapper must not block the rest of the draft.
    const resource = await resourceStoreApi.get(ref.resourceId).catch(() => null);
    return resource?.sourceId === sourceId && store.getState().pendingContextRefs.includes(ref);
  }, 4);
  return matches.some(Boolean);
}

async function attachResource(
  store: StoreApi<ChatStore>,
  node: DstuNode,
  signal: AbortSignal,
  effectiveChatModelId?: string | null,
  detail?: PickerNameDetail,
) {
  const { type } = node;
  if (type !== 'mindmap' && !isValidVfsResourceType(type)) return 'missing';
  const sourceId = node.sourceId || node.id;
  const [refs, duplicate] = await Promise.all([
    readReference(sourceId), hasRestoredReference(store, node, signal),
  ]);
  if (!refs || signal.aborted) return 'missing';
  if (duplicate) return 'duplicate';
  const [source] = refs.refs;
  // DSTU supplies a readable display name for opaque mobile document IDs.
  // Look up the same ID, never the old path, when the stored title differs.
  const refreshed = source.name && source.name !== node.name ? await dstu.get('/' + sourceId) : null;
  if (signal.aborted) return 'missing';
  const updated = refreshed?.ok && refreshed.value.id === sourceId ? refreshed.value : undefined;
  const name = updated?.name || source.name || node.name;
  const metadata = node.metadata;
  if (isInternalMemoryVfsNode({ name, path: node.path })) return 'missing';

  const size = updated?.size ?? node.size ?? (typeof metadata?.size === 'number' ? metadata.size : 0);
  const mimeType = (typeof metadata?.mimeType === 'string' && metadata.mimeType)
    || mimeTypeFromFileName(name)
    || (type === 'textbook' ? 'application/pdf' : 'application/octet-stream');
  const mediaType = getAttachmentMediaType(mimeType, name);
  const { modelId, model2OverrideId } = store.getState().chatParams;
  const resolvedModelId = effectiveChatModelId !== undefined ? effectiveChatModelId : modelId;
  const [resource, multimodal, processing] = await Promise.all([
    resourceStoreApi.createOrReuse({
      type,
      data: JSON.stringify(refs),
      sourceId,
      metadata: { ...metadata, name, mimeType, size },
    }),
    mediaType === 'pdf' && isCurrentChatModelMultimodal(resolvedModelId, model2OverrideId),
    fetchLibraryAttachmentProcessing({ mimeType, name, sourceId }),
  ]);
  if (signal.aborted) return 'missing';

  // A stored reference is only a wrapper. Its source can move, change or be
  // recycled while we create it or wait for PDF processing information.
  const folder = await getPickerFolder(node);
  if (signal.aborted || isInternalMemoryVfsNode({ name, path: folder })) return 'missing';
  const latest = await readReference(sourceId);
  if (signal.aborted || !latest) return 'missing';
  const [current] = latest.refs;
  if (current.resourceHash !== source.resourceHash || current.name !== source.name) return 'changed';

  const state = store.getState();
  if (state.attachments.some(item => item.sourceId === sourceId || item.resourceId === resource.resourceId)
    || state.pendingContextRefs.some(ref => ref.resourceId === resource.resourceId)) return 'duplicate';

  const injectModes = buildDefaultInjectModes(mediaType, {
    multimodal, readyModes: processing?.processingStatus?.readyModes,
  });
  const namesakes = state.attachments.filter(item => item.name === name);
  const cue = detail?.folder === folder ? detail.cue
    : detail || namesakes.length ? folder || sourceId : undefined;
  const fileCue = cue && namesakes.some(item => item.fileCue === cue) ? sourceId : cue;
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
    ...(fileCue ? { fileCue } : {}),
    type: mediaType === 'image' || type === 'image' ? 'image' : 'document',
    mimeType,
    size,
    status: 'ready',
    resourceId: resource.resourceId,
    sourceId,
    injectModes,
    previewUrl: typeof metadata?.previewUrl === 'string' ? metadata.previewUrl : undefined,
    ...processing,
    ...(mediaType === 'pdf' && processing?.status === 'processing' ? { autoSelectPdfMode: true } : {}),
  });
  return 'added';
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
  const searchRef = useRef<HTMLInputElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusFrom = useRef<number | null>(null);
  const [query, setQuery] = useState('');
  const [folders, setFolders] = useState<DstuNode[]>([]);
  const [addingId, setAddingId] = useState<string | null>(null);
  const busy = addingId !== null;
  const pending = useRef<AbortController | null>(null);
  const attachments = useStore(store, state => state.attachments);
  const attachedIds = useMemo(() => new Set(attachments.map(item => item.sourceId)), [attachments]);
  const currentFolder = folders.at(-1);
  const parentTitle = folders.length > 1
    ? folders[folders.length - 2]!.name
    : t('chatV2:inputBar.resourceLibrary');
  const folderId = currentFolder?.id ?? 'root';

  const listing = useComposerResourceListing(folderId, query);
  const { nextOffset, loadError, loadingMore, loadNext } = listing;
  const { items, details } = usePickerNameDetails(listing.items, i18n.language);

  useLayoutEffect(() => {
    if (focusFrom.current === null || loadingMore || (!items && !loadError)) return;
    const start = focusFrom.current;
    focusFrom.current = null;
    if (document.activeElement !== headerRef.current) return;
    const firstNewRow = listRef.current?.querySelector<HTMLButtonElement>(
      `li:nth-child(n+${start + 1}) button:enabled`,
    );
    firstNewRow?.focus();
  }, [items, loadingMore, loadError]);

  useLayoutEffect(() => {
    setAddingId(null);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [store]);

  const close = () => {
    pending.current?.abort();
    onClose();
  };

  const navigate = (path: DstuNode[]) => {
    headerRef.current?.focus();
    setQuery('');
    setFolders(path);
  };

  const select = async (node: DstuNode) => {
    if (pending.current) return;
    if (node.type === 'folder') {
      navigate([...folders, node]);
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setAddingId(node.id);
    try {
      const result = await attachResource(store, node, controller.signal, effectiveChatModelId, details.get(node.id));
      if (controller.signal.aborted) return;
      if (result !== 'added') {
        const message = result === 'duplicate' ? t('chatV2:inputBar.resourceAlreadyAdded')
          : result === 'changed' ? t('chatV2:inputBar.resourceChanged')
            : t('notes:reference.resource_not_found');
        showGlobalNotification('warning', message);
        return;
      }
      showGlobalNotification('success', t('notes:reference.to_chat_success'));
      onClose();
    } catch (error) {
      if (!controller.signal.aborted) showGlobalNotification('error', t('notes:reference.to_chat_failed'), getErrorMessage(error));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setAddingId(null);
      }
    }
  };

  return (
    <DsDialog
      open
      onOpenChange={(open) => { if (!open) close(); }}
      showClose={false}
      maxWidth="max-w-md"
      aria-labelledby={titleId}
    >
      <div
        ref={headerRef}
        tabIndex={-1}
        role="group"
        aria-labelledby={titleId}
        data-testid="composer-resource-picker-header"
        className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3.5"
      >
        {currentFolder ? (
          <DsButton
            variant="ghost"
            size="sm"
            aria-label={t('common:back')}
            onClick={() => navigate(folders.slice(0, -1))}
            disabled={busy}
            title={`${parentTitle} / ${currentFolder.name}`}
            className="-ml-1.5 min-w-0 shrink !justify-start gap-1.5 !rounded-md !border-0 !bg-transparent !px-1.5 text-left !font-normal text-foreground hover:!bg-muted/50"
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
        <DsButton
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t('common:actions.close')}
          onClick={close}
          className="-mr-2 shrink-0 !border-0 !bg-transparent text-muted-foreground hover:!bg-muted/50 hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </DsButton>
      </div>

      <div className="shrink-0 px-3 pt-2.5 pb-2">
        <div className="relative flex h-9 items-center rounded-lg border border-border/70 bg-muted/30 transition-colors focus-within:border-border focus-within:bg-background">
          <MagnifyingGlass
            className="pointer-events-none ml-2.5 h-4 w-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <input
            ref={searchRef}
            autoFocus={!isMobileSheet}
            type="search"
            aria-label={t('learningHub:finder.search.title')}
            placeholder={t('learningHub:finder.search.placeholder')}
            value={query}
            disabled={busy}
            onChange={(event) => setQuery(event.currentTarget.value)}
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
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
              className="absolute right-0 top-1/2 z-10 -translate-y-1/2 !border-0 !bg-transparent text-muted-foreground hover:!bg-transparent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </DsButton>
          )}
        </div>
      </div>

      <div
        className="flex min-h-0 flex-col pb-2"
        aria-busy={busy || loadingMore || (!items && !loadError)}
      >
        {!items && !loadError ? (
          <p role="status" className="px-3.5 py-6 text-center text-sm text-muted-foreground">
            {t('common:loading')}
          </p>
        ) : items?.length === 0 && nextOffset === null && !loadError ? (
          <p role="status" className="px-3.5 py-6 text-center text-sm text-muted-foreground">
            {t('learningHub:finder.search.noResults')}
          </p>
        ) : (
          <ScrollArea className="max-h-72 sm:max-h-80" viewportClassName="pr-0">
            <ul ref={listRef} className="divide-y divide-border/40 border-t border-border/40">
              {items?.map((node) => {
                const ItemIcon = getResourceNodeIcon(node);
                const isFolder = node.type === 'folder';
                const added = !isFolder && attachedIds.has(node.sourceId || node.id);
                const detail = details.get(node.id)?.label;
                const label = [node.name, detail, added && t('chatV2:inputBar.resourceAlreadyAdded')].filter(Boolean).join(' · ');
                return (
                  <li key={node.id} data-resource-type={node.type}>
                    <DsButton
                      variant="ghost"
                      size="lg"
                      className="group !h-auto min-h-11 w-full min-w-0 !justify-start gap-2.5 !rounded-none !border-0 !bg-transparent !px-3.5 py-2.5 text-left !font-normal hover:!bg-muted/40 active:!bg-muted/60"
                      onClick={() => { void select(node); }}
                      disabled={busy || added}
                      aria-busy={addingId === node.id || undefined}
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
                        {addingId === node.id ? (
                          <CircleNotch className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
                        ) : added ? (
                          <Check className="h-4 w-4 text-foreground" aria-hidden="true" />
                        ) : isFolder ? (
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
            {(loadError || nextOffset !== null) && (
              <div className="border-t border-border/40 px-3 pt-2">
                {loadError && (
                  <p role="alert" className="py-2 text-center text-sm text-destructive [overflow-wrap:anywhere]">
                    {loadError}
                  </p>
                )}
                <DsButton
                  variant="ghost"
                  size="sm"
                  className="w-full !justify-center !border-0 !bg-transparent text-xs text-muted-foreground hover:!bg-muted/40 hover:text-foreground"
                  disabled={busy || loadingMore}
                  onClick={event => {
                    // The retry/load-more button can disappear as soon as the page resolves.
                    if (event.detail === 0) {
                      focusFrom.current = items?.length ?? 0;
                      headerRef.current?.focus({ preventScroll: true });
                    }
                    loadNext();
                  }}
                >
                  {loadingMore ? t('common:loading') : loadError ? t('common:retry') : t('learningHub:resourceView.loadMore')}
                </DsButton>
              </div>
            )}
          </ScrollArea>
        )}
      </div>
    </DsDialog>
  );
}
