import React from 'react';
import { useTranslation } from 'react-i18next';
import { ChatCircleText, FileText, ArrowUpRight } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import type { DstuNode } from '@/dstu';
import { parseSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { navigateToNoteOrigin, noteOriginFromNode } from '../noteOrigin';
import { resolveClosestWorkbenchWindowId } from '../pdfCitationNav';
import '../styles/notes-form-controls.css';

/** Keep the source name separate from the locator, especially for disjoint spreadsheet ranges. */
export const NoteOriginRow: React.FC<{ node: Pick<DstuNode, 'metadata'> | null | undefined }> = ({ node }) => {
  const { t } = useTranslation('notes');
  const origin = noteOriginFromNode(node);
  if (!origin) return null;
  const Icon = origin.kind === 'chat' ? ChatCircleText : FileText;
  const name = origin.title?.trim() || t(origin.kind === 'chat' ? 'origin.chat' : 'origin.resource');
  let location = '';
  let ranges: string[] = [];
  if (origin.kind === 'resource') {
    const locator = origin.locator ?? '';
    const chapter = /^chapter:(\d+)$/i.exec(locator);
    if (origin.page) location = t('origin.resource_page', { page: origin.page });
    else if (chapter) location = t('origin.resource_chapter', { chapter: chapter[1] });
    else if (locator.startsWith('block:')) {
      const anchor = origin.anchorUri && parseSemanticAnchor(origin.anchorUri);
      location = (anchor && anchor.kind === 'note' && anchor.heading) || t('origin.block');
    } else if (locator.startsWith('cells:')) {
      location = locator.slice('cells:'.length);
      ranges = location.split(',');
    } else location = locator;
  }
  const expandable = ranges.length > 2;
  return (
    <div className="notes-origin-row">
      <span className="notes-origin-label">{t('origin.label', { defaultValue: '来源' })}</span>
      <div className="min-w-0">
        <DsButton
          variant="ghost"
          size="sm"
          className="notes-origin-link w-full justify-start whitespace-normal"
          onClick={(event) => {
            const sourceWindowId = resolveClosestWorkbenchWindowId(event.currentTarget);
            void navigateToNoteOrigin(origin, { sourceWindowId });
          }}
          aria-label={[t('origin.open'), name, location].filter(Boolean).join(' · ')}
        >
          <Icon size={14} aria-hidden="true" />
          <span className="notes-origin-text">
            {name}
            {location && !expandable && <span className="notes-origin-location">{location}</span>}
          </span>
          <ArrowUpRight size={12} aria-hidden="true" className="notes-origin-arrow" />
        </DsButton>
        {expandable && (
          <details key={location} className="notes-origin-ranges">
            <summary>{t('origin.ranges', { first: ranges[0], last: ranges[ranges.length - 1], count: ranges.length })}</summary>
            <div>{ranges.join(', ')}</div>
          </details>
        )}
      </div>
    </div>
  );
};
