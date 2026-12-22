import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { isContentDirty, saveContentNow } from '@/features/workbench/apps/content/contentDirtyRegistry';
import { EssayGradingAPI } from '@/essay-grading/essayGradingApi';
import { TauriAPI } from '@/utils/tauriApi';
import type { GradingRequest } from '@/essay-grading/useEssayGradingStream';
import { StreamingAnnotatedText } from '@/components/essay-grading/StreamingAnnotatedText';
import { showGlobalNotification } from '@/components/UnifiedNotification';

const mocks = vi.hoisted(() => ({
  stream: {
    startGrading: vi.fn(async (_request: GradingRequest) => 'cancelled'),
    listeners: new Map<string, (event: { payload: Record<string, unknown> }) => void>(),
  },
  settingsStore: new Map<string, string>(),
  saveTextFile: vi.fn(async (_params: { content: string }) => ({ canceled: false })),
  saveNote: vi.fn(),
  clipboard: vi.fn(),
  renderAnnotations: false,
  roundInputText: 'Nowadays many students spends too much time on phones.',
  roundGradingResult:
    'Nowadays many students <replace old="spends" new="spend" reason="主谓一致"/> too much time on phones.',
}));

// Keep the real stream hook, including its cancellation and command-response fallback.
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
    mocks.stream.listeners.set(name, handler);
    return () => { mocks.stream.listeners.delete(name); };
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (name: string, args: { request: GradingRequest }) => {
    if (name !== 'essay_grading_stream') return null;
    const { request } = args;
    if (await mocks.stream.startGrading(request) !== 'completed') return null;
    return {
      round_id: 'round-2', session_id: request.session_id, round_number: request.round_number,
      grading_result: 'New feedback', overall_score: 85, dimension_scores_json: null,
      created_at: '2026-11-30T00:00:00Z',
    };
  }),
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

vi.mock('@/utils/fileManager', () => ({ fileManager: { saveTextFile: mocks.saveTextFile } }));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: mocks.clipboard }));
vi.mock('@/shared/notes', () => ({
  useSaveAsNoteFlow: () => ({ start: mocks.saveNote, pickerProps: { open: false, onOpenChange: vi.fn() } }),
  SaveAsNoteFolderPicker: () => null,
}));

vi.mock('@/components/essay-grading/GradingMain', () => ({
  GradingMain: (props: React.ComponentProps<typeof import('@/components/essay-grading/GradingMain').GradingMain>) => (
    <div>
      <textarea aria-label="Body" value={props.inputText} onChange={event => props.setInputText(event.target.value)} />
      <textarea aria-label="Topic" value={props.topicText} onChange={event => props.setTopicText(event.target.value)} />
      <div data-testid="result">{props.gradingResult}</div>
      <div data-testid="original">{props.originalText}</div>
      <div data-testid="round">{props.currentRound}</div>
      <button onClick={props.onGrade}>Grade</button>
      {props.isGrading && <button onClick={props.onCancelGrading}>Stop</button>}
      {props.canRetry && <button onClick={props.onRetry}>Retry</button>}
      {props.roundNavigation && <button onClick={props.roundNavigation.onPrev}>Previous round</button>}
      <button onClick={props.onExportResult}>Export</button>
      <button onClick={props.onSaveAsNote}>Note</button>
      <button onClick={props.onCopyResult}>Copy</button>
      {mocks.renderAnnotations && <StreamingAnnotatedText
        text={props.gradingResult} isStreaming={false} showScore={false}
        onApplySuggestion={props.onApplySuggestion} onUndoSuggestion={props.onUndoSuggestion}
        appliedSuggestionKeys={props.appliedSuggestionKeys}
      />}
      <div data-testid="essay-input-text">{props.inputText}</div>
      <div data-testid="essay-applied-count">{props.appliedSuggestionKeys?.size}</div>
      <button
        type="button"
        data-testid="apply-spend-btn"
        onClick={() =>
          props.onApplySuggestion?.({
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

describe('EssayGradingWorkbench draft and round persistence', () => {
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
    mocks.renderAnnotations = false;
    cleanup();
  });

  it.each(['same24', 'emoji', 'gone', 'overlap', 'undoGone'])('真实 Workbench 处理建议与撤销 %s', async scenario => {
    const repeated = '两边上下文相同'.repeat(5);
    const overlap = scenario === 'overlap';
    const old = overlap ? '人人' : '我走了15公里。';
    const next = overlap ? '都' : '我走了15 km。';
    const left = overlap ? '清晨，人' : next + repeated + old + repeated + '第二天，' + repeated;
    const right = overlap ? '准备出发。' : repeated;
    const input = left + old + right;
    const grading = left + `<replace old="${old}" new="${next}" reason="修改"/>` + right;
    const rounds = await EssayGradingAPI.getRounds(sessionId);
    vi.mocked(EssayGradingAPI.getRounds).mockResolvedValueOnce([
      rounds[0], { ...rounds[1], input_text: input, grading_result: grading },
    ]);
    mocks.renderAnnotations = true;
    const { container } = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    const body = screen.getByLabelText('Body');
    expect(body).toHaveValue(input);
    const prefix = scenario === 'emoji' ? '🌙' : '';
    const original = prefix + left + (scenario === 'gone' ? '我走了20公里。' : old) + right;
    fireEvent.change(body, { target: { value: original } });
    fireEvent.click(container.querySelector('[data-marker-index]')!);
    fireEvent.click(screen.getByText('essay_grading:markers.apply'));
    if (scenario === 'gone') {
      expect(body).toHaveValue(original);
      expect(screen.getByTestId('essay-applied-count')).toHaveTextContent('0');
      expect(showGlobalNotification).toHaveBeenCalledWith('warning', 'essay_grading:toast.suggestion_not_found');
      return;
    }
    expect(body).toHaveValue(prefix + left + next + right);
    expect(screen.getByTestId('essay-applied-count')).toHaveTextContent('1');
    const edited = left + '自己已改写。' + right;
    if (scenario === 'undoGone') fireEvent.change(body, { target: { value: edited } });
    fireEvent.click(screen.getByText('essay_grading:markers.undo'));
    if (scenario === 'undoGone') {
      expect(body).toHaveValue(edited);
      expect(screen.getByTestId('essay-applied-count')).toHaveTextContent('1');
      expect(showGlobalNotification).toHaveBeenCalledWith('warning', 'essay_grading:toast.suggestion_undo_failed');
    } else {
      expect(body).toHaveValue(original);
      expect(screen.getByTestId('essay-applied-count')).toHaveTextContent('0');
    }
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
    expect(screen.getByTestId('round')).toHaveTextContent('1');
    expect(screen.getByTestId('result')).toHaveTextContent('Earlier feedback');
    expect(screen.getByLabelText('Body')).toHaveValue('Revising round one');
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

  it.each(['local', 'sqlite'])('reopens a revision with its source feedback via %s', async store => {
    const view = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    fireEvent.click(await screen.findByText('Previous round'));
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Revision of round one' } });
    if (store === 'local') {
      view.unmount(); // Flush the debounced draft immediately.
    } else {
      expect(await saveContentNow('essay', sessionId)).toBe(true);
      view.unmount();
      localStorage.clear();
    }

    const getSetting = vi.mocked(TauriAPI.getSetting);
    const read = getSetting.getMockImplementation()!;
    let finish!: () => void;
    if (store === 'sqlite') {
      getSetting.mockImplementation(key => key === `essay.draft.${sessionId}`
        ? new Promise(resolve => { finish = () => resolve(read(key)); })
        : read(key));
    }
    try {
      render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
      await screen.findByText('Previous round');
      if (store === 'sqlite') await act(async () => { finish(); });
      expect(screen.getByLabelText('Body')).toHaveValue('Revision of round one');
      expect(screen.getByTestId('original')).toHaveTextContent('Earlier essay');
      expect(screen.getByTestId('result')).toHaveTextContent('Earlier feedback');
      expect(screen.getByTestId('round')).toHaveTextContent('1');
      expect(isContentDirty('essay', sessionId)).toBe(true);
      await act(async () => { fireEvent.click(screen.getByText('Grade')); });
      expect(mocks.stream.startGrading).toHaveBeenCalledWith(expect.objectContaining({
        input_text: 'Revision of round one', previous_input: 'Earlier essay',
        previous_result: 'Earlier feedback', round_number: 3,
      }));
    } finally {
      getSetting.mockImplementation(read);
    }
  });

  it('submits only the active draft and flushes each resource under its own key', async () => {
    const first = makeDstuMode();
    const second = makeDstuMode();
    second.session.id = second.resourceId = 'essay-second';
    const tabs = (active: number) => (
      <>
        <EssayGradingWorkbench dstuMode={first} isActive={active === 1} />
        <EssayGradingWorkbench dstuMode={second} isActive={active === 2} />
      </>
    );
    const view = render(tabs(1));
    await screen.findAllByText('Previous round');
    const [a, b] = screen.getAllByLabelText('Body');
    fireEvent.change(a, { target: { value: '第一篇草稿' } });
    fireEvent.change(b, { target: { value: 'Second draft' } });
    fireEvent.keyDown(a, { key: 'Enter', ctrlKey: true, isComposing: true });
    expect(mocks.stream.startGrading).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(a, { key: 'Enter', ctrlKey: true }); });
    view.rerender(tabs(2));
    await act(async () => { fireEvent.keyDown(b, { key: 'Enter', metaKey: true }); });
    expect(mocks.stream.startGrading).toHaveBeenCalledTimes(2);
    expect(mocks.stream.startGrading).toHaveBeenNthCalledWith(1, expect.objectContaining({
      session_id: sessionId, input_text: '第一篇草稿',
    }));
    expect(mocks.stream.startGrading).toHaveBeenNthCalledWith(2, expect.objectContaining({
      session_id: second.session.id, input_text: 'Second draft',
    }));
    fireEvent(window, new Event('pagehide'));
    expect(JSON.parse(localStorage.getItem(`essay_draft_${sessionId}`)!)).toMatchObject({ inputText: '第一篇草稿' });
    expect(JSON.parse(localStorage.getItem('essay_draft_essay-second')!)).toMatchObject({ inputText: 'Second draft' });
  });

  it('does not start grading behind the unsaved round switch confirmation', async () => {
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    const previous = await screen.findByText('Previous round');
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Unsaved' } });
    fireEvent.click(previous);
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true }); });
    expect(mocks.stream.startGrading).not.toHaveBeenCalled();
  });

  it('keeps legacy text drafts intact offline and never reports a cancelled export as saved', async () => {
    localStorage.setItem(`essay_draft_${sessionId}`, 'Legacy draft');
    mocks.saveTextFile.mockResolvedValueOnce({ canceled: true });
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      const view = render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
      await screen.findByText('Previous round');
      expect(screen.getByLabelText('Body')).toHaveValue('Legacy draft');
      fireEvent.click(screen.getByText('Grade'));
      expect(mocks.stream.startGrading).not.toHaveBeenCalled();
      expect(showGlobalNotification).toHaveBeenCalledWith('warning', 'essay_grading:errors.offline');
      fireEvent.click(screen.getByText('Export'));
      await waitFor(() => expect(mocks.saveTextFile).toHaveBeenCalledOnce());
      expect(showGlobalNotification).not.toHaveBeenCalledWith('success', 'essay_grading:result_section.exported');
      view.unmount();
      expect(JSON.parse(localStorage.getItem(`essay_draft_${sessionId}`)!)).toMatchObject({ inputText: 'Legacy draft' });
    } finally {
      online.mockRestore();
    }
  });

  it('associates interrupted feedback with the submitted revision, even after further edits', async () => {
    mocks.stream.startGrading.mockImplementationOnce(() => new Promise(() => {}));
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'The submitted version' } });
    await act(async () => { fireEvent.click(screen.getByText('Grade')); });
    const [{ stream_session_id }] = mocks.stream.startGrading.mock.calls[0];
    const emit = mocks.stream.listeners.get(`essay_grading_stream_${stream_session_id}`)!;
    act(() => emit({ payload: { type: 'data', chunk: 'Partial feedback' } }));
    expect(screen.getByTestId('original')).toHaveTextContent('The submitted version');
    await act(async () => { fireEvent.click(screen.getByText('Stop')); });
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'Next edit' } });
    expect(screen.getByTestId('original')).toHaveTextContent('The submitted version');
    expect(screen.getByTestId('round')).toHaveTextContent('3');
    fireEvent.click(screen.getByText('Export'));
    await waitFor(() => expect(mocks.saveTextFile).toHaveBeenCalledOnce());
    const [{ content }] = mocks.saveTextFile.mock.calls[0];
    expect(content).toContain('The submitted version');
    expect(content).toContain('Next edit');
    expect(content).toContain('essay_grading:partial_result.hint');
    expect(content).toContain('Partial feedback');
    expect(content).not.toContain(mocks.roundInputText);
  });

  it('keeps graded and revised versions distinct in the exported report and note', async () => {
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    fireEvent.click(screen.getByTestId('apply-spend-btn'));
    fireEvent.click(screen.getByText('Export'));
    fireEvent.click(screen.getByText('Note'));
    await waitFor(() => expect(mocks.saveTextFile).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.saveNote).toHaveBeenCalledOnce());
    for (const { content } of [mocks.saveTextFile.mock.calls[0][0], mocks.saveNote.mock.calls[0][0]]) {
      expect(content).toContain(mocks.roundInputText);
      expect(content).toContain(mocks.roundInputText.replace('spends', 'spend'));
      expect(content).toContain('~~spends~~ → **spend**');
    }
  });

  it('copies readable feedback instead of exposing the grading protocol', async () => {
    render(<EssayGradingWorkbench dstuMode={makeDstuMode()} />);
    await screen.findByText('Previous round');
    fireEvent.click(screen.getByText('Copy'));
    await waitFor(() => expect(mocks.clipboard).toHaveBeenCalledOnce());
    const [text] = mocks.clipboard.mock.calls[0];
    expect(text).toContain('spends → spend');
    expect(text).not.toContain('<replace');
  });
});
