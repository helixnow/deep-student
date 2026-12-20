import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TranslationSession } from '@/dstu/adapters/translationDstuAdapter';

const mocks = vi.hoisted(() => ({
  getTranslation: vi.fn(),
  updateTranslation: vi.fn(),
  rename: vi.fn(),
  clearTranslationDraftSnapshot: vi.fn(),
  saveTranslationDraftSnapshot: vi.fn(),
  readTranslationDraftSnapshot: vi.fn<() => Partial<TranslationSession> | null>(() => null),
}));

const stableT = (key: string) => key;
const stableI18n = { language: 'zh-CN' };

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: stableT,
    i18n: stableI18n,
  }),
}));

vi.mock('@/dstu/adapters/translationDstuAdapter', () => ({
  translationDstuAdapter: {
    getTranslation: mocks.getTranslation,
    updateTranslation: mocks.updateTranslation,
  },
  dstuNodeToTranslationSession: (node: { id: string; metadata?: Record<string, unknown> }) => ({
    id: node.id,
    title: 'Translation',
    sourceText: String(node.metadata?.sourceText ?? ''),
    translatedText: String(node.metadata?.translatedText ?? ''),
    srcLang: 'en',
    tgtLang: 'zh-CN',
    formality: 'auto',
    domain: 'general',
    glossary: node.metadata?.glossary ?? [],
    createdAt: '2026-11-30T00:00:00Z',
    updatedAt: '2026-11-30T00:00:00Z',
  }),
}));

vi.mock('@/dstu', () => ({
  dstu: { rename: mocks.rename },
  EMPTY_RESOURCE_TEMPLATES: {
    translation: { defaultName: '新翻译' },
    essay: { defaultName: '新作文' },
  },
}));

vi.mock('@/translation', () => ({
  clearTranslationDraftSnapshot: mocks.clearTranslationDraftSnapshot,
  saveTranslationDraftSnapshot: mocks.saveTranslationDraftSnapshot,
  readTranslationDraftSnapshot: mocks.readTranslationDraftSnapshot,
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useIsMobile: () => false,
}));

vi.mock('@/logging/errorReporter', () => ({
  reportFrontendError: vi.fn(async () => undefined),
}));

vi.mock('@/features/workbench/apps/content/contentAgentSurfaces', () => ({
  registerContentAgentSurface: () => () => {},
}));

vi.mock('@/features/pdf/components/PdfSelectionActions', () => ({
  PdfSelectionActions: () => null,
}));

vi.mock('@/components/TranslateWorkbench', () => ({
  TranslateWorkbench: ({
    dstuMode,
  }: {
    dstuMode: {
      session: TranslationSession | null;
      onSessionSave: (s: TranslationSession) => Promise<void>;
    };
  }) => (
    <div>
      <output data-testid="active-glossary">{JSON.stringify(dstuMode.session?.glossary)}</output>
      <output data-testid="active-source">{dstuMode.session?.sourceText}</output>
      <output data-testid="active-target">{dstuMode.session?.translatedText}</output>
      <button
        type="button"
        onClick={() => {
          if (dstuMode.session) {
            void dstuMode.onSessionSave({ ...dstuMode.session, sourceText: 'Revised', updatedAt: Date.now() })
              .catch(() => undefined);
          }
        }}
      >
        Save revision
      </button>
      <button
        type="button"
        onClick={() =>
          void dstuMode.onSessionSave({
            ...(dstuMode.session ?? {
              id: 'tr-node-1',
              srcLang: 'en',
              tgtLang: 'zh-CN',
              glossary: [],
              createdAt: 1,
              updatedAt: 1,
            }),
            sourceText: '',
            translatedText: '',
            updatedAt: Date.now(),
          })
        }
      >
        Trigger Clear Save
      </button>
    </div>
  ),
}));

import TranslationContentView from '../TranslationContentView';
import { buildTranslationAutoTitle } from '@/dstu/autoTitle';

describe('TranslationContentView session lifecycle', () => {
  beforeEach(() => {
    mocks.getTranslation.mockReset();
    mocks.updateTranslation.mockReset();
    mocks.rename.mockReset();
    mocks.clearTranslationDraftSnapshot.mockReset();
    mocks.saveTranslationDraftSnapshot.mockReset();
    mocks.readTranslationDraftSnapshot.mockReset().mockReturnValue(null);
    mocks.updateTranslation.mockResolvedValue({ ok: true, value: undefined });
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps a language-only node locked through failed retries and opens it only after reading the body', async () => {
    const node = { id: 'tr-retry', name: 'Retry', type: 'translation' } as any;
    const error = new Error('read failed');
    mocks.getTranslation.mockResolvedValueOnce({ ok: false, error })
      .mockResolvedValueOnce({ ok: false, error })
      .mockResolvedValueOnce({ ok: true, value: { ...node, metadata: { sourceText: 'Recovered' } } });
    render(<TranslationContentView node={node} />);
    const retry = await screen.findByRole('button', { name: 'common:retry' });
    await act(async () => { fireEvent.click(retry); });
    expect(mocks.getTranslation).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('active-source')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    expect(await screen.findByTestId('active-source')).toHaveTextContent('Recovered');
    expect(mocks.updateTranslation).not.toHaveBeenCalled();
  });

  it('orders writes to a document and prevents an older failure from offering a stale retry', async () => {
    const node = { id: 'tr-save', name: 'Draft', type: 'translation', metadata: { sourceText: 'First' } } as any;
    mocks.getTranslation.mockResolvedValue({ ok: true, value: node });
    let failFirst!: () => void;
    mocks.updateTranslation.mockReturnValueOnce(new Promise(resolve => {
      failFirst = () => resolve({ ok: false, error: new Error('old write failed') });
    }));
    render(<TranslationContentView node={node} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save revision' }));
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Clear Save' }));
    const writesBeforeSettlement = mocks.updateTranslation.mock.calls.length;
    await act(async () => failFirst());
    expect(writesBeforeSettlement).toBe(1);
    expect(mocks.updateTranslation.mock.calls.map(([s]) => s.sourceText)).toEqual(['Revised', '']);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('active-source')).toBeEmptyDOMElement();
  });

  it('keeps the latest draft when the previous save finishes before the next debounce fires', async () => {
    const node = { id: 'tr-late', name: 'Draft', type: 'translation', metadata: { sourceText: 'First' } } as any;
    mocks.getTranslation.mockResolvedValue({ ok: true, value: node });
    let finish!: () => void;
    mocks.updateTranslation.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ok: true, value: undefined });
    }));
    render(<TranslationContentView node={node} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save revision' }));
    const submitted = mocks.updateTranslation.mock.calls[0]![0];
    mocks.readTranslationDraftSnapshot.mockReturnValue({
      id: node.id, sourceText: 'Latest', translatedText: '', updatedAt: submitted.updatedAt + 1,
    });
    await act(async () => finish());
    expect(mocks.saveTranslationDraftSnapshot).not.toHaveBeenCalled();
    expect(mocks.clearTranslationDraftSnapshot).not.toHaveBeenCalled();
  });

  it('lets B open and retry its own failed save before the pending write to A settles', async () => {
    const node = { id: 'tr-writer-a', name: 'A', type: 'translation', metadata: { sourceText: 'First' } } as any;
    const other = { ...node, id: 'tr-writer-b', name: 'B', metadata: { sourceText: 'Second' } };
    mocks.getTranslation.mockResolvedValueOnce({ ok: true, value: node })
      .mockResolvedValueOnce({ ok: true, value: other });
    let finish!: () => void;
    mocks.updateTranslation.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ok: true, value: undefined });
    })).mockResolvedValueOnce({ ok: false, error: new Error('retry needed') });
    const view = render(<TranslationContentView node={node} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save revision' }));
    view.rerender(<TranslationContentView node={other} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save revision' }));
    const retry = await screen.findByRole('button', { name: 'translation:contentView.save_retry' });
    await act(async () => { fireEvent.click(retry); });
    expect(mocks.updateTranslation.mock.calls.map(([s]) => s.id)).toEqual([node.id, other.id, other.id]);
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => finish());
    expect(screen.getByTestId('active-source')).toHaveTextContent('Revised');
  });

  it('reads the final body on return to A even when A had a pending save before switching to B', async () => {
    const node = { id: 'tr-reopen', name: 'A', type: 'translation', metadata: { sourceText: 'First' } } as any;
    const other = { ...node, id: 'tr-temp', name: 'B' };
    mocks.getTranslation.mockResolvedValueOnce({ ok: true, value: node })
      .mockResolvedValueOnce({ ok: true, value: other })
      .mockResolvedValueOnce({ ok: true, value: { ...node, metadata: { sourceText: 'Revised', glossary: [['A', '甲']] } } });
    let finish!: () => void;
    mocks.updateTranslation.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ok: true, value: undefined });
    }));
    const view = render(<TranslationContentView node={node} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save revision' }));
    view.rerender(<TranslationContentView node={other} />);
    view.rerender(<TranslationContentView node={node} />);
    expect(mocks.getTranslation).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    expect(mocks.getTranslation).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('active-glossary')).toHaveTextContent('[["A","甲"]]');
  });

  it('ignores the old body when returning to the same node through another document', async () => {
    const node = { id: 'tr-a', name: 'A', type: 'translation' } as any;
    const other = { ...node, id: 'tr-b' };
    let finishOldRead!: () => void;
    mocks.getTranslation.mockReturnValueOnce(new Promise(resolve => {
      finishOldRead = () => resolve({ ok: true, value: { ...node, metadata: { sourceText: 'Old' } } });
    })).mockResolvedValueOnce({ ok: true, value: other })
      .mockResolvedValueOnce({ ok: true, value: { ...node, metadata: { sourceText: 'Current' } } });
    const view = render(<TranslationContentView node={node} />);
    view.rerender(<TranslationContentView node={other} />);
    view.rerender(<TranslationContentView node={node} />);
    expect(await screen.findByTestId('active-source')).toHaveTextContent('Current');
    await act(async () => finishOldRead());
    expect(screen.getByTestId('active-source')).toHaveTextContent('Current');
  });

  it('does not empty an open document when a metadata refresh has no text and the body fails to load', async () => {
    const node = { id: 'tr-refresh', name: 'A', type: 'translation' } as any;
    mocks.getTranslation.mockResolvedValueOnce({ ok: true, value: { ...node, metadata: { sourceText: 'Keep' } } })
      .mockResolvedValueOnce({ ok: false, error: new Error('refresh failed') });
    const view = render(<TranslationContentView node={node} />);
    expect(await screen.findByTestId('active-source')).toHaveTextContent('Keep');
    await act(async () => { view.rerender(<TranslationContentView node={{ ...node, name: 'B' }} />); });
    expect(screen.getByTestId('active-source')).toHaveTextContent('Keep');
  });

  it.each([true, false])('respects an explicitly emptied field in the newer copy (newer draft: %s)', async (newerDraft) => {
    const node = {
      id: 'tr-empty', name: 'A', type: 'translation',
      metadata: { sourceText: newerDraft ? 'old' : '', translatedText: 'target' },
    } as any;
    mocks.getTranslation.mockResolvedValue({ ok: true, value: node });
    mocks.readTranslationDraftSnapshot.mockReturnValue({
      id: node.id, sourceText: newerDraft ? '' : 'old', translatedText: 'target',
      updatedAt: Date.parse(newerDraft ? '2026-12-01T00:00:00Z' : '2026-11-28T00:00:00Z'),
    });
    render(<TranslationContentView node={node} />);
    expect(await screen.findByTestId('active-target')).toHaveTextContent('target');
    expect(screen.getByTestId('active-source')).toBeEmptyDOMElement();
  });

  it('resets an auto-generated node title back to default when cleared and clears draft snapshot', async () => {
    const sourceText = 'Eigenvalues reveal the principal directions of a linear map.';
    const autoTitle = buildTranslationAutoTitle(sourceText)!;

    const node = {
      id: 'tr-node-1',
      name: autoTitle,
      type: 'translation',
      metadata: {
        sourceText,
        translatedText: '特征值揭示了线性映射的主方向。',
      },
    } as any;

    mocks.getTranslation.mockResolvedValue({ ok: true, value: node });

    render(<TranslationContentView node={node} />);

    const clearBtn = await screen.findByRole('button', { name: 'Trigger Clear Save' });
    await act(async () => {
      fireEvent.click(clearBtn);
    });

    await waitFor(() => {
      expect(mocks.updateTranslation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'tr-node-1',
          sourceText: '',
          translatedText: '',
        }),
      );
    });

    expect(mocks.clearTranslationDraftSnapshot).toHaveBeenCalledWith('tr-node-1');
    expect(mocks.saveTranslationDraftSnapshot).not.toHaveBeenCalled();
    expect(mocks.rename).toHaveBeenCalledWith('/tr-node-1', '新翻译');
  });

  it('preserves a manually user-renamed title when cleared', async () => {
    const sourceText = 'Eigenvalues reveal the principal directions of a linear map.';
    const node = {
      id: 'tr-node-2',
      name: 'Linear Algebra Final Review',
      type: 'translation',
      metadata: {
        sourceText,
        translatedText: '特征值揭示了线性映射的主方向。',
      },
    } as any;

    mocks.getTranslation.mockResolvedValue({ ok: true, value: node });

    render(<TranslationContentView node={node} />);

    const clearBtn = await screen.findByRole('button', { name: 'Trigger Clear Save' });
    await act(async () => {
      fireEvent.click(clearBtn);
    });

    await waitFor(() => {
      expect(mocks.updateTranslation).toHaveBeenCalled();
    });

    expect(mocks.clearTranslationDraftSnapshot).toHaveBeenCalledWith('tr-node-2');
    expect(mocks.rename).not.toHaveBeenCalled();
  });
});
