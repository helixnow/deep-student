import React from 'react';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { TextSelection } from '@milkdown/prose/state';
import { beforeAll, expect, it, vi } from 'vitest';
import { addAppEventListener } from '@/events';
import { createCrepeEditorApi } from '@/components/crepe/crepeApiBuilder';
import { useCrepeExcerptDrop, type UseCrepeExcerptDropOptions } from '@/components/crepe/hooks/useCrepeExcerptDrop';
import { createBlockTransferCodec, createBlockTransferService } from '@/components/crepe/blockTransfer/service';
import { identityEditor } from '@/components/crepe/plugins/blockIdentity/__tests__/fixture';
import { NoteSelectionCardDialog } from '../components/NoteSelectionCardDialog';
import { captureSelectionCard, insertSelectionCard } from '../inlineCards/selectionCard';
import { compileInlineCardsFromMarkdown } from '../inlineCards/inlineCardParser';

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

it('offers the whole-note upgrade and inserts only the checked source on explicit submission', async () => {
  const noteId = 'note_dialog';
  const env = await identityEditor([
    '> FW05 has 48 passengers.\n> — [Report](ds-anchor://v1/pdf/paper?page=2)',
    '[Lecture](ds-anchor://v1/media/lecture?t=24000)',
  ].join('\n\n'));
  const { view, crepe, root } = env;
  let stored = crepe.getMarkdown();
  const api = createCrepeEditorApi({
    crepeRef: { current: crepe }, viewRef: { current: view }, noteIdRef: { current: noteId },
    containerRef: { current: root }, wrapperRef: { current: root }, uploadsRef: { current: null },
    readonlyRef: { current: false }, imePlaceholderLiveRef: { current: false },
    identityOriginalRef: { current: stored }, blockActionsHostRef: { current: null },
    capabilitiesRef: { current: null }, reviewLeasesRef: { current: new Set() },
    userActivityRef: { current: { lastInputAt: 0, composing: false } },
    agentFollowerRef: { current: null }, agentPulseTimerRef: { current: null },
    closeBlockMenu: vi.fn(), openBlockMenuAtSelectionRef: { current: vi.fn() },
    cleanupBlockDragRef: { current: vi.fn() }, runStashedCleanups: vi.fn(), clearDebugGlobals: vi.fn(),
  });
  const ensureBlockIdentity = vi.spyOn(api, 'ensureBlockIdentity');
  const transferService = createBlockTransferService({
    listNotes: async () => [], readNote: async () => ({ noteId, content: stored, updatedAt: 'v1' }),
    withLockedNotes: (_ids, task) => task(), flushPendingSaves: async () => {}, invalidateNotes: vi.fn(),
    refreshNotes: async () => { expect(api.setMarkdown(stored, { emitChange: false })).toBe(true); },
  }, createBlockTransferCodec(crepe.editor.ctx), async <T,>(command: string, args: Record<string, unknown>) => {
    if (command === 'notes_get_format') {
      return { content_format: 'markdown-legacy', serializer_version: 'markdown-v1', format_version: 1 } as T;
    }
    expect(command).toBe('notes_migrate_blocks');
    expect(args).toMatchObject({ noteId, expectedUpdatedAt: 'v1' });
    stored = String(args.content);
    return {} as T;
  });
  api.configureBlockActions!({
    transferService, getFullMarkdown: () => crepe.getMarkdown(), isDocumentWindowed: () => false,
    flushPendingSave: async () => {},
  });
  const close = vi.fn();
  try {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 6)));
    const draft = captureSelectionCard(view, noteId)!;
    const modal = render(<NoteSelectionCardDialog draft={draft} onClose={close}
      onSubmit={(text, links, upgrade) => insertSelectionCard(api, draft, text, links, upgrade)} />);
    try {
      const submit = screen.getByRole('button', { name: 'inlineCards.upgradeAndInsert' });
      expect((submit as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByLabelText('inlineCards.answer') as HTMLTextAreaElement).value).toBe('FW05');
      fireEvent.change(screen.getByLabelText('inlineCards.question'), { target: { value: 'Which ferry?' } });
      const otherSources = screen.getByRole('button', { name: 'inlineCards.otherSources' });
      expect(otherSources.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByLabelText(/Lecture/)).toBeNull();
      expect((screen.getByLabelText(/Report/) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByLabelText(/Report/));
      fireEvent.click(otherSources);
      fireEvent.click(screen.getByLabelText(/Lecture/));
      fireEvent.click(otherSources);
      expect(otherSources.getAttribute('aria-expanded')).toBe('false');
      expect((screen.getByLabelText(/Lecture/) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(otherSources);
      expect((screen.getByLabelText(/Lecture/) as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText(/Report/) as HTMLInputElement).checked).toBe(false);
      expect(ensureBlockIdentity).not.toHaveBeenCalled();
      fireEvent.click(submit);
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(ensureBlockIdentity).toHaveBeenCalledOnce();
      expect(compileInlineCardsFromMarkdown(crepe.getMarkdown(), { noteId })).toMatchObject([{
        front: 'Which ferry?', back: 'FW05', blockId: expect.stringMatching(/^blk_/),
        referencedAnchors: [{ kind: 'media', resourceId: 'lecture', startMs: 24000 }],
      }]);
    } finally { modal.unmount(); }

    const reveal = vi.fn().mockResolvedValue({ ok: true, outcome: 'revealed-in-open-pane' });
    const kernel = { anchors: { reveal } } as unknown as UseCrepeExcerptDropOptions['uiKernel'];
    const listener = renderHook(() => useCrepeExcerptDrop({
      isReady: true, readonly: true, containerRef: { current: root }, crepeRef: { current: crepe },
      viewRef: { current: view }, noteIdRef: { current: noteId }, readonlyRef: { current: true },
      reviewLeasesRef: { current: new Set() }, uiKernel: kernel, uiKernelRef: { current: kernel },
    }));
    const navigate = vi.fn();
    const unsubscribe = addAppEventListener('NAVIGATE_TO_VIEW', navigate);
    try {
      const cardLink = Array.from(root.querySelectorAll('a')).find(link => link.textContent === '↗');
      expect(cardLink).toBeDefined();
      fireEvent.click(cardLink!);
      expect(reveal).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'media', resourceId: 'lecture', startMs: 24000,
      }), { splitIfClosed: true, pulse: true });
      await waitFor(() => expect(navigate.mock.calls[0]?.[0]).toMatchObject({
        view: 'learning-hub', openResource: '/lecture',
      }));
    } finally {
      unsubscribe();
      listener.unmount();
    }
  } finally { await env.destroy(); }
});
