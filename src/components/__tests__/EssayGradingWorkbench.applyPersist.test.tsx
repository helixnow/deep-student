import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { saveContentNow } from '@/features/workbench/apps/content/contentDirtyRegistry';

const mocks = vi.hoisted(() => ({
  settingsStore: new Map<string, string>(),
  roundInputText: 'Nowadays many students spends too much time on phones.',
  roundGradingResult:
    'Nowadays many students <replace old="spends" new="spend" reason="主谓一致"/> too much time on phones.',
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock('@/utils/tauriApi', () => ({
  ocrExtractText: vi.fn(async () => ''),
  TauriAPI: {
    getSetting: vi.fn(async (key: string) => mocks.settingsStore.get(key) ?? null),
    saveSetting: vi.fn(async (key: string, value: string) => {
      mocks.settingsStore.set(key, value);
    }),
    deleteSetting: vi.fn(async (key: string) => {
      mocks.settingsStore.delete(key);
    }),
  },
}));

vi.mock('@/essay-grading/essayGradingApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/essay-grading/essayGradingApi')>();
  return {
    ...actual,
    EssayGradingAPI: {
      ...actual.EssayGradingAPI,
      getModels: vi.fn(async () => []),
      getGradingModes: vi.fn(async () => []),
      getSession: vi.fn(async (id: string) => ({
        id,
        title: 'Test Essay',
        essay_type: 'argumentative',
        grade_level: 'high_school',
        created_at: '2026-11-29T00:00:00Z',
        updated_at: '2026-11-29T00:00:00Z',
      })),
      getRounds: vi.fn(async (sessionId: string) => [
        {
          id: 'round-1',
          session_id: sessionId,
          round_number: 1,
          input_text: mocks.roundInputText,
          grading_result: mocks.roundGradingResult,
          overall_score: 82,
          dimension_scores_json: null,
          created_at: '2026-11-29T00:00:00Z',
        },
      ]),
    },
  };
});

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/shared/notes', () => ({
  useSaveAsNoteFlow: () => ({ start: vi.fn(), pickerProps: { open: false, onOpenChange: vi.fn() } }),
  SaveAsNoteFolderPicker: () => null,
}));

vi.mock('@/components/essay-grading/GradingMain', () => ({
  GradingMain: (props: {
    inputText: string;
    onApplySuggestion: (change: { key?: string; original?: string; replacement?: string }) => void;
    appliedSuggestionKeys: ReadonlySet<string>;
  }) => (
    <div>
      <div data-testid="essay-input-text">{props.inputText}</div>
      <div data-testid="essay-applied-count">{props.appliedSuggestionKeys.size}</div>
      <button
        type="button"
        data-testid="apply-spend-btn"
        onClick={() =>
          props.onApplySuggestion({
            key: 'sug-spends-spend',
            original: 'spends',
            replacement: 'spend',
          })
        }
      >
        应用修改
      </button>
    </div>
  ),
}));

import { EssayGradingWorkbench } from '@/components/EssayGradingWorkbench';

describe('EssayGradingWorkbench apply suggestion -> save & close -> F5 persistence', () => {
  const sessionId = 'essay-persist-f5';

  const makeDstuMode = () => ({
    resourceId: sessionId,
    session: {
      id: sessionId,
      title: 'Test Essay',
      // Reopening from DSTU pre-populates inputText with the latest graded round ("spends")
      inputText: mocks.roundInputText,
      essayType: 'argumentative',
      gradeLevel: 'high_school',
      modeId: 'practice',
      rounds: [],
      isFavorite: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocks.settingsStore.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('persists applied suggestion text (spend) across Save & Close and F5 remount via localStorage', async () => {
    const first = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);

    await waitFor(() => {
      expect(screen.getByTestId('essay-input-text')).toHaveTextContent(
        'Nowadays many students spends too much time on phones.',
      );
    });

    // Apply suggestion: spends -> spend
    fireEvent.click(screen.getByTestId('apply-spend-btn'));
    expect(screen.getByTestId('essay-input-text')).toHaveTextContent(
      'Nowadays many students spend too much time on phones.',
    );
    expect(screen.getByTestId('essay-applied-count')).toHaveTextContent('1');

    // Trigger "Save & Close" registry handler
    await act(async () => {
      await saveContentNow('essay', sessionId);
    });

    // Unmount and remount cleanly (simulating F5 reload)
    first.unmount();
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);

    await waitFor(() => {
      expect(screen.getByTestId('essay-input-text')).toHaveTextContent(
        'Nowadays many students spend too much time on phones.',
      );
      expect(screen.getByTestId('essay-applied-count')).toHaveTextContent('1');
    });
  });

  it('also restores applied suggestion text (spend) from SQLite fallback when localStorage is cleared on F5', async () => {
    const first = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);

    await waitFor(() => {
      expect(screen.getByTestId('essay-input-text')).toHaveTextContent('spends');
    });

    fireEvent.click(screen.getByTestId('apply-spend-btn'));
    await act(async () => {
      await saveContentNow('essay', sessionId);
    });

    first.unmount();
    // Simulate WebView / origin change where localStorage is wiped but SQLite settings remain
    localStorage.clear();

    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);

    await waitFor(() => {
      expect(screen.getByTestId('essay-input-text')).toHaveTextContent(
        'Nowadays many students spend too much time on phones.',
      );
      expect(screen.getByTestId('essay-applied-count')).toHaveTextContent('1');
    });
  });
});
