import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { PreviewToolbarSlotProvider, usePreviewToolbarSlots } from '@/components/shared/PreviewToolbarSlotContext';
import { SelectionTargetSessionProvider } from '@/shared/selection/SelectionTargetSessionContext';
import { selectionAnchor } from '@/dstu/selectionAnchor';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { TextFilePreview } from '../TextFilePreview';
import {
  csvAddress, csvColumnName, parseCsvAddress, summarizeCsvSelection, tableReference,
} from '../TextFilePreviewSelection';

const { attach, notify, save, navigate } = vi.hoisted(() => ({
  attach: vi.fn(), notify: vi.fn(), save: vi.fn(), navigate: vi.fn(),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/features/chat', () => ({ selectionToChat: attach, MAX_SELECTION_TEXT_CHARS: 20_000 }));
vi.mock('@/shared/notes/useSaveAsNoteFlow', () => ({
  useSaveAsNoteFlow: () => ({ start: save, pickerProps: {} }),
  SaveAsNoteFolderPicker: () => null,
}));
vi.mock('@/events/app', () => ({
  APP_EVENTS: { NAVIGATE_TO_VIEW: 'NAVIGATE_TO_VIEW' },
  dispatchAppEvent: navigate,
}));
vi.mock('@/shared/workbenchHost', () => ({ isWorkbenchHostEnabled: () => false }));
vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, data?: { value?: string }) => data?.value ? key + ' ' + data.value : key,
    i18n: { language: 'en-US' },
  }),
}));

const content = 'id,time,amount\nA,08:00,12\nB,10:00,27\nC,12:00,20\nD,14:00,35\nE,16:00,48\nF,18:00,16';
const props = {
  fileName: 'data.csv', resourceId: 'file_tab', sourceRevision: 'v1', focusScopeId: 'window1', content,
};
const cell = (address: string) => screen.getByRole('cell', { name: new RegExp('^' + address + ' ') });
const command = (key: string) => screen.getByRole('button', { name: 'learningHub:filePreview.' + key });
const toolbar = () => screen.getByRole('group', { name: 'learningHub:filePreview.readerActions' });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  sessionStorage.clear();
});

describe('source-table selection', () => {
  it('keeps the only action row in the workbench host while switching files and selecting cells', () => {
    function Host({ markdown }: { markdown?: boolean }) {
      const slots = usePreviewToolbarSlots();
      return (
        <>
          <div data-testid="workbench-slot" ref={slots?.setShellTrailingHost} />
          {markdown ? <TextFilePreview fileName="memo.md" content="# Memo" /> : <TextFilePreview {...props} />}
        </>
      );
    }
    const view = render(<PreviewToolbarSlotProvider><Host /></PreviewToolbarSlotProvider>);
    const slot = screen.getByTestId('workbench-slot');
    expect(slot.contains(toolbar())).toBe(true);
    fireEvent.click(cell('C2'));
    expect(slot.contains(command('csvAsk'))).toBe(true);
    expect(slot.contains(screen.getByRole('status'))).toBe(true);
    view.rerender(<PreviewToolbarSlotProvider><Host markdown /></PreviewToolbarSlotProvider>);
    expect(slot.contains(toolbar())).toBe(true);
    expect(slot.contains(command('viewSource'))).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('reuses one fixed row for metadata, selection and clear with secondary actions in the menu', async () => {
    render(<TextFilePreview {...props} />);
    const bar = toolbar();
    expect(bar.classList.contains('h-11')).toBe(true);
    expect(bar.classList.contains('flex-nowrap')).toBe(true);
    expect(bar.classList.contains('@container/reader')).toBe(true);
    expect(bar.contains(screen.getByRole('checkbox'))).toBe(true);
    expect(screen.getByText('learningHub:filePreview.metaTable')).toBeTruthy();
    fireEvent.click(cell('C2'));
    expect(toolbar()).toBe(bar);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText('learningHub:filePreview.metaTable')).toBeNull();
    expect(bar.contains(screen.getByText('C2'))).toBe(true);
    expect(bar.contains(screen.getByRole('status'))).toBe(true);
    for (const key of ['csvAsk', 'csvNote', 'csvExtend', 'moreActions']) {
      expect(bar.contains(command(key))).toBe(true);
    }
    fireEvent.click(command('moreActions'));
    expect(await screen.findByRole('menuitem', { name: 'learningHub:filePreview.csvCopySelection' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'learningHub:filePreview.copyAll' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'learningHub:filePreview.csvClear' }));
    expect(toolbar()).toBe(bar);
    expect(bar.contains(screen.getByRole('checkbox'))).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('extends a mouse drag without publishing the whole table and clears the host when leaving the reader', () => {
    const view = render(<TextFilePreview {...props} />);
    const selection = vi.fn();
    view.container.addEventListener('file-preview-selection', event => selection((event as CustomEvent).detail));
    const pointer = (name: string, address: string, buttons: number) => {
      const event = new MouseEvent(name, { bubbles: true, button: 0, buttons });
      Object.assign(event, { pointerType: 'mouse', pointerId: 9 });
      fireEvent(cell(address), event);
    };
    pointer('pointerdown', 'C2', 1);
    pointer('pointerover', 'C6', 1);
    pointer('pointerup', 'C6', 0);
    expect(screen.getByText('C2:C6')).toBeTruthy();
    expect(selection).toHaveBeenLastCalledWith({
      selectedText: '12\n27\n20\n35\n48',
      locator: 'cells:C2:C6',
      anchorUri: tableReference('C2:C6', props.resourceId, props.sourceRevision)!.anchorUri,
    });
    view.rerender(<TextFilePreview {...props} isActive={false} />);
    expect(selection).toHaveBeenLastCalledWith({});
    view.rerender(<TextFilePreview {...props} />);
    expect(selection).toHaveBeenLastCalledWith(expect.objectContaining({ locator: 'cells:C2:C6' }));
    view.unmount();
    expect(selection).toHaveBeenLastCalledWith({});
  });

  it('quotes only the keyboard extended cells, preserves the initiating chat and uses the same exact link for the note', async () => {
    render(
      <SelectionTargetSessionProvider value="chat-a">
        <TextFilePreview {...props} />
      </SelectionTargetSessionProvider>,
    );
    fireEvent.click(cell('C6'));
    expect(screen.getByRole('status').textContent).toContain('48');
    for (const row of [6, 5, 4, 3]) {
      fireEvent.keyDown(cell('C' + row), { key: 'ArrowUp', shiftKey: true });
    }
    expect(screen.getByText('C2:C6')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('142');
    fireEvent.click(command('csvAsk'));
    await waitFor(() => expect(attach).toHaveBeenCalledOnce());
    const request = attach.mock.calls[0][0];
    expect(request).toMatchObject({
      targetSessionId: 'chat-a',
      text: '12\n27\n20\n35\n48',
      source: { kind: 'document', sourceId: props.resourceId, locator: 'cells:C2:C6' },
    });
    const source = selectionAnchor(request.source);
    expect(source).toMatchObject({
      namespace: 'table', locator: 'C2:C6', params: { revision: 'v1' },
    });
    const uri = serializeSemanticAnchor(source!);
    expect(request.source.anchorUri).toBe(uri);
    fireEvent.click(command('csvNote'));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('[' + props.fileName + ' · C2:C6](' + uri + ')'),
      origin: expect.objectContaining({ locator: 'cells:C2:C6', anchorUri: uri }),
    }));
  });

  it('keeps original row numbers for disjoint ranges after sorting and persists no cell text', () => {
    const view = render(<TextFilePreview {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /C · amount/ }));
    fireEvent.click(cell('B2'));
    fireEvent.click(command('csvExtend'));
    fireEvent.click(cell('C7'));
    expect(screen.getByText('B2:C2,B7:C7')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('28');
    expect(cell('B3').hasAttribute('data-selected')).toBe(false);
    expect(cell('C7').hasAttribute('data-selected')).toBe(true);
    expect(JSON.stringify(sessionStorage)).not.toContain('08:00');
    view.rerender(<TextFilePreview {...props} focusScopeId="other-window" />);
    expect(cell('C7').hasAttribute('data-selected')).toBe(false);
    view.rerender(<TextFilePreview {...props} />);
    expect(cell('C7').hasAttribute('data-selected')).toBe(true);
    expect(screen.getByText('B2:C2,B7:C7')).toBeTruthy();
    view.rerender(<TextFilePreview {...props} sourceRevision="v2" />);
    expect(cell('C7').hasAttribute('data-selected')).toBe(false);
  });

  it('applies a real kernel reveal when mounted, rejects a changed source and clears prior highlighting', async () => {
    render(<TextFilePreview {...props} />);
    const anchor = tableReference('C2:C7', props.resourceId, 'v1')!;
    await act(async () => {
      await getAppKernel().anchors.reveal(anchor.anchorUri, { targetScopeId: 'window1' });
    });
    expect(screen.getByRole('status').textContent).toContain('158');
    expect(cell('C2').hasAttribute('data-selected')).toBe(true);
    expect(cell('C7').hasAttribute('data-selected')).toBe(true);
    await act(async () => {
      await getAppKernel().anchors.reveal(tableReference('C4', props.resourceId, 'older')!.anchorUri);
    });
    expect(notify).toHaveBeenCalledExactlyOnceWith('warning', 'learningHub:filePreview.csvStale');
    expect(screen.queryByRole('status')).toBeNull();
    expect(cell('C4').hasAttribute('data-selected')).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('routes a closed table through the file host and selects the original cell on mount', async () => {
    const uri = tableReference('B4', props.resourceId, 'v1')!.anchorUri;
    const reveal = getAppKernel().anchors.reveal(uri);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('NAVIGATE_TO_VIEW', {
      view: 'learning-hub', openResource: '/file_tab',
    }));
    render(<TextFilePreview {...props} />);
    await act(async () => {
      expect((await reveal).outcome).toBe('opened-and-revealed');
    });
    expect(cell('B4').hasAttribute('data-selected')).toBe(true);
    expect(document.activeElement).toBe(cell('B4'));
  });

  it('uses true TSV columns and records with quoted line breaks', () => {
    render(<TextFilePreview {...props} content={'item\tvalue\n"first\nnote"\t"1,200"\nsecond\t-1.2'} fileName="table.tsv" />);
    fireEvent.click(cell('B2'));
    fireEvent.click(cell('B3'), { shiftKey: true });
    expect(screen.getByText('B2:B3')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain((1198.8).toLocaleString());
    fireEvent.keyDown(cell('B3'), { key: 'Escape' });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('does not silently include records outside the preview or interpret times as numbers', () => {
    expect(csvColumnName(26)).toBe('AA');
    const range = parseCsvAddress('AA2:AC7,AA9:AC10', 10, 29)!;
    expect(csvAddress(range)).toBe('AA2:AC7,AA9:AC10');
    for (const bad of ['AA2:AC11', 'A2:A1', 'A2:A5,A3', 'B2:B3,C4', 'A0', 'A1:ZZ1', 'A1;B2']) {
      expect(parseCsvAddress(bad, 10, 29)).toBeNull();
    }
    const values = summarizeCsvSelection([['12:00', '', '12,3', '0x12']], { lines: [1], firstCol: 0, lastCol: 3 });
    expect(values.total).toBeNull();
  });

  it('switches between Markdown source and reading view without changing the file', () => {
    render(<TextFilePreview fileName="article.md" content="# Summary" />);
    const bar = toolbar();
    expect(bar.textContent).not.toMatch(/\bmd\b|metaLines|metaChars/i);
    expect(screen.getByRole('heading', { name: 'Summary' })).toBeTruthy();
    fireEvent.click(command('viewSource'));
    expect(toolbar()).toBe(bar);
    expect(screen.getByText('# Summary').tagName).toBe('PRE');
    fireEvent.click(command('readMarkdown'));
    expect(screen.getByRole('heading', { name: 'Summary' })).toBeTruthy();
  });
});
