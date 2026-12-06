import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  ArrowSquareOut,
  Compass,
  LinkSimple,
  WarningCircle,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  queryAmbientRelatedNotes,
  type AmbientCandidateNote,
  type AmbientRelatedMatch,
  type ExtractedAmbientSignals,
} from '../ambientRelatedService';
import './NoteAmbientRelatedPanel.css';

const DEFAULT_DEBOUNCE_MS = 320;

export interface InsertAmbientWikilinkPayload {
  noteId: string;
  title: string;
  wikilinkMarkdown: string;
}

export interface NoteAmbientRelatedPanelProps {
  noteId?: string;
  noteTitle?: string;
  activeHeading?: string;
  markdown: string;
  onInsertWikilink: (payload: InsertAmbientWikilinkPayload) => void;
  onOpenNote: (item: AmbientRelatedMatch) => void;
  loadCandidates?: (
    signals: ExtractedAmbientSignals,
  ) => readonly AmbientCandidateNote[] | Promise<readonly AmbientCandidateNote[]>;
  limit?: number;
  debounceMs?: number;
  className?: string;
}

export const NoteAmbientRelatedPanel: React.FC<NoteAmbientRelatedPanelProps> = ({
  noteId,
  noteTitle,
  activeHeading,
  markdown,
  onInsertWikilink,
  onOpenNote,
  loadCandidates,
  limit = 6,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  className,
}) => {
  const { t } = useTranslation('notes');
  const [items, setItems] = useState<AmbientRelatedMatch[]>([]);
  const [queryTerms, setQueryTerms] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const requestSeqRef = useRef(0);

  const executeLookup = useCallback(
    async (bypassCache: boolean) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setErrorMessage(null);

      try {
        const result = await queryAmbientRelatedNotes({
          noteId,
          noteTitle,
          activeHeading,
          markdown,
          limit,
          bypassCache,
          loadCandidates,
        });
        if (seq !== requestSeqRef.current) return;
        setItems(result.items);
        setQueryTerms(result.queryTerms.slice(0, 4));
      } catch (error) {
        if (seq !== requestSeqRef.current) return;
        setErrorMessage(
          getErrorMessage(error).trim() ||
            t('ambientRelated.loadFailed', {
              defaultValue: '暂时无法读取相关笔记，请稍后重试。',
            }),
        );
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [activeHeading, limit, loadCandidates, markdown, noteId, noteTitle, t],
  );

  useEffect(() => {
    const bypass = refreshNonce > 0;
    const delay = debounceMs <= 0 || bypass ? 0 : debounceMs;
    if (delay === 0) {
      void executeLookup(bypass);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      void executeLookup(false);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [debounceMs, executeLookup, refreshNonce]);

  return (
    <aside
      aria-label={t('ambientRelated.panelAria', { defaultValue: '相关旧知与笔记联想' })}
      data-testid="note-ambient-related-panel"
      className={cn('note-ambient-panel', className)}
    >
      <div className="note-ambient-header">
        <span className="note-ambient-header-title">
          <Compass size={15} aria-hidden="true" />
          <span>{t('ambientRelated.title', { defaultValue: '相关旧知' })}</span>
        </span>

        <DsButton
          variant="ghost"
          size="icon"
          disabled={loading}
          aria-label={t('ambientRelated.refreshAction', { defaultValue: '刷新相关旧知' })}
          title={t('ambientRelated.refreshAction', { defaultValue: '刷新相关旧知' })}
          onClick={() => setRefreshNonce((prev) => prev + 1)}
        >
          <ArrowClockwise size={14} />
        </DsButton>
      </div>

      {queryTerms.length > 0 && (
        <div
          className="note-ambient-cues"
          aria-label={t('ambientRelated.cuesAria', { defaultValue: '当前提取的知识线索' })}
        >
          <span>{t('ambientRelated.cuesPrefix', { defaultValue: '当前线索：' })}</span>
          {queryTerms.map((term) => (
            <span key={term} className="note-ambient-cue-pill">
              {term}
            </span>
          ))}
        </div>
      )}

      {loading && items.length === 0 ? (
        <div
          className="note-ambient-skeleton"
          role="status"
          aria-label={t('ambientRelated.loading', { defaultValue: '正在检索相关笔记…' })}
        >
          <div className="note-ambient-skeleton-row">
            <div className="note-ambient-skeleton-bar" />
            <div className="note-ambient-skeleton-bar note-ambient-skeleton-bar-wide" />
          </div>
          <div className="note-ambient-skeleton-row">
            <div className="note-ambient-skeleton-bar" />
            <div className="note-ambient-skeleton-bar note-ambient-skeleton-bar-wide" />
          </div>
        </div>
      ) : errorMessage ? (
        <div className="note-ambient-state" role="alert">
          <WarningCircle size={18} aria-hidden="true" />
          <span>{errorMessage}</span>
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => setRefreshNonce((prev) => prev + 1)}
          >
            {t('ambientRelated.retryAction', { defaultValue: '重试' })}
          </DsButton>
        </div>
      ) : items.length === 0 ? (
        <div className="note-ambient-state" role="status">
          <Compass size={18} aria-hidden="true" />
          <span>
            {queryTerms.length === 0
              ? t('ambientRelated.emptyPrompt', {
                  defaultValue: '继续撰写标题或正文要点，将自动浮现关联旧笔记。',
                })
              : t('ambientRelated.noMatches', {
                  defaultValue: '暂未发现尚未建立双链的相关旧笔记。',
                })}
          </span>
        </div>
      ) : (
        <ul className="note-ambient-list">
          {items.map((item) => (
            <li key={item.id} className="note-ambient-item" data-testid="note-ambient-item">
              <div className="note-ambient-item-head">
                <h4 className="note-ambient-item-title" title={item.title}>
                  {item.title}
                </h4>
                {item.coursePath && (
                  <span className="note-ambient-item-path" title={item.coursePath}>
                    {item.coursePath}
                  </span>
                )}
              </div>

              {item.snippetSegments.length > 0 && (
                <p className="note-ambient-snippet">
                  {item.snippetSegments.map((seg, idx) =>
                    seg.highlight ? (
                      <mark key={idx} className="note-ambient-mark">
                        {seg.text}
                      </mark>
                    ) : (
                      <React.Fragment key={idx}>{seg.text}</React.Fragment>
                    ),
                  )}
                </p>
              )}

              <div className="note-ambient-item-actions">
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    onInsertWikilink({
                      noteId: item.id,
                      title: item.title,
                      wikilinkMarkdown: item.wikilinkMarkdown,
                    })
                  }
                >
                  <LinkSimple size={13} aria-hidden="true" />
                  {t('ambientRelated.insertWikilinkAction', { defaultValue: '插入双链' })}
                </DsButton>

                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => onOpenNote(item)}
                >
                  <ArrowSquareOut size={13} aria-hidden="true" />
                  {t('ambientRelated.openCompareAction', { defaultValue: '打开对照' })}
                </DsButton>
              </div>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
};

export default NoteAmbientRelatedPanel;
