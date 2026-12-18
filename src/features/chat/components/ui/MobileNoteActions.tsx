import React, { useRef, useState } from 'react';
import { NotePencil, ClockCounterClockwise } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dispatchTypedEvent } from '@/events/registry';
import { useRecentStore } from '@/stores/recentStore';
import { VfsErrorCode } from '@/shared/result';
import { getErrorMessage } from '@/utils/errorUtils';

export function MobileNoteActions() {
  const { t } = useTranslation('notes');
  const recent = useRecentStore((state) => state.items.find((item) => item.type === 'note'));
  const actionsRef = useRef<HTMLDivElement>(null);
  const [opening, setOpening] = useState(false);

  const open = async (noteId?: string) => {
    if (opening) return;
    setOpening(true);
    try {
      const { createEmpty, dstu } = await import('@/dstu');
      if (!actionsRef.current) return;
      const result = noteId ? await dstu.get('/' + noteId) : await createEmpty({ type: 'note' });
      if (!result.ok) {
        if (noteId && result.error.code === VfsErrorCode.NOT_FOUND) {
          useRecentStore.getState().removeRecent(noteId);
        }
        throw result.error;
      }
      const { id, name, type, path: notePath } = result.value;
      if (type !== 'note') throw new Error(t('mobileToolbar.unavailable'));
      useRecentStore.getState().addRecent({ id, name, type, path: notePath });
      if (!actionsRef.current) return;
      // No Chat source: the classic shell opens the full Library editor.
      dispatchTypedEvent('DSTU_OPEN_NOTE', { noteId: id });
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      setOpening(false);
    }
  };

  return (
    <div ref={actionsRef} className="flex max-w-full flex-wrap items-center justify-center gap-1">
      <DsButton variant="ghost" size="sm" className="min-h-11 gap-1.5" disabled={opening} onClick={() => void open()}>
        <NotePencil size={17} aria-hidden />{t('mobileToolbar.quickNote')}
      </DsButton>
      {recent && (
        <DsButton variant="ghost" size="sm" className="min-h-11 gap-1.5" disabled={opening}
          title={recent.name} onClick={() => void open(recent.id)}>
          <ClockCounterClockwise size={17} aria-hidden />{t('mobileToolbar.resumeNote')}
        </DsButton>
      )}
    </div>
  );
}
