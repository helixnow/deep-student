import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { isContentDirty, saveContentNow } from '@/features/workbench/apps/content/contentDirtyRegistry';
import { EssayGradingAPI } from '@/essay-grading/essayGradingApi';
import { TauriAPI } from '@/utils/tauriApi';

const mocks = vi.hoisted(() => ({
  stream: {
    startGrading: vi.fn(async () => 'cancelled'),
    cancelGrading: vi.fn(), retryGrading: vi.fn(), resetState: vi.fn(), setGradingResult: vi.fn(),
  },
  settingsStore: new Map<string, string>(),
  roundInputText: 'Nowadays many students spends too much time on phones.',
  roundGradingResult:
    'Nowadays many students <replace old="spends" new="spend" reason="主谓一致"/> too much time on phones.',
}));

vi.mock('@/essay-grading/useEssayGradingStream', () => ({
  useEssayGradingStream: () => mocks.stream,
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
          id: 'round-0',
          session_id: sessionId,
          round_number: 1,
          input_text: 'Earlier essay',
          grading_result: 'Earlier feedback',
          overall_score: 70,
          dimension_scores_json: null,
          created_at: '2026-11-28T00:00:00Z',
        },
        {
          id: 'round-1',
          session_id: sessionId,
          round_number: 2,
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
    setInputText: (text: string) => void;
    topicText: string;
    setTopicText: (text: string) => void;
    onGrade: () => void;
    onRetry: () => void;
    onApplySuggestion: (change: { key?: string; original?: string; replacement?: string }) => void;
    appliedSuggestionKeys: ReadonlySet<string>;
    roundNavigation?: { onPrev: () => void };
  }) => (
    <div>
      {props.roundNavigation && <button onClick={props.roundNavigation.onPrev}>Previous round</button>}
      <div data-testid="essay-input-text">{props.inputText}</div>
      <textarea aria-label="Body" value={props.inputText} onChange={e => props.setInputText(e.target.value)} />
      <textarea aria-label="Topic" value={props.topicText} onChange={e => props.setTopicText(e.target.value)} />
      <button onClick={props.onGrade}>Grade</button>
      <button onClick={props.onRetry}>Retry</button>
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

  it('retries with the revised text and topic after a failed request', async () => {
    mocks.stream.startGrading.mockRejectedValueOnce(new Error('network disconnected'));
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Attempt 1' } });
    await act(async () => { fireEvent.click(screen.getByText('Grade')); });
    expect(mocks.stream.startGrading).toHaveBeenCalledWith(expect.objectContaining({ input_text: 'Attempt 1' }));
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Revised' } });
    fireEvent.change(screen.getByLabelText('Topic'), { target: { value: 'Revised topic' } });
    await act(async () => { fireEvent.click(screen.getByText('Retry')); });
    expect(mocks.stream.startGrading).toHaveBeenLastCalledWith(expect.objectContaining({
      session_id: sessionId, input_text: 'Revised', topic: 'Revised topic', round_number: 3,
    }));
  });

  it('preserves edits made while saving the completed round, including on immediate close', async () => {
    const view = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    const rounds = await EssayGradingAPI.getRounds(sessionId);
    vi.mocked(EssayGradingAPI.getRounds).mockResolvedValueOnce([
      ...rounds,
      { ...rounds[1], id: 'round-2', round_number: 3, input_text: 'Submitted' },
    ]);
    let finish!: () => void;
    vi.mocked(TauriAPI.saveSetting).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    mocks.stream.startGrading.mockResolvedValueOnce('completed');
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Submitted' } });
    await act(async () => { fireEvent.click(screen.getByText('Grade')); });
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Next revision' } });
    await act(async () => { finish(); });
    expect(screen.getByLabelText('Body')).toHaveValue('Next revision');
    expect(isContentDirty('essay', sessionId)).toBe(true);
    view.unmount();
    expect(JSON.parse(localStorage.getItem(`essay_draft_${sessionId}`)!)).toMatchObject({ inputText: 'Next revision' });
  });

  it('keeps manual edits made before the session lookup returns', async () => {
    const session = await EssayGradingAPI.getSession(sessionId);
    let finish!: () => void;
    vi.mocked(EssayGradingAPI.getSession).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(session);
    }));
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Already editing' } });
    await act(async () => { finish(); });
    expect(screen.getByLabelText('Body')).toHaveValue('Already editing');
    expect(isContentDirty('essay', sessionId)).toBe(true);
  });

  it('restores the SQLite draft and flushes fresh edits under StrictMode effect replay', async () => {
    mocks.settingsStore.set(`essay.draft.${sessionId}`, JSON.stringify({ inputText: 'Saved revision' }));
    const view = render(<React.StrictMode><EssayGradingWorkbench dstuMode={makeDstuMode()} /></React.StrictMode>);
    await screen.findByText('Previous round');
    expect(screen.getByLabelText('Body')).toHaveValue('Saved revision');
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Further edits' } });
    view.unmount();
    expect(JSON.parse(localStorage.getItem(`essay_draft_${sessionId}`)!)).toMatchObject({ inputText: 'Further edits' });
  });

  it('flushes typing when closing before the SQLite draft read has settled', async () => {
    const getSetting = vi.mocked(TauriAPI.getSetting);
    const original = getSetting.getMockImplementation()!;
    getSetting.mockImplementation(key => key === `essay.draft.${sessionId}`
      ? new Promise(() => {})
      : original(key));
    try {
      const view = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
      await screen.findByText('Previous round');
      fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Last keystroke' } });
      view.unmount();
      expect(JSON.parse(localStorage.getItem(`essay_draft_${sessionId}`)!)).toMatchObject({ inputText: 'Last keystroke' });
    } finally {
      getSetting.mockImplementation(original);
    }
  });

  it('prefers a late draft topic over the previous graded topic without overwriting manual edits', async () => {
    mocks.settingsStore.set(`essay_grading.session_context.${sessionId}`, JSON.stringify({ topicText: 'Old topic' }));
    const getSetting = vi.mocked(TauriAPI.getSetting);
    const original = getSetting.getMockImplementation()!;
    let finish!: () => void;
    getSetting.mockImplementation(key => key === `essay.draft.${sessionId}`
      ? new Promise(resolve => { finish = () => resolve(JSON.stringify({ topicText: 'Draft topic' })); })
      : original(key));
    try {
      for (const edited of [false, true]) {
        localStorage.clear();
        const view = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
        await screen.findByDisplayValue('Old topic');
        if (edited) fireEvent.change(screen.getByLabelText('Topic'), { target: { value: 'Typed topic' } });
        await act(async () => { finish(); });
        expect(screen.getByLabelText('Topic')).toHaveValue(edited ? 'Typed topic' : 'Draft topic');
        view.unmount();
      }
    } finally {
      getSetting.mockImplementation(original);
    }
  });

  it('keeps the window open if the document changed during Save & Close', async () => {
    const view = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    let finish!: () => void;
    vi.mocked(TauriAPI.saveSetting).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Old revision' } });
    const saving = saveContentNow('essay', sessionId);
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'New revision' } });
    finish();
    expect(await saving).toBe(false);
    view.unmount();
    expect(JSON.parse(localStorage.getItem(`essay_draft_${sessionId}`)!)).toMatchObject({ inputText: 'New revision' });
  });

  it('waits for removal of a superseded SQLite draft before confirming Save & Close', async () => {
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    let finish!: () => void;
    vi.mocked(TauriAPI.deleteSetting).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const closed = vi.fn();
    const saving = saveContentNow('essay', sessionId).then(closed);
    await act(async () => {});
    expect(TauriAPI.deleteSetting).toHaveBeenCalledWith(`essay.draft.${sessionId}`);
    expect(closed).not.toHaveBeenCalled();
    finish();
    await saving;
    expect(closed).toHaveBeenCalledWith(true);
  });

  it('uses the selected history round as revision context and preserves it on cancellation', async () => {
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    fireEvent.click(await screen.findByText('Previous round'));
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Revising round one' } });
    await act(async () => { fireEvent.click(screen.getByText('Grade')); });
    await act(async () => { fireEvent.click(screen.getByText('Grade')); });
    expect(mocks.stream.startGrading).toHaveBeenCalledTimes(2);
    expect(mocks.stream.startGrading).toHaveBeenLastCalledWith(expect.objectContaining({
      round_number: 3, previous_input: 'Earlier essay', previous_result: 'Earlier feedback',
    }));
  });

  it('does not reuse a completed round number after a refresh failure or erase another draft', async () => {
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    localStorage.setItem('essay_draft_new', 'Different essay');
    mocks.stream.startGrading.mockResolvedValueOnce('completed');
    vi.mocked(EssayGradingAPI.getRounds).mockRejectedValueOnce(new Error('Refresh failed'));
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Third' } });
    await act(async () => { fireEvent.click(screen.getByText('Grade')); });
    expect(localStorage.getItem('essay_draft_new')).toBe('Different essay');
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Fourth' } });
    await act(async () => { fireEvent.click(screen.getByText('Grade')); });
    expect(mocks.stream.startGrading).toHaveBeenLastCalledWith(expect.objectContaining({ round_number: 4 }));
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
