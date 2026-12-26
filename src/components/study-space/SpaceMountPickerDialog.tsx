import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowLeft,
  Check,
  CircleNotch,
  FileText,
  FolderSimple,
  LinkSimple,
} from '@phosphor-icons/react';
import { DsDialog, DsDialogBody } from '@/components/ui/DsDialog';
import { DsButton } from '@/components/ui/DsButton';
import { Badge } from '@/components/ui/shad/Badge';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dstu, type DstuNode } from '@/dstu';
import { checkPreviewSource } from '@/dstu/previewFile';
import type { SessionGroup } from '@/features/chat/types/group';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import type { StudySpace, StudySpaceMount } from '@/shared/study-space/types';
import { toSpaceMountItemType } from '@/shared/study-space/studySpaceApi';
import { useActiveStudySpace } from './useActiveStudySpace';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { stripEmojiText } from '@/shared/study-space/spaceCountdown';

function MountName({ name }: { name: string }) {
  const parts = splitFilenameForMiddleEllipsis(name);
  if (!parts) return <span className="block min-w-0 truncate" title={name}>{name}</span>;
  return (
    <span className="flex min-w-0" title={name}>
      <span className="sr-only">{name}</span>
      <span aria-hidden="true" className="min-w-0 truncate">{parts.head}</span>
      <span aria-hidden="true" className="shrink-0 whitespace-pre">{parts.tail}</span>
    </span>
  );
}

export interface MountableItemTarget {
  itemId: string;
  itemType: string;
  title: string;
  canonicalFolderId?: string | null;
}

export interface SpaceMountPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Mode A: Mount a known item (from Learning Hub context menu) into a chosen Study Space */
  item?: MountableItemTarget | null;
  /** Mode B: Pick a VFS item/folder from another folder to mount into a known target Study Space */
  targetSpace?: Pick<StudySpace, 'spaceId' | 'name' | 'rootFolderId' | 'mountedResourceIds'> | null;
  onMounted?: (mount: StudySpaceMount) => void;
}

export const SpaceMountPickerDialog: React.FC<SpaceMountPickerDialogProps> = ({
  open,
  onOpenChange,
  item,
  targetSpace,
  onMounted,
}) => {
  const { t } = useTranslation(['learningHub', 'chatV2', 'common']);
  const { spaces, loading } = useActiveStudySpace();
  const mountItemToSpace = useStudySpaceStore((s) => s.mountItemToSpace);

  const [explicitSpaceId, setExplicitSpaceId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const pendingMount = React.useRef<symbol | null>(null);

  const [spaceLoad, setSpaceLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [spaceRetry, setSpaceRetry] = useState(0);

  // Mode B browser state
  const [browseStack, setBrowseStack] = useState<Array<{ id: string; label: string }>>([]);
  const browseFolderId = browseStack.at(-1)?.id;
  const [browseNodes, setBrowseNodes] = useState<DstuNode[]>([]);
  const [browseFailed, setBrowseFailed] = useState(false);
  const [browseRetry, setBrowseRetry] = useState(0);
  const [browseLoading, setBrowseLoading] = useState(false);

  // Ensure spaces are hydrated even if Learning Hub was opened before Chat sidebar
  useEffect(() => {
    if (!open || !item?.itemId || spaces.length > 0) {
      setSpaceLoad('ready');
      return;
    }
    let cancelled = false;
    setSpaceLoad('loading');
    invoke<SessionGroup[]>('chat_v2_list_groups', { status: 'active' })
      .then(async (groups) => {
        if (cancelled) return;
        if (!Array.isArray(groups)) {
          setSpaceLoad('failed');
          return;
        }
        if (groups.length > 0) await useStudySpaceStore.getState().hydrateFromGroups(groups);
        if (!cancelled) setSpaceLoad('ready');
      })
      .catch(() => {
        if (!cancelled) setSpaceLoad('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [open, item?.itemId, spaces.length, spaceRetry]);

  const candidateSpaces = useMemo(() => {
    if (!item) return spaces;
    return spaces.filter((space) => {
      if (!space.rootFolderId) return false;
      if (item.canonicalFolderId && space.rootFolderId === item.canonicalFolderId) {
        return false;
      }
      if (item.itemType === 'folder' && space.rootFolderId === item.itemId) {
        return false;
      }
      return true;
    });
  }, [item, spaces]);

  // Only the suggested destination follows incoming metadata. An explicit
  // choice that disappears must not silently redirect a write to another space.
  const selectedSpace = explicitSpaceId !== null
    ? candidateSpaces.find((space) => space.spaceId === explicitSpaceId)
    : candidateSpaces.find((space) => item && !space.mountedResourceIds.includes(item.itemId)) ??
      candidateSpaces[0];

  React.useLayoutEffect(() => {
    setExplicitSpaceId(null);
    setBrowseStack([]);
    setBrowseNodes([]);
    setSubmitting(false);
    return () => {
      pendingMount.current = null;
    };
  }, [open, item?.itemId, item?.itemType, targetSpace?.spaceId, targetSpace?.rootFolderId]);

  const browseRoot = !item ? targetSpace?.rootFolderId : undefined;
  // Mode B: Load VFS directory listing for picking an item to mount into targetSpace
  React.useLayoutEffect(() => {
    if (!open || !browseRoot) return;
    let cancelled = false;
    setBrowseLoading(true);
    setBrowseFailed(false);
    // Let a space switch reset the stack before dispatching the old folder's request.
    Promise.resolve()
      .then(() => {
        if (cancelled) return;
        return browseFolderId
          ? dstu.list(`/${browseFolderId}`, { folderId: browseFolderId })
          : dstu.list('/');
      })
      .then((res) => {
        if (cancelled || !res) return;
        if (res.ok) {
          const filtered = res.value.filter(
            (node) => node.id !== browseRoot,
          );
          setBrowseNodes(filtered);
        } else {
          setBrowseFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setBrowseFailed(true);
      })
      .finally(() => {
        if (!cancelled) setBrowseLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [browseFolderId, browseRetry, browseRoot, open, targetSpace?.spaceId]);

  const mountResource = useCallback(async (
    space: NonNullable<SpaceMountPickerDialogProps['targetSpace']>,
    itemId: string,
    itemType: string,
  ) => {
    if (!open || pendingMount.current || !space.rootFolderId ||
      space.mountedResourceIds.includes(itemId)) return;

    const request = Symbol();
    pendingMount.current = request;
    setSubmitting(true);
    try {
      const check = checkPreviewSource(itemId, { includeAttachments: true });
      if (check) {
        const status = await check;
        if (pendingMount.current !== request) return;
        if (item && useStudySpaceStore.getState().getStudySpace(space.spaceId)?.rootFolderId !== space.rootFolderId) {
          showGlobalNotification('error', t('learningHub:spaceMount.chooseAnotherSpace'));
          return;
        }
        if (status !== 'available') {
          showGlobalNotification('error', t(status === 'missing'
            ? 'learningHub:error.resourceNotFound'
            : 'learningHub:error.loadFailedRetry'));
          return;
        }
      }
      const mount = await mountItemToSpace({
        spaceId: space.spaceId,
        targetFolderId: space.rootFolderId,
        itemType: toSpaceMountItemType(itemType),
        itemId,
      });
      if (pendingMount.current !== request) return;
      showGlobalNotification(
        'success',
        t('learningHub:spaceMount.mountSuccess', {
          name: stripEmojiText(space.name) || t('learningHub:spaceMount.untitledSpace'),
        }),
      );
      onMounted?.(mount);
      onOpenChange(false);
    } catch (error: unknown) {
      if (pendingMount.current === request) {
        showGlobalNotification('error', getErrorMessage(error));
      }
    } finally {
      if (pendingMount.current === request) {
        pendingMount.current = null;
        setSubmitting(false);
      }
    }
  }, [item, mountItemToSpace, onMounted, onOpenChange, open, t]);

  return (
    <DsDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && pendingMount.current) return;
        onOpenChange(next);
      }}
      closeOnOverlay={!submitting}
      showClose={!submitting}
      maxWidth="max-w-[480px]"
      aria-label={t('learningHub:spaceMount.pickerTitle')}
      className="rounded-[var(--radius-card)] p-0 overflow-hidden"
    >
      <div className="flex min-h-0 flex-col">
        <div className="shrink-0 border-b border-border/35 px-5 py-4 pr-12 [@media(max-height:400px)]:py-2">
          <div className="flex items-center gap-2">
            <LinkSimple size={16} className="shrink-0 text-foreground" />
            <h2 className="text-base font-semibold text-foreground">
              {t('learningHub:spaceMount.pickerTitle')}
            </h2>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground [@media(max-height:400px)]:hidden">
            {t('learningHub:spaceMount.pickerSubtitle')}
          </p>
          {item ? (
            <div className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded bg-muted/60 px-2 py-1 text-xs text-foreground">
              {item.itemType === 'folder' ? (
                <FolderSimple size={13} className="shrink-0 text-muted-foreground" />
              ) : (
                <FileText size={13} className="shrink-0 text-muted-foreground" />
              )}
              <MountName
                name={stripEmojiText(item.title) ||
                  (item.itemType === 'folder'
                    ? t('learningHub:spaceMount.untitledFolder')
                    : t('learningHub:spaceMount.untitledItem'))}
              />
            </div>
          ) : targetSpace ? (
            <p className="mt-1 text-sm font-medium">
              <MountName name={stripEmojiText(targetSpace.name) || t('learningHub:spaceMount.untitledSpace')} />
            </p>
          ) : null}
        </div>

        <DsDialogBody className="max-h-[320px]">
          <div className="py-2">
            {item && explicitSpaceId && !selectedSpace && candidateSpaces.length > 0 && (
              <p role="status" className="mb-2 text-sm text-muted-foreground">
                {t('learningHub:spaceMount.chooseAnotherSpace')}
              </p>
            )}
            {item ? (
              spaceLoad === 'failed' && spaces.length === 0 ? (
                <div role="status" className="flex flex-wrap items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
                  {t('learningHub:spaceMount.loadSpacesFailed')}
                  <DsButton variant="ghost" size="sm" onClick={() => setSpaceRetry((n) => n + 1)}>
                    {t('common:retry')}
                  </DsButton>
                </div>
              ) : (loading || spaceLoad === 'loading') && candidateSpaces.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                  <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
                  <span>{t('common:loading')}</span>
                </div>
              ) : candidateSpaces.length === 0 ? (
                <div className="py-8 text-center text-sm text-muted-foreground">
                  {t('learningHub:spaceMount.noSpacesAvailable')}
                </div>
              ) : (
                <div className="divide-y divide-border/35">
                  {candidateSpaces.map((space) => {
                    const alreadyMounted = space.mountedResourceIds.includes(item.itemId);
                    const isSelected = selectedSpace?.spaceId === space.spaceId;
                    const cleanSpaceName =
                      stripEmojiText(space.name) || t('learningHub:spaceMount.untitledSpace');
                    const cleanDescription = space.description
                      ? stripEmojiText(space.description)
                      : '';
                    const subtitleParts: string[] = [];
                    if (cleanDescription) {
                      subtitleParts.push(cleanDescription);
                    }
                    if (space.mountedResourceIds.length > 0) {
                      subtitleParts.push(
                        t('learningHub:spaceMount.mountedCount', {
                          count: space.mountedResourceIds.length,
                        }),
                      );
                    }
                    if (space.examDate) {
                      subtitleParts.push(
                        t('learningHub:spaceMount.examDateLabel', { date: space.examDate }),
                      );
                    }
                    const spaceSubtitle = subtitleParts.join(' · ');
                    return (
                      <DsButton
                        variant="nav"
                        key={space.spaceId}
                        type="button"
                        aria-pressed={isSelected}
                        disabled={submitting}
                        onClick={() => setExplicitSpaceId(space.spaceId)}
                        className={cn(
                          '!justify-between !rounded-none px-3.5 py-2.5 transition-colors',
                          isSelected
                            ? '!bg-[var(--surface-elevated)] !text-foreground'
                            : 'hover:bg-[var(--interactive-hover)] text-foreground/90',
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--brand-primary)]"
                            style={
                              space.color ? { backgroundColor: space.color } : undefined
                            }
                          />
                          <div className="min-w-0">
                            <div className="text-sm font-medium">
                              <MountName name={cleanSpaceName} />
                            </div>
                            {spaceSubtitle ? (
                              <div className="truncate text-2xs tabular-nums text-muted-foreground">
                                {spaceSubtitle}
                              </div>
                            ) : null}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {alreadyMounted ? (
                            <Badge variant="secondary" className="text-2xs">
                              {t('learningHub:spaceMount.alreadyMounted')}
                            </Badge>
                          ) : null}
                          {isSelected ? (
                            <Check size={15} className="text-foreground" />
                          ) : null}
                        </div>
                      </DsButton>
                    );
                  })}
                </div>
              )
            ) : targetSpace ? (
              <div className="space-y-2">
                {browseStack.length > 0 ? (
                  <div className="flex items-start gap-2">
                    <DsButton
                      key={browseFolderId}
                      autoFocus
                      variant="ghost"
                      size="sm"
                      type="button"
                      disabled={submitting}
                      onClick={() => setBrowseStack((prev) => prev.slice(0, -1))}
                      className="gap-1.5 text-xs"
                    >
                      <ArrowLeft size={13} />
                      <span>{t('common:back')}</span>
                    </DsButton>
                    <p role="status" className="min-w-0 self-center text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {browseStack.map(({ label }) => label).join(' / ')}
                    </p>
                  </div>
                ) : null}

                {browseLoading ? (
                  <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                    <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
                    <span>{t('common:loading')}</span>
                  </div>
                ) : browseFailed ? (
                  <div role="status" className="flex flex-wrap items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
                    {t('chatV2:studySpace.mounts.loadFailed')}
                    <DsButton variant="ghost" size="sm" onClick={() => setBrowseRetry((n) => n + 1)}>
                      {t('common:retry')}
                    </DsButton>
                  </div>
                ) : browseNodes.length === 0 ? (
                  <div className="py-6 text-center text-sm text-muted-foreground">
                    {t('chatV2:studySpace.mounts.empty')}
                  </div>
                ) : (
                  <div className="divide-y divide-border/35">
                    {browseNodes.map((node) => {
                      const alreadyMounted = targetSpace.mountedResourceIds.includes(
                        node.id,
                      );
                      const isFolder = node.type === 'folder';
                      const nodeName = stripEmojiText(node.name) || (isFolder
                        ? t('learningHub:spaceMount.untitledFolder')
                        : t('learningHub:spaceMount.untitledItem'));
                      return (
                        <div
                          key={node.id}
                          className="flex items-center justify-between gap-2 py-1 text-sm"
                        >
                          <DsButton
                            variant="nav"
                            type="button"
                            disabled={submitting || (!isFolder && alreadyMounted)}
                            onClick={() => {
                              if (isFolder) {
                                setBrowseStack((prev) => [...prev, { id: node.id, label: nodeName }]);
                              } else if (!alreadyMounted) {
                                void mountResource(targetSpace, node.id, node.type);
                              }
                            }}
                            className="flex-1 !px-0 hover:underline"
                          >
                            {isFolder ? (
                              <FolderSimple
                                size={15}
                                className="shrink-0 text-muted-foreground"
                              />
                            ) : (
                              <FileText
                                size={15}
                                className="shrink-0 text-muted-foreground"
                              />
                            )}
                            <MountName name={nodeName} />
                          </DsButton>

                          {alreadyMounted ? (
                            <Badge variant="secondary" className="shrink-0 text-2xs">
                              {t('learningHub:spaceMount.alreadyMounted')}
                            </Badge>
                          ) : (
                            <DsButton
                              variant="ghost"
                              size="sm"
                              type="button"
                              disabled={submitting}
                              onClick={() => void mountResource(targetSpace, node.id, node.type)}
                              aria-label={`${t('chatV2:studySpace.mounts.add')} · ${nodeName}`}
                              className="min-w-[var(--touch-target-size)] !px-2 text-xs"
                            >
                              <span className="sm:hidden">{t('common:add')}</span>
                              <span className="hidden sm:inline">{t('chatV2:studySpace.mounts.add')}</span>
                            </DsButton>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </DsDialogBody>

        {item ? (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/35 px-5 py-3">
            <DsButton
              variant="ghost"
              size="sm"
              type="button"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t('common:cancel')}
            </DsButton>
            <DsButton
              variant="primary"
              size="sm"
              type="button"
              disabled={
                submitting ||
                loading ||
                !selectedSpace ||
                selectedSpace.mountedResourceIds.includes(item.itemId)
              }
              aria-busy={loading || submitting}
              onClick={() => {
                if (selectedSpace && !loading) void mountResource(selectedSpace, item.itemId, item.itemType);
              }}
              className="gap-1.5"
            >
              {submitting ? (
                <CircleNotch size={13} className="animate-spin motion-reduce:animate-none" />
              ) : (
                <LinkSimple size={13} />
              )}
              <span>{t('chatV2:studySpace.mounts.add')}</span>
            </DsButton>
          </div>
        ) : null}
      </div>
    </DsDialog>
  );
};

export default SpaceMountPickerDialog;
