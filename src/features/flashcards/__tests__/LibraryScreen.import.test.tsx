import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AnkiLibraryListResponse, ListAnkiCardsParams } from '@/types';

const mocks = vi.hoisted(() => ({
  mobile: false,
  mobileChrome: false,
  notify: vi.fn(),
  listAnkiLibraryCards: vi.fn<(params: ListAnkiCardsParams) => Promise<AnkiLibraryListResponse>>(),
  saveAnkiCards: vi.fn(),
  stageFileForImport: vi.fn(async (file: File) => ({ stagedPath: `/staged/${file.name}`, token: 'tok' })),
  invoke: vi.fn(),
  isWebUiShell: vi.fn(() => true),
  isTauriEnvironment: vi.fn(() => false),
  usesAndroidSaf: vi.fn(() => false),
}));

vi.mock('@/utils/chatApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/chatApi')>()),
  listAnkiLibraryCards: mocks.listAnkiLibraryCards,
}));
vi.mock('@/services/ankiApiAdapter', () => ({
  ankiApiAdapter: {
    saveAnkiCards: mocks.saveAnkiCards,
  },
}));
vi.mock('@/utils/stagedUpload', () => ({
  stageBlobUpload: mocks.stageFileForImport,
  abortStagedUpload: vi.fn(async () => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/fileManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/fileManager')>()),
  usesAndroidSaf: mocks.usesAndroidSaf,
}));
vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isWebUiShell: mocks.isWebUiShell,
}));
vi.mock('@/utils/urlOpener', () => ({
  isTauriEnvironment: mocks.isTauriEnvironment,
  openUrl: vi.fn(),
}));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: mocks.mobile }),
}));
vi.mock('../useFlashcardsMobileChrome', () => ({ useFlashcardsMobileChrome: () => mocks.mobileChrome }));
vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));
vi.mock('../library/LibraryCardRow', () => ({
  LibraryCardRow: ({ card }: { card: { id: string; front: string } }) => (
    <li data-testid={`card-row-${card.id}`}>{card.front}</li>
  ),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const raw = typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
      if (!opts) return raw;
      return raw.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_, k) => String(opts[k] ?? ''));
    },
    i18n: { language: 'zh-CN' },
  }),
}));

import { LibraryScreen } from '../screens/LibraryScreen';
import { useFlashcardsLibraryStore } from '../store/libraryStore';
import { useFsrsReviewStore } from '../store/fsrsReviewStore';

describe('LibraryScreen .apkg / .csv import & targetDeck (S2-09)', () => {
  beforeEach(() => {
    cleanup();
    mocks.mobile = false;
    mocks.mobileChrome = false;
    mocks.notify.mockReset();
    mocks.listAnkiLibraryCards.mockReset();
    mocks.saveAnkiCards.mockReset();
    mocks.invoke.mockReset();
    mocks.stageFileForImport.mockClear();
    mocks.isWebUiShell.mockReturnValue(true);
    mocks.isTauriEnvironment.mockReturnValue(false);
    mocks.usesAndroidSaf.mockReturnValue(false);

    mocks.listAnkiLibraryCards.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      page_size: 40,
      status_counts: { all: 0, due: 0, new: 0, learning: 0, review: 0, suspended: 0, not_enqueued: 0 },
      decks: [
        { name: 'Biology', all: 5, due: 1, new: 2, learning: 1, review: 1, suspended: 0, not_enqueued: 0 },
      ],
    });

    useFlashcardsLibraryStore.getState().reset();
    useFlashcardsLibraryStore.setState({
      loaded: true,
      loading: false,
      deckFilter: 'Biology',
      decks: [
        { name: 'Biology', all: 5, due: 1, new: 2, learning: 1, review: 1, suspended: 0, not_enqueued: 0 },
      ],
    });
  });

  it('keeps a multi-line draft on a failed save and ignores IME shortcut confirmation', async () => {
    const create = vi.spyOn(useFlashcardsLibraryStore.getState(), 'createCard').mockResolvedValue(false);
    try {
      render(<LibraryScreen />);
      fireEvent.click(screen.getByRole('button', { name: 'library.create.new' }));
      const front = screen.getByTestId('fc-lib-create-front');
      const back = screen.getByTestId('fc-lib-create-back');
      expect(front).toHaveFocus();
      expect(screen.getByTestId('fc-lib-create-template')).toBeInTheDocument();
      fireEvent.change(front, { target: { value: '定义\n条件' } });
      fireEvent.change(back, { target: { value: '回答\n补充' } });
      fireEvent.keyDown(back, { key: 'Enter', ctrlKey: true, isComposing: true });
      expect(create).not.toHaveBeenCalled();
      fireEvent.keyDown(back, { key: 'Enter', ctrlKey: true });
      await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
        front: '定义\n条件', back: '回答\n补充',
      })));
      expect(front).toHaveValue('定义\n条件');
      fireEvent.keyDown(front, { key: 'Escape' });
      expect(screen.queryByTestId('fc-lib-composer')).toBeNull();
    } finally {
      create.mockRestore();
    }
  });

  it('keeps mobile save errors above the scrolling form without remounting the draft', async () => {
    mocks.mobile = true;
    mocks.mobileChrome = true;
    render(<LibraryScreen autoOpenComposer />);
    const front = await screen.findByTestId('fc-lib-create-front');
    fireEvent.change(front, { target: { value: '草稿' } });
    act(() => useFlashcardsLibraryStore.setState({ actionError: '保存失败' }));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('保存失败');
    expect(screen.getByTestId('fc-lib-composer')).not.toContainElement(alert);
    expect(front).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'library.dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('fc-lib-create-front')).toHaveValue('草稿');
  });

  it('retires a CSV confirmation if rows were already saved before enqueue failed', async () => {
    mocks.saveAnkiCards.mockResolvedValue({ savedIds: ['card_1'] });
    mocks.invoke.mockRejectedValue(new Error('queue busy'));
    render(<LibraryScreen />);
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-csv'));
    fireEvent.change(screen.getByTestId('fc-lib-csv-file-input'), {
      target: { files: [{ name: 'biology.csv', text: async () => 'front,back\nCell,Unit of life\n' }] },
    });
    fireEvent.click(await screen.findByTestId('fc-lib-csv-confirm-btn'));
    await waitFor(() => expect(screen.queryByTestId('fc-lib-csv-confirm-btn')).toBeNull());
    expect(mocks.saveAnkiCards).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('opens inline .apkg import dropzone with visible file input when clicking import .apkg', () => {
    render(<LibraryScreen />);

    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));
    expect(screen.getByTestId('fc-lib-import-panel')).toBeInTheDocument();
    const apkgInput = screen.getByTestId('fc-lib-apkg-file-input') as HTMLInputElement;
    expect(apkgInput).toHaveAttribute('type', 'file');
    expect(apkgInput.getAttribute('accept')).toContain('.apkg');
  });

  it('shows import activity through the final library refresh without creating a second picker', () => {
    render(<LibraryScreen />);
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));
    act(() => useFlashcardsLibraryStore.setState({ importPhase: 'importing', loading: true }));
    const drop = screen.getByTestId('fc-lib-import-dropzone');
    expect(drop).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('fc-lib-apkg-choose-btn')).toBeDisabled();
    const status = drop.querySelector('[role="status"]');
    expect(status).toBeInTheDocument();
    const text = status?.textContent;
    expect(text).toContain('Importing cards');
    act(() => useFlashcardsLibraryStore.setState({ importPhase: 'refreshing' }));
    expect(status?.textContent).not.toBe(text);
    expect(status?.textContent).toContain('Updating the card library');
    act(() => useFlashcardsLibraryStore.setState({ importPhase: null, loading: false }));
    expect(drop).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByTestId('fc-lib-apkg-choose-btn')).toBeEnabled();
  });

  it('routes Android native shell .apkg choose button through importApkg() picker instead of DOM file input (Issue #612)', async () => {
    mocks.isWebUiShell.mockReturnValue(false);
    mocks.isTauriEnvironment.mockReturnValue(true);
    mocks.usesAndroidSaf.mockReturnValue(true);
    const importApkgSpy = vi
      .spyOn(useFlashcardsLibraryStore.getState(), 'importApkg')
      .mockResolvedValue({ status: 'canceled' });

    render(<LibraryScreen />);
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));

    const apkgInput = screen.getByTestId('fc-lib-apkg-file-input') as HTMLInputElement;
    const inputClickSpy = vi.spyOn(apkgInput, 'click');

    await act(async () => {
      fireEvent.click(screen.getByTestId('fc-lib-apkg-choose-btn'));
    });

    expect(inputClickSpy).not.toHaveBeenCalled();
    expect(importApkgSpy).toHaveBeenCalledWith(undefined);
    importApkgSpy.mockRestore();
    inputClickSpy.mockRestore();
  });

  it('announces one mobile completion, clears the old summary on a new import, and notifies a hidden library', async () => {
    mocks.mobile = true;
    const start = vi.spyOn(useFlashcardsLibraryStore.getState(), 'importApkg').mockResolvedValue({
      status: 'imported', documentId: 'one', importedCards: 1, mediaImported: 0, reviewEnqueued: 1, reviewWithHistory: 0,
    });
    try {
      const { container } = render(<LibraryScreen />);
      const openImport = () => {
        fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
        fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));
      };
      const choose = () => fireEvent.change(screen.getByTestId('fc-lib-apkg-file-input'), {
        target: { files: [new File(['PK'], 'Mobile.apkg')] },
      });
      openImport();
      choose();
      expect(await screen.findByTestId('fc-lib-apkg-import-summary')).toHaveAttribute('role', 'status');
      expect(mocks.notify).not.toHaveBeenCalled();
      openImport();
      expect(screen.queryByTestId('fc-lib-apkg-import-summary')).toBeNull();
      choose();
      container.querySelector<HTMLElement>('.fc-lib-screen')!.style.visibility = 'hidden';
      await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('success', expect.any(String)));
      expect(mocks.notify).toHaveBeenCalledTimes(1);
    } finally {
      start.mockRestore();
    }
  });

  it('merges Anki file tags with row tags once in both preview and saved cards', async () => {
    mocks.saveAnkiCards.mockResolvedValue({ savedIds: ['one', 'two'], failed: [] });
    render(<LibraryScreen />);
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-csv'));
    fireEvent.change(screen.getByTestId('fc-lib-csv-file-input'), {
      target: { files: [{
        name: 'tags.csv',
        text: async () => '#separator:comma\n#tags:大一 核心\n#columns:Deck,Tags,Front,Back\n文史,核心 必修,出师表,诸葛亮\n文史,,赤壁赋,苏轼',
      }] },
    });
    expect(await screen.findByTestId('fc-lib-csv-confirm-banner')).toHaveTextContent('大一 · 核心 · 必修');
    fireEvent.click(screen.getByTestId('fc-lib-csv-confirm-btn'));
    await waitFor(() => expect(mocks.saveAnkiCards).toHaveBeenCalledWith(expect.objectContaining({
      cards: [
        expect.objectContaining({ tags: ['大一', '核心', '必修'] }),
        expect.objectContaining({ tags: ['大一', '核心'] }),
      ],
    })));
  });

  it('ignores a previous CSV read after closing and reopening the import panel', async () => {
    let complete!: (value: string) => void;
    const pending = new Promise<string>(resolve => { complete = resolve; });
    render(<LibraryScreen />);
    const open = () => {
      fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
      fireEvent.click(screen.getByTestId('fc-lib-import-csv'));
    };
    open();
    fireEvent.change(screen.getByTestId('fc-lib-csv-file-input'), {
      target: { files: [{ name: 'old.csv', text: () => pending }] },
    });
    fireEvent.click(screen.getByTestId('fc-lib-import-panel-close'));
    open();
    await act(async () => complete('front,back\nOld,Discarded'));
    expect(screen.queryByTestId('fc-lib-csv-confirm-btn')).toBeNull();
    expect(mocks.saveAnkiCards).not.toHaveBeenCalled();
  });

  it('shows explicit CSV target deck summary, previews card count & deck before saving, and saves into targetDeck on confirm', async () => {
    mocks.saveAnkiCards.mockResolvedValue({
      savedIds: ['c-csv-1'],
      failed: [],
    });

    render(<LibraryScreen />);

    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-csv'));
    expect(screen.getByTestId('fc-lib-import-panel')).toBeInTheDocument();

    const deckInput = screen.getByTestId('fc-lib-csv-target-deck-input') as HTMLInputElement;
    expect(deckInput.value).toBe('Biology');
    expect(screen.getByTestId('fc-lib-csv-target-summary')).toHaveTextContent('Biology');

    fireEvent.change(deckInput, { target: { value: 'Chemistry::Organic' } });
    expect(screen.getByTestId('fc-lib-csv-target-summary')).toHaveTextContent('Chemistry::Organic');

    const csvInput = screen.getByTestId('fc-lib-csv-file-input') as HTMLInputElement;
    const csvFile = {
      name: 'organic.csv',
      text: async () => 'front,back\nBenzene,Aromatic ring\nToluene,Methylbenzene\n',
    } as unknown as File;

    await act(async () => {
      fireEvent.change(csvInput, { target: { files: [csvFile] } });
    });

    const confirmBanner = await screen.findByTestId('fc-lib-csv-confirm-banner');
    expect(confirmBanner).toHaveTextContent('organic.csv');
    expect(confirmBanner).toHaveTextContent('2');
    expect(confirmBanner).toHaveTextContent('Chemistry::Organic');
    // Must wait for explicit confirmation before persisting cards
    expect(mocks.saveAnkiCards).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTestId('fc-lib-csv-confirm-btn'));
    });

    await waitFor(() => {
      expect(mocks.saveAnkiCards).toHaveBeenCalledWith(
        expect.objectContaining({
          cards: [
            expect.objectContaining({ front: 'Benzene', back: 'Aromatic ring' }),
            expect.objectContaining({ front: 'Toluene', back: 'Methylbenzene' }),
          ],
          options: expect.objectContaining({
            deck_name: 'Chemistry::Organic',
          }),
        }),
      );
    });
  });

  it('previews the generated card count and saves a deck-first cloze TSV in that deck', async () => {
    mocks.saveAnkiCards.mockResolvedValue({ savedIds: ['c1', 'c2'], failed: [] });
    render(<LibraryScreen />);
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-csv'));
    const front = '{{c1::Paris}} is in {{c2::France}}';
    fireEvent.change(screen.getByTestId('fc-lib-csv-file-input'), {
      target: { files: [{
        name: 'places.tsv', text: async () => `#separator:Tab\n#deck column:1\nGeography\t${front}\tWorld`,
      }] },
    });
    const preview = await screen.findByTestId('fc-lib-csv-confirm-banner');
    expect(preview).toHaveTextContent('Geography (2)');
    expect(preview).toHaveTextContent(front);
    expect(preview).toHaveTextContent('World');
    expect(mocks.saveAnkiCards).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('fc-lib-csv-confirm-btn'));
    await waitFor(() => expect(mocks.saveAnkiCards).toHaveBeenCalledWith(expect.objectContaining({
      cards: [expect.objectContaining({ front, back: 'World', tags: [] })],
      options: expect.objectContaining({ deck_name: 'Geography' }),
    })));
  });

  it('rejects unclosed quotes and imports exactly the previewed headerless rows after switching headers', async () => {
    mocks.saveAnkiCards.mockResolvedValue({ savedIds: ['first', 'second'], failed: [] });
    render(<LibraryScreen />);
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-csv'));
    const choose = (name: string, data: string) => fireEvent.change(screen.getByTestId('fc-lib-csv-file-input'), {
      target: { files: [{ name, text: async () => data }] },
    });
    choose('bad.csv', 'Front,Back\nword,"单词\napple,苹果');
    expect(await screen.findByTestId('fc-lib-csv-confirm-btn')).toBeDisabled();
    choose('new.csv', 'word,单词\napple,"苹\n果"');
    const header = await screen.findByTestId('fc-lib-csv-header');
    const preview = screen.getByTestId('fc-lib-csv-confirm-banner');
    expect(preview).toHaveTextContent('单词');
    fireEvent.click(header);
    expect(preview).toHaveTextContent('apple');
    fireEvent.click(header);
    fireEvent.click(screen.getByTestId('fc-lib-csv-confirm-btn'));
    await waitFor(() => expect(mocks.saveAnkiCards).toHaveBeenCalledWith(expect.objectContaining({
      cards: [
        expect.objectContaining({ front: 'word', back: '单词' }),
        expect.objectContaining({ front: 'apple', back: '苹\n果' }),
      ],
    })));
  });

  it('allows cancelling pending CSV import preview without saving cards', async () => {
    render(<LibraryScreen />);

    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-csv'));
    const csvInput = screen.getByTestId('fc-lib-csv-file-input') as HTMLInputElement;
    const csvFile = {
      name: 'cancel-check.csv',
      text: async () => 'front,back\nCell,Unit of life\n',
    } as unknown as File;

    await act(async () => {
      fireEvent.change(csvInput, { target: { files: [csvFile] } });
    });

    const confirmBanner = await screen.findByTestId('fc-lib-csv-confirm-banner');
    expect(confirmBanner).toHaveTextContent('Biology');
    fireEvent.click(screen.getByTestId('fc-lib-csv-cancel-btn'));

    expect(screen.queryByTestId('fc-lib-csv-confirm-banner')).not.toBeInTheDocument();
    expect(mocks.saveAnkiCards).not.toHaveBeenCalled();
  });

  it('uses the actual media totals without fetching a sample and studies only newly imported cards', async () => {
    const cards = ['previous', 'just-imported'].map(id => ({
      id, task_id: 'task-' + id, front: 'Front', back: 'Back', tags: [], images: [],
      sourceId: id, created_at: '', updated_at: '', enqueued: true, stateId: 'fsrs-' + id,
      suspended: false, isDue: true, extra_fields: { _deck: 'Biology' },
    }));
    const study = vi.spyOn(useFsrsReviewStore.getState(), 'startBatchSession').mockResolvedValue(true);
    const start = vi.spyOn(useFlashcardsLibraryStore.getState(), 'importApkg').mockImplementation(async () => {
      useFlashcardsLibraryStore.setState({ items: cards, total: 5005,
        decks: [{ name: 'Biology', all: 5005, due: 1, new: 5002, notEnqueued: 0 }] });
      return { status: 'imported', documentId: 'just-imported', importedCards: 5000,
        reviewEnqueued: 5000, reviewWithHistory: 0, reviewSuspended: 300, mediaImported: 327, mediaSkipped: 3 };
    });
    try {
      render(<LibraryScreen />);
      await waitFor(() => expect(useFlashcardsLibraryStore.getState().loading).toBe(false));
      fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
      fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));
      mocks.listAnkiLibraryCards.mockClear();
      const file = new File(['PK'], 'Biology.apkg');
      await act(async () => {
        fireEvent.change(screen.getByTestId('fc-lib-apkg-file-input'), { target: { files: [file] } });
      });
      expect(await screen.findByTestId('fc-lib-apkg-summary-media')).toHaveTextContent('327');
      expect(screen.getByTestId('fc-lib-apkg-summary-skipped')).toHaveTextContent('3');
      expect(screen.getByTestId('fc-lib-apkg-summary-queued')).toHaveTextContent('4700');
      expect(screen.getByTestId('fc-lib-apkg-summary-suspended')).toHaveTextContent('300');
      expect(screen.getByTestId('fc-lib-apkg-summary-study')).toHaveTextContent('200');
      expect(mocks.listAnkiLibraryCards).not.toHaveBeenCalled();
      // A card from the import may have been suspended in a different view.
      mocks.listAnkiLibraryCards.mockResolvedValueOnce({ items: [], total: 0, page: 1, pageSize: 200 });
      await act(async () => { fireEvent.click(screen.getByTestId('fc-lib-apkg-summary-study')); });
      expect(study).not.toHaveBeenCalled();
      mocks.listAnkiLibraryCards.mockResolvedValueOnce({ items: cards, total: 5005, page: 1, pageSize: 20 });
      await act(async () => { fireEvent.click(screen.getByTestId('fc-lib-apkg-summary-study')); });
      expect(mocks.listAnkiLibraryCards).toHaveBeenCalledWith(expect.objectContaining({
        import_document_id: 'just-imported', status: 'studyable', page: 1, page_size: 200,
      }));
      expect(study).toHaveBeenCalledWith(['just-imported'], expect.any(Array));
    } finally {
      study.mockRestore();
      start.mockRestore();
    }
  });

  it('does not open a late study session after dismissing the import summary', async () => {
    const study = vi.spyOn(useFsrsReviewStore.getState(), 'startBatchSession').mockResolvedValue(true);
    const imported = vi.spyOn(useFlashcardsLibraryStore.getState(), 'importApkg').mockResolvedValue({
      status: 'imported', documentId: 'doc', importedCards: 1, reviewEnqueued: 1, reviewWithHistory: 0,
      mediaImported: 0,
    });
    try {
      render(<LibraryScreen />);
      await waitFor(() => expect(useFlashcardsLibraryStore.getState().loading).toBe(false));
      fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
      fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));
      await act(async () => {
        fireEvent.change(screen.getByTestId('fc-lib-apkg-file-input'), {
          target: { files: [new File(['PK'], 'Biology.apkg')] },
        });
      });
      let finish!: (value: AnkiLibraryListResponse) => void;
      mocks.listAnkiLibraryCards.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      fireEvent.click(await screen.findByTestId('fc-lib-apkg-summary-study'));
      fireEvent.click(screen.getByTestId('fc-lib-apkg-summary-dismiss'));
      await act(async () => finish({
        items: [{ id: 'late', sourceId: 'doc', front: 'Q', back: 'A', tags: [], task_id: 't', images: [],
          created_at: '', updated_at: '', enqueued: true, suspended: false, isDue: true }],
        page: 1, pageSize: 20, total: 1,
      }));
      expect(study).not.toHaveBeenCalled();
    } finally {
      imported.mockRestore();
      study.mockRestore();
    }
  });

  it('keeps the deck accessible when every imported card is suspended', async () => {
    const imported = vi.spyOn(useFlashcardsLibraryStore.getState(), 'importApkg').mockImplementation(async () => {
      useFlashcardsLibraryStore.setState({
        decks: [{ name: 'Biology', all: 305, due: 0, new: 0, notEnqueued: 0 }],
      });
      return { status: 'imported', documentId: 'suspended', importedCards: 300, mediaImported: 0,
        reviewEnqueued: 300, reviewWithHistory: 300, reviewSuspended: 300 };
    });
    try {
      render(<LibraryScreen />);
      await waitFor(() => expect(useFlashcardsLibraryStore.getState().loading).toBe(false));
      fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
      fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));
      await act(async () => {
        fireEvent.change(screen.getByTestId('fc-lib-apkg-file-input'), {
          target: { files: [new File(['PK'], 'Biology.apkg')] },
        });
      });
      expect(screen.getByTestId('fc-lib-apkg-summary-study')).toBeDisabled();
      expect(screen.getByTestId('fc-lib-apkg-summary-study')).toHaveTextContent('All cards suspended');
      expect(screen.getByTestId('fc-lib-apkg-summary-filter')).toBeEnabled();
    } finally {
      imported.mockRestore();
    }
  });

  it('shows dismissible post-import summary banner after .apkg import with 1-click Start Studying Now & Filter Deck actions (S6)', async () => {
    const importedDeckCards = [
      {
        id: 'apkg-card-1',
        task_id: 'task-apkg',
        front: 'What does this protein diagram show? <img src="plot1.png" /> [sound:pronounce.mp3]',
        back: 'Enzyme kinetics curve <img src="plot2.png" />',
        tags: ['science'],
        images: ['plot1.png', 'plot2.png', 'pronounce.mp3'],
        extra_fields: { _deck: 'Real Media Science' },
        created_at: '2026-11-25T10:00:00Z',
        updated_at: '2026-11-25T10:00:00Z',
        stateId: 'fsrs-apkg-1',
        enqueued: true,
        suspended: false,
        isDue: true,
      },
      {
        id: 'apkg-card-2',
        task_id: 'task-apkg',
        front: 'ATP synthase location <img src="mito.png" />',
        back: 'Inner mitochondrial membrane',
        tags: ['science'],
        images: ['mito.png'],
        extra_fields: { _deck: 'Real Media Science' },
        created_at: '2026-11-25T10:00:01Z',
        updated_at: '2026-11-25T10:00:01Z',
        stateId: 'fsrs-apkg-2',
        enqueued: true,
        suspended: false,
        isDue: true,
      },
    ];

    const startBatchSpy = vi.spyOn(useFsrsReviewStore.getState(), 'startBatchSession').mockResolvedValue(true);
    const importApkgSpy = vi.spyOn(useFlashcardsLibraryStore.getState(), 'importApkg').mockImplementation(async () => {
      useFlashcardsLibraryStore.setState({
        items: importedDeckCards,
        total: 7,
        decks: [
          { name: 'Biology', all: 5, due: 1, new: 2, notEnqueued: 0 },
          { name: 'Real Media Science', all: 2, due: 2, new: 2, notEnqueued: 0 },
        ],
      });
      return {
        status: 'imported' as const,
        importedCards: 2,
        reviewEnqueued: 2,
        reviewWithHistory: 0,
      };
    });

    mocks.listAnkiLibraryCards.mockResolvedValue({
      items: importedDeckCards,
      total: 2,
      page: 1,
      pageSize: 20,
      decks: [
        { name: 'Biology', all: 5, due: 1, new: 2, notEnqueued: 0 },
        { name: 'Real Media Science', all: 2, due: 2, new: 2, notEnqueued: 0 },
      ],
    });

    render(<LibraryScreen />);

    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));
    const apkgInput = screen.getByTestId('fc-lib-apkg-file-input') as HTMLInputElement;
    const apkgFile = new File(['PK\x03\x04dummy'], 'real-media-science-deck.apkg', {
      type: 'application/octet-stream',
    });

    await act(async () => {
      fireEvent.change(apkgInput, { target: { files: [apkgFile] } });
    });

    const summary = await screen.findByTestId('fc-lib-apkg-import-summary');
    expect(summary).toBeInTheDocument();
    expect(screen.getByTestId('fc-lib-apkg-summary-deck')).toHaveTextContent('Real Media Science');
    expect(screen.getByTestId('fc-lib-apkg-summary-cards')).toHaveTextContent('2');
    // 3 images + 1 audio across the 2 imported cards = 4 media files.
    expect(screen.getByTestId('fc-lib-apkg-summary-media')).toHaveTextContent('4');

    // 1-click "Filter Deck in Library"
    await act(async () => {
      fireEvent.click(screen.getByTestId('fc-lib-apkg-summary-filter'));
    });
    expect(useFlashcardsLibraryStore.getState().deckFilter).toBe('Real Media Science');
    expect(useFlashcardsLibraryStore.getState().statusFilter).toBe('all');

    // 1-click "Start Studying Now"
    await act(async () => {
      fireEvent.click(screen.getByTestId('fc-lib-apkg-summary-study'));
    });
    await waitFor(() => {
      expect(startBatchSpy).toHaveBeenCalledWith(
        ['apkg-card-1', 'apkg-card-2'],
        expect.arrayContaining([
          expect.objectContaining({ ankiCardId: 'apkg-card-1', id: 'fsrs-apkg-1' }),
          expect.objectContaining({ ankiCardId: 'apkg-card-2', id: 'fsrs-apkg-2' }),
        ]),
      );
    });
    // Banner closes once study starts.
    expect(screen.queryByTestId('fc-lib-apkg-import-summary')).not.toBeInTheDocument();

    // Re-import and verify manual dismiss button hides banner.
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(screen.getByTestId('fc-lib-import-apkg'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('fc-lib-apkg-file-input'), { target: { files: [apkgFile] } });
    });
    await screen.findByTestId('fc-lib-apkg-import-summary');
    fireEvent.click(screen.getByTestId('fc-lib-apkg-summary-dismiss'));
    expect(screen.queryByTestId('fc-lib-apkg-import-summary')).not.toBeInTheDocument();

    importApkgSpy.mockRestore();
    startBatchSpy.mockRestore();
  });
});
