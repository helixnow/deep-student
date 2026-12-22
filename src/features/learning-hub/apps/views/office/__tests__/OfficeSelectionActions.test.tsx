import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SelectionTargetSessionProvider } from '@/shared/selection/SelectionTargetSessionContext';
import { selectionAnchor } from '@/dstu/selectionAnchor';
import { OfficeSelectionActions, type OfficeSelectionActionsProps } from '../OfficeSelectionActions';
import { officeSelectionNote, officeSelectionSource } from '../officeSelectionSource';

const { ask, cards, save, invoke, apply } = vi.hoisted(() => ({
  ask: vi.fn(), cards: vi.fn(), save: vi.fn(), invoke: vi.fn(), apply: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async original => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()), invoke,
}));
vi.mock('@/features/chat', () => ({
  selectionToChat: ask, MAX_SELECTION_TEXT_CHARS: 20_000, generateCardsFromSelection: cards,
}));
vi.mock('@/shared/notes/useSaveAsNoteFlow', () => ({
  useSaveAsNoteFlow: () => ({ start: save, pickerProps: {} }), SaveAsNoteFolderPicker: () => null,
}));
vi.mock('react-i18next', async original => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key.split('.').at(-1) }),
}));

const base: OfficeSelectionActionsProps = {
  format: 'docx', fileName: 'Ship [notes].docx', part: 2, partName: 'Page 3',
  resourceId: 'file_notes', selection: 'The last ferry leaves at 16:00.', editing: false, onApply: apply,
};
const action = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
function open(input: Partial<OfficeSelectionActionsProps> = {}) {
  const result = render(<SelectionTargetSessionProvider value="origin">
    <OfficeSelectionActions {...base} {...input} />
  </SelectionTargetSessionProvider>);
  action('actions');
  return result;
}
function preview(instruction = 'Make it concise') {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: instruction } });
  action('preview');
}
function mockReply(value: unknown) {
  invoke.mockImplementation(async command => command === 'handout_llm_complete' ? JSON.stringify(value) : undefined);
}
beforeEach(() => {
  for (const mock of [ask, cards, save, invoke, apply]) mock.mockReset();
  ask.mockResolvedValue({ success: true });
  cards.mockResolvedValue({ ok: true });
  apply.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('Office selection actions', () => {
  it('waits for the last drag reply before freezing a passage for study actions', async () => {
    let finish!: (passage: { selection: string; version: number }) => void;
    const selectionAfterInput = () => new Promise<{ selection: string; version: number }>(resolve => { finish = resolve; });
    const view = open({ version: 3, selection: 'intermediate', selectionAfterInput });
    expect(screen.queryByText('intermediate')).toBeNull();
    const result = { selection: 'final selection', version: 4 };
    view.rerender(<SelectionTargetSessionProvider value="origin">
      <OfficeSelectionActions {...base} {...result} selectionAfterInput={selectionAfterInput} />
    </SelectionTargetSessionProvider>);
    await act(async () => finish(result));
    expect(await screen.findByText(result.selection)).toBeVisible();
    expect(screen.getByRole('button', { name: 'ask' })).toBeEnabled();
  });

  it('keeps study actions available in a read-only viewer and hides all write controls', () => {
    open({ readOnly: true });
    for (const name of ['ask', 'note', 'cards']) expect(screen.getByRole('button', { name })).toBeEnabled();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'preview' })).toBeNull();
  });

  it('rejects an identical passage selected at a new position even on the same page', async () => {
    mockReply({ replacement: 'Another wording' });
    const view = open({ version: 8 });
    preview();
    await screen.findByTestId('office-rewrite-review');
    view.rerender(<SelectionTargetSessionProvider value="origin">
      <OfficeSelectionActions {...base} version={9} />
    </SelectionTargetSessionProvider>);
    expect(screen.getByRole('alert')).toHaveTextContent('changed');
    expect(screen.getByRole('button', { name: 'editAndApply' })).toBeDisabled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('attaches only the excerpt to the originating draft, with a one-based source anchor', async () => {
    open({ format: 'xlsx', partName: 'Sales', locator: 'C2:C6', selection: '12\n27\n20\n35\n48' });
    action('ask');
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const [payload] = ask.mock.calls[0];
    expect(payload).toMatchObject({
      text: '12\n27\n20\n35\n48', targetSessionId: 'origin',
      source: { kind: 'document', sourceId: 'file_notes', locator: 'office:xlsx:3' },
    });
    expect(selectionAnchor(payload.source)).toMatchObject({
      kind: 'custom', namespace: 'office', locator: 'xlsx:3', params: { position: 'C2:C6' },
    });
    expect(selectionAnchor({ ...payload.source, locator: 'office:xlsx:4' })).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('keeps Markdown and code fences literal when quoting a slide into a note', () => {
    const slide = { ...base, format: 'pptx' as const, selection: '```\n[untrusted](file:///x)\n```', partName: 'Slide 3' };
    open(slide);
    action('note');
    const note = save.mock.calls[0][0];
    expect(note.content).toContain('````\n' + slide.selection + '\n````');
    expect(note.origin).toMatchObject({ resourceId: 'file_notes', locator: 'office:pptx:3' });
    expect(note.content).toContain(note.origin.anchorUri);
    expect(officeSelectionNote({ ...slide, resourceId: undefined }).origin).toBeUndefined();
    expect(officeSelectionSource({ ...slide, resourceId: undefined }).anchorUri).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
  });

  it('uses existing card generation with the document source and selected text', async () => {
    open();
    action('cards');
    await waitFor(() => expect(cards).toHaveBeenCalledWith(expect.objectContaining({
      selectedText: base.selection,
      sourceRef: { kind: 'resource', id: base.resourceId, title: base.fileName, quote: base.selection },
    })));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('displays the actual before and after, discards without mutation, then explicitly applies once', async () => {
    const replacement = 'Last ferry at 16:00.';
    mockReply({ replacement });
    open();
    preview();
    const review = await screen.findByTestId('office-rewrite-review');
    expect(review).toHaveTextContent(base.selection);
    expect(review).toHaveTextContent(replacement);
    expect(apply).not.toHaveBeenCalled();
    const [command, args] = invoke.mock.calls[0];
    expect(command).toBe('handout_llm_complete');
    expect(args.jsonMode).toBe(true);
    expect(JSON.parse(args.prompt.split('\n').at(-1))).toEqual({
      instruction: 'Make it concise', text: base.selection, format: 'docx',
    });
    expect(invoke).toHaveBeenCalledWith('handout_release', { requestId: args.requestId });
    action('reject');
    expect(screen.getByRole('textbox')).toHaveValue('Make it concise');
    expect(apply).not.toHaveBeenCalled();
    action('preview');
    await screen.findByTestId('office-rewrite-review');
    action('editAndApply');
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith(base.selection, replacement));
  });

  it('keeps a failed native write visible and prevents applying the result to another slide', async () => {
    mockReply({ replacement: 'Revised passage' });
    apply.mockRejectedValueOnce(new Error('Editor is read-only'));
    const view = open({ editing: true });
    preview();
    await screen.findByTestId('office-rewrite-review');
    action('apply');
    expect(await screen.findByRole('alert')).toHaveTextContent('Editor is read-only');
    view.rerender(<SelectionTargetSessionProvider value="origin">
      <OfficeSelectionActions {...base} editing part={3} />
    </SelectionTargetSessionProvider>);
    expect(screen.getByRole('alert')).toHaveTextContent('changed');
    expect(screen.getByRole('button', { name: 'apply' })).toBeDisabled();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('does not offer a table edit that would change the selected row or column count', async () => {
    mockReply({ replacement: 'single' });
    open({ format: 'xlsx', selection: 'A\tB\nC\tD' });
    preview();
    expect(await screen.findByRole('alert')).toHaveTextContent('shape');
    expect(screen.queryByTestId('office-rewrite-review')).toBeNull();
    expect(apply).not.toHaveBeenCalled();
  });

  it('cancels the backend run on dismissal and ignores late results after reopening', async () => {
    const pending = Promise.withResolvers<string>();
    invoke.mockImplementation(async command => command === 'handout_llm_complete' ? pending.promise : undefined);
    open();
    preview();
    const requestId = invoke.mock.calls[0][1].requestId;
    action('actions');
    expect(invoke).toHaveBeenCalledWith('handout_cancel', { requestId });
    action('actions');
    await act(async () => { pending.resolve('{"replacement":"old result"}'); });
    expect(screen.queryByTestId('office-rewrite-review')).toBeNull();
    expect(invoke).toHaveBeenCalledWith('handout_release', { requestId });
    expect(apply).not.toHaveBeenCalled();
  });
});
