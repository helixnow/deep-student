import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import {
  Warning,
  Archive,
  Clock,
  CircleNotch,
  Chat,
  ArrowCounterClockwise,
  Trash,
} from '@phosphor-icons/react';

import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { GroupTitle } from '../settingsTabPrimitives';
import type { ChatSession } from '@/features/chat/types/session';
import { forgetDeletedSession, hasLocalSessionData } from '@/shared/chat/sessionStorage';
import type { SessionGroup } from '@/features/chat/types/group';

const ARCHIVED_SESSIONS_PAGE_SIZE = 200;

// The group command returns no deleted IDs. A row in this snapshot may
// already belong to a different topic in another window.
async function releaseDeletedGroupSessions(groupId: string, sessions: ChatSession[]) {
  const candidates = sessions.filter(session => {
    const marker = session.metadata?.groupArchivedBy;
    const owned = session.groupId === groupId
      || (marker && typeof marker === 'object' && 'groupId' in marker && marker.groupId === groupId);
    return owned && hasLocalSessionData(session.id);
  });
  await Promise.allSettled(candidates.map(async ({ id }) => {
    const remaining = await invoke<ChatSession | null>('chat_v2_get_session', { sessionId: id });
    if (remaining === null) forgetDeletedSession(id);
  }));
}

function formatSessionTime(value: string | undefined) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export const ChatSessionArchiveTab: React.FC = () => {
  const { t } = useTranslation(['data', 'common']);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [groups, setGroups] = useState<SessionGroup[]>([]);
  const [activeGroups, setActiveGroups] = useState<SessionGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const loadRevision = useRef(0);
  const pendingLoad = useRef(false);
  const [busySessions, setBusySessions] = useState<ReadonlySet<string>>(() => new Set());
  const [actionGroupId, setActionGroupId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [confirmingPermanentDeleteId, setConfirmingPermanentDeleteId] = useState<string | null>(null);
  const [confirmingPermanentDeleteGroupId, setConfirmingPermanentDeleteGroupId] = useState<string | null>(null);

  const archivedCount = sessions.length;
  const hasArchivedItems = archivedCount > 0 || groups.length > 0;

  const loadArchivedSessions = useCallback(async () => {
    const revision = ++loadRevision.current;
    pendingLoad.current = true;
    setConfirmingPermanentDeleteId(null);
    setConfirmingPermanentDeleteGroupId(null);
    setLoading(true);
    const loadAllArchivedSessions = async (): Promise<ChatSession[]> => {
      const allSessions: ChatSession[] = [];
      let offset = 0;
      while (true) {
        const page = await invoke<ChatSession[]>('chat_v2_list_sessions', {
          status: 'archived',
          limit: ARCHIVED_SESSIONS_PAGE_SIZE,
          offset,
        });
        if (revision !== loadRevision.current) return [];
        if (!Array.isArray(page)) throw new Error('Invalid session list');
        allSessions.push(...page);
        if (page.length < ARCHIVED_SESSIONS_PAGE_SIZE) break;
        offset += page.length;
      }
      return allSessions;
    };

    const [sessionsResult, archivedResult, activeResult] = await Promise.allSettled([
      loadAllArchivedSessions(),
      invoke<SessionGroup[]>('chat_v2_list_groups', { status: 'archived' }),
      invoke<SessionGroup[]>('chat_v2_list_groups', { status: 'active' }),
    ]);
    if (revision !== loadRevision.current) return;

    // A failed lookup must neither empty a good snapshot nor mask the other lists.
    if (sessionsResult.status === 'fulfilled') setSessions(sessionsResult.value);
    if (archivedResult.status === 'fulfilled' && Array.isArray(archivedResult.value)) {
      setGroups(archivedResult.value);
    }
    if (activeResult.status === 'fulfilled' && Array.isArray(activeResult.value)) {
      setActiveGroups(activeResult.value);
    }
    setLoadError([sessionsResult, archivedResult, activeResult].some(result =>
      result.status === 'rejected' || !Array.isArray(result.value)
    ));
    pendingLoad.current = false;
    setLoading(false);
  }, []);

  const invalidateLoad = useCallback(() => { loadRevision.current++; }, []);
  useRefreshOnReturn(loadArchivedSessions);

  useEffect(() => {
    let mounted = true;
    const reload = () => { if (mounted) void loadArchivedSessions(); };
    const listeners = [
      listen('chat-v2:sessions-updated', reload).catch(() => undefined),
      listen('chat-v2:groups-updated', reload).catch(() => undefined),
    ];
    window.addEventListener('ds-webui-reconnected', reload);
    reload();
    return () => {
      mounted = false;
      window.removeEventListener('ds-webui-reconnected', reload);
      pendingLoad.current = false;
      invalidateLoad();
      for (const subscription of listeners) void subscription.then(stop => stop?.());
    };
  }, [invalidateLoad, loadArchivedSessions]);

  const sessionCountLabel = useMemo(() => {
    return t('data:governance.archive_session_count', { count: archivedCount });
  }, [archivedCount, t]);

  const groupedSessions = useMemo(() => {
    const visibleGroups = new Map<string, SessionGroup>();

    groups.forEach((group) => visibleGroups.set(group.id, group));
    sessions.forEach((session) => {
      if (!session.groupId || visibleGroups.has(session.groupId)) return;
      const knownGroup = activeGroups.find((group) => group.id === session.groupId);
      if (knownGroup) {
        visibleGroups.set(knownGroup.id, knownGroup);
      }
    });

    const sortedGroups = Array.from(visibleGroups.values()).sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    const sessionMap = new Map<string, ChatSession[]>();

    sessions.forEach((session) => {
      if (!session.groupId) return;
      const groupSessions = sessionMap.get(session.groupId) ?? [];
      groupSessions.push(session);
      sessionMap.set(session.groupId, groupSessions);
    });

    const grouped = sortedGroups.map((group) => ({
      group,
      sessions: [...(sessionMap.get(group.id) ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    }));

    const groupIds = new Set(sortedGroups.map((group) => group.id));
    const ungrouped = sessions
      .filter((session) => !session.groupId || !groupIds.has(session.groupId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return { grouped, ungrouped };
  }, [groups, activeGroups, sessions]);

  const runSessionAction = useCallback(async (sessionId: string, operation: 'restore' | 'delete') => {
    if (busySessions.has(sessionId) || actionGroupId !== null) return;
    setConfirmingPermanentDeleteId(null);
    setConfirmingPermanentDeleteGroupId(null);
    setBusySessions(current => new Set(current).add(sessionId));
    try {
      if (operation === 'delete') {
        await invoke('chat_v2_delete_session', { sessionId });
        forgetDeletedSession(sessionId);
      } else {
        await invoke('chat_v2_restore_session', { sessionId });
      }
      setSessions(current => current.filter(session => session.id !== sessionId));
      // An in-flight snapshot may predate this write but include a different
      // device's changes. Replace it with a fresh read instead of discarding both.
      if (pendingLoad.current) void loadArchivedSessions();
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
      showGlobalNotification('success', operation === 'delete'
        ? t('data:governance.archive_delete_success')
        : t('data:governance.archive_restore_success'));
    } catch (error: unknown) {
      showGlobalNotification('error', operation === 'delete'
        ? t('data:governance.archive_delete_failed')
        : t('data:governance.archive_restore_failed'), getErrorMessage(error));
    } finally {
      setBusySessions(current => {
        const next = new Set(current);
        next.delete(sessionId);
        return next;
      });
    }
  }, [actionGroupId, busySessions, loadArchivedSessions, t]);

  const restoreGroup = useCallback(async (groupId: string) => {
    setConfirmingPermanentDeleteId(null);
    setConfirmingPermanentDeleteGroupId(null);
    setActionGroupId(groupId);
    try {
      await invoke('chat_v2_restore_group', { groupId });
      window.dispatchEvent(new CustomEvent('chat-v2:groups-updated'));
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
      await loadArchivedSessions();
      showGlobalNotification('success', t('data:governance.archive_restore_success'));
    } catch (error: unknown) {
      showGlobalNotification('error', t('data:governance.archive_restore_failed'), getErrorMessage(error));
    } finally {
      setActionGroupId(null);
    }
  }, [loadArchivedSessions, t]);

  const permanentlyDeleteGroup = useCallback(async (groupId: string) => {
    if (confirmingPermanentDeleteGroupId !== groupId) {
      setConfirmingPermanentDeleteId(null);
      setConfirmingPermanentDeleteGroupId(groupId);
      return;
    }

    setConfirmingPermanentDeleteId(null);
    setConfirmingPermanentDeleteGroupId(null);
    setActionGroupId(groupId);
    try {
      await invoke('chat_v2_delete_group', { groupId });
      window.dispatchEvent(new CustomEvent('chat-v2:groups-updated'));
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
      await Promise.all([loadArchivedSessions(), releaseDeletedGroupSessions(groupId, sessions)]);
      showGlobalNotification('success', t('data:governance.archive_delete_group_success'));
    } catch (error: unknown) {
      showGlobalNotification('error', t('data:governance.archive_delete_group_failed'), getErrorMessage(error));
    } finally {
      setActionGroupId(null);
    }
  }, [confirmingPermanentDeleteGroupId, loadArchivedSessions, sessions, t]);

  const renderSessionRow = useCallback((session: ChatSession, ownerGroup?: SessionGroup) => {
    const busy = busySessions.has(session.id);
    const groupBusy = Boolean(ownerGroup && actionGroupId === ownerGroup.id);
    const confirmingDelete = confirmingPermanentDeleteId === session.id;
    const restoreArchivedGroup = ownerGroup?.persistStatus === 'archived';
    const restoreLabel = restoreArchivedGroup
      ? t('data:governance.archive_restore_group')
      : t('data:governance.archive_restore');

    return (
      <div
        key={session.id}
        role="group"
        aria-label={session.title || t('data:governance.archive_untitled')}
        className="flex flex-wrap items-center justify-between gap-3 p-4"
      >
        <div className="min-w-0 flex-1 basis-48 space-y-1 [overflow-wrap:anywhere]">
          <div className="flex min-w-0 items-center gap-2">
            <Chat size={16} className="shrink-0 text-muted-foreground" />
            <p className="min-w-0 text-sm font-medium text-foreground" title={session.title}>
              {session.title || t('data:governance.archive_untitled')}
            </p>
          </div>
          {session.description ? (
            <p className="line-clamp-2 text-sm text-muted-foreground">
              {session.description}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>{session.mode}</span>
            <span className="inline-flex items-center gap-1">
              <Clock size={12} />
              {formatSessionTime(session.updatedAt)}
            </span>
          </div>
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:justify-end">
          <DsButton
            variant="outline"
            size="sm"
            onClick={() => {
              if (restoreArchivedGroup && ownerGroup) {
                void restoreGroup(ownerGroup.id);
                return;
              }
              void runSessionAction(session.id, 'restore');
            }}
            disabled={busy || actionGroupId !== null || (restoreArchivedGroup && busySessions.size > 0)}
            aria-label={restoreLabel}
          >
            {busy || groupBusy ? (
              <CircleNotch size={14} className="animate-spin" />
            ) : (
              <ArrowCounterClockwise size={14} />
            )}
            <span>{restoreLabel}</span>
          </DsButton>
          <DsButton
            variant={confirmingDelete ? 'danger' : 'outline'}
            size="sm"
            className={confirmingDelete ? undefined : '!text-destructive'}
            onClick={() => {
              if (confirmingDelete) {
                void runSessionAction(session.id, 'delete');
              } else {
                setConfirmingPermanentDeleteGroupId(null);
                setConfirmingPermanentDeleteId(session.id);
              }
            }}
            disabled={busy || actionGroupId !== null}
            aria-label={confirmingDelete
              ? t('data:governance.archive_delete_confirm')
              : t('data:governance.archive_delete')}
          >
            {busy ? (
              <CircleNotch size={14} className="animate-spin" />
            ) : (
              <Trash size={14} />
            )}
            <span>
              {confirmingDelete
                ? t('data:governance.archive_delete_confirm')
                : t('data:governance.archive_delete')}
            </span>
          </DsButton>
        </div>
      </div>
    );
  }, [actionGroupId, busySessions, confirmingPermanentDeleteId, restoreGroup, runSessionAction, t]);

  return (
    <section
      className="min-w-0 space-y-6"
      aria-busy={loading}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing
          && (confirmingPermanentDeleteId || confirmingPermanentDeleteGroupId)) {
          event.preventDefault();
          event.stopPropagation();
          setConfirmingPermanentDeleteId(null);
          setConfirmingPermanentDeleteGroupId(null);
        }
      }}
    >
      <GroupTitle
        title={t('data:governance.archive_title')}
        description={
          <div className="space-y-0.5">
            <p>{t('data:governance.archive_description')}</p>
            <p className="tabular-nums">{sessionCountLabel}</p>
          </div>
        }
      />

      {loadError ? (
        <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
          <div className="flex items-start gap-2 text-sm text-destructive">
            <Warning className="mt-0.5 h-4 w-4 shrink-0" />
            <p className="font-medium">{t('data:governance.archive_load_failed')}</p>
          </div>
          <DsButton
            variant="outline"
            size="sm"
            className="mt-2"
            disabled={loading}
            onClick={() => void loadArchivedSessions()}
          >
            {t('common:retry')}
          </DsButton>
        </div>
      ) : null}

      {!hasArchivedItems && loadError ? null : loading && !hasArchivedItems ? (
        <div role="status" className="flex min-h-40 items-center justify-center rounded-2xl bg-muted text-sm text-muted-foreground">
          <CircleNotch size={16} className="mr-2 animate-spin" />
          {t('data:governance.archive_loading')}
        </div>
      ) : !hasArchivedItems ? (
        <div role="status" className="flex min-h-40 flex-col items-start justify-center rounded-2xl bg-muted px-4 py-6">
          <Archive size={32} className="mb-3 text-muted-foreground/60" />
          <p className="text-sm font-medium text-foreground">{t('data:governance.archive_empty_state')}</p>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">
            {t('data:governance.archive_empty_state_desc')}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {groupedSessions.grouped.map(({ group, sessions: groupSessions }) => {
            const isArchivedGroup = group.persistStatus === 'archived';
            const confirmingDeleteGroup = confirmingPermanentDeleteGroupId === group.id;
            return (
            <section key={group.id} className="overflow-hidden rounded-2xl bg-muted">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/40 bg-background/70 px-4 py-3">
                <div className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]">
                  <p className="text-sm font-medium text-foreground">{group.name}</p>
                  <p className="text-xs text-muted-foreground">{groupSessions.length} / {archivedCount}</p>
                </div>
                {isArchivedGroup ? (
                  <div role="group" aria-label={group.name} className="flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:justify-end">
                    <DsButton
                      variant="outline"
                      size="sm"
                      onClick={() => restoreGroup(group.id)}
                      disabled={actionGroupId !== null || busySessions.size > 0}
                      aria-label={t('data:governance.archive_restore_group')}
                    >
                      {actionGroupId === group.id ? (
                        <CircleNotch size={14} className="animate-spin" />
                      ) : (
                        <ArrowCounterClockwise size={14} />
                      )}
                      <span>{t('data:governance.archive_restore_group')}</span>
                    </DsButton>
                    <DsButton
                      variant={confirmingDeleteGroup ? 'danger' : 'outline'}
                      size="sm"
                      className={confirmingDeleteGroup ? undefined : '!text-destructive'}
                      onClick={() => permanentlyDeleteGroup(group.id)}
                      disabled={actionGroupId !== null || busySessions.size > 0}
                      aria-label={confirmingDeleteGroup
                        ? t('data:governance.archive_delete_group_confirm')
                        : t('data:governance.archive_delete_group')}
                    >
                      {actionGroupId === group.id ? (
                        <CircleNotch size={14} className="animate-spin" />
                      ) : (
                        <Trash size={14} />
                      )}
                      <span>
                        {confirmingDeleteGroup
                          ? t('data:governance.archive_delete_group_confirm')
                          : t('data:governance.archive_delete_group')}
                      </span>
                    </DsButton>
                  </div>
                ) : null}
              </div>
              {groupSessions.length > 0 ? (
                <div className="divide-y divide-border/40">
                  {groupSessions.map((session) => renderSessionRow(session, group))}
                </div>
              ) : (
                <p className="px-4 py-3 text-sm text-muted-foreground">
                  {t('data:governance.archive_empty_group_hint')}
                </p>
              )}
            </section>
            );
          })}

          {groupedSessions.ungrouped.length > 0 ? (
            <section className="overflow-hidden rounded-2xl bg-muted">
              <div className="border-b border-border/40 bg-background/70 px-4 py-3">
                <p className="text-sm font-medium text-foreground">{t('data:governance.archive_ungrouped_title')}</p>
              </div>
              <div className="divide-y divide-border/40">
                {groupedSessions.ungrouped.map((session) => renderSessionRow(session))}
              </div>
            </section>
          ) : null}
        </div>
      )}
    </section>
  );
};

export default ChatSessionArchiveTab;
