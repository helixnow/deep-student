/**
 * 内容搜索结果列表组件
 */

import type { ChatSearchTarget } from '@/features/chat/navigation/pendingChatNavigation';
import React, { useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { MagnifyingGlass, Chat, CircleNotch, User, Robot, CaretDown, ArrowClockwise } from '@phosphor-icons/react';
import { getSessionTitleText } from '@/features/chat/utils/sessionTitle';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import type { ContentSearchResult } from '../../hooks/useContentSearch';

const INITIAL_ITEMS_PER_SESSION = 3;

interface SearchResultListProps {
  sessions?: ReadonlyArray<{ id: string; groupName?: string }>;
  results: ContentSearchResult[];
  loading: boolean;
  error?: string | null;
  query: string;
  onRetry?: () => void;
  onSelectResult: (sessionId: string, target?: ChatSearchTarget) => void;
}

export const SearchResultList: React.FC<SearchResultListProps> = ({
  sessions = [],
  results,
  loading,
  error,
  query,
  onRetry,
  onSelectResult,
}) => {
  const { t, i18n } = useTranslation(['chatV2']);
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set());

  const toggleExpanded = useCallback((sessionId: string) => {
    setExpandedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  }, []);

  if (loading) {
    return (
      <div role="status" className="flex items-center justify-center py-12 text-muted-foreground">
        <CircleNotch size={20} className="animate-spin mr-2" />
        <span className="text-sm">{t('search.searching')}</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-center text-muted-foreground" role="alert">
        <MagnifyingGlass size={32} className="mb-2 opacity-40" />
        <span className="text-sm">{t('search.contentSearchFailed')}</span>
        {onRetry && (
          <DsButton
            variant="default"
            size="sm"
            className="mt-3 gap-1.5"
            onClick={onRetry}
          >
            <ArrowClockwise size={15} />
            {t('error.retry')}
          </DsButton>
        )}
      </div>
    );
  }

  if (query.trim() && results.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
        <MagnifyingGlass size={32} className="mb-2 opacity-40" />
        <span className="text-sm">{t('search.noContentResults')}</span>
      </div>
    );
  }

  if (results.length === 0) {
    return null;
  }

  const groupNames = new Map(sessions.map((session) => [session.id, session.groupName]));
  const formatter = new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const grouped = new Map<string, { title: string | null; items: ContentSearchResult[] }>();
  for (const r of results) {
    if (!grouped.has(r.sessionId)) {
      grouped.set(r.sessionId, { title: r.sessionTitle, items: [] });
    }
    grouped.get(r.sessionId)!.items.push(r);
  }

  return (
    <div className="space-y-3 max-w-3xl mx-auto">
      <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground px-1">
        <MagnifyingGlass size={14} />
        <span>
          {t('search.contentResultCount', { count: results.length })}
        </span>
      </div>
      {Array.from(grouped.entries()).map(([sessionId, { title, items }]) => {
        const isExpanded = expandedSessions.has(sessionId);
        const displayItems = isExpanded ? items : items.slice(0, INITIAL_ITEMS_PER_SESSION);
        const hasMore = items.length > INITIAL_ITEMS_PER_SESSION;

        const updated = new Date(items[0].updatedAt);
        const groupName = groupNames.get(sessionId);
        const sessionTitle = getSessionTitleText(title, t('page.untitled'));

        return (
          <div key={sessionId} className="rounded-xl border border-border/50 p-2">
            <DsButton variant="nav"
              type="button"
              title={sessionTitle}
              onClick={() => onSelectResult(sessionId)}
              className="flex !whitespace-normal !leading-normal !items-start gap-2 w-full text-left px-2 py-1.5 !rounded-md hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-primary transition-colors group [@media(pointer:coarse)]:min-h-11"
            >
              <Chat size={16} className="mt-0.5 text-muted-foreground shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground [overflow-wrap:anywhere] line-clamp-3 group-hover:text-primary transition-colors">
                  {sessionTitle}
                </span>
                <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                  {groupName && <span className="truncate">{groupName}</span>}
                  {Number.isFinite(updated.getTime()) && <time className="shrink-0" dateTime={items[0].updatedAt}>{formatter.format(updated)}</time>}
                </span>
              </span>
              <span className="text-xs px-1.5 py-0.5 rounded bg-muted/50 text-muted-foreground shrink-0">
                {items.length}
              </span>
            </DsButton>
            <div className="ml-1 sm:ml-6 space-y-0.5">
              {displayItems.map((item) => (
                <DsButton variant="nav"
                  key={item.blockId}
                  data-session-open={item.sessionId}
                  onClick={() => onSelectResult(item.sessionId, { messageId: item.messageId, query })}
                  className="w-full !whitespace-normal text-left px-2 py-1 rounded hover:bg-[var(--interactive-hover)] transition-colors [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:flex [@media(pointer:coarse)]:items-center"
                >
                  <div className="min-w-0 flex items-start gap-1.5">
                    {item.role === 'user' ? (
                      <User size={12} className="text-muted-foreground/40 mt-0.5 shrink-0" />
                    ) : (
                      <Robot size={12} className="text-primary/40 mt-0.5 shrink-0" />
                    )}
                    <p
                      className="min-w-0 [overflow-wrap:anywhere] text-sm text-muted-foreground line-clamp-2 leading-relaxed [&_mark]:bg-warning/20 [&_mark]:text-foreground [&_mark]:rounded-sm [&_mark]:px-0.5"
                      dangerouslySetInnerHTML={{ __html: item.snippet }}
                    />
                  </div>
                </DsButton>
              ))}
              {hasMore && (
                <DsButton variant="nav"
                  aria-expanded={isExpanded}
                  onClick={(e) => { e.stopPropagation(); toggleExpanded(sessionId); }}
                  // min-h 保证触屏可点（coarse 下达到 44px 触控目标）
                  className="flex items-center !w-auto rounded-md gap-1 px-2 py-0.5 min-h-7 text-xs text-primary hover:underline transition-colors [@media(pointer:coarse)]:min-h-11"
                >
                  <CaretDown size={12} className={cn('transition-transform', isExpanded && 'rotate-180')} />
                  {isExpanded
                    ? t('tags.showLess')
                    : t('tags.showMore', { count: items.length - INITIAL_ITEMS_PER_SESSION })}
                </DsButton>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default SearchResultList;
