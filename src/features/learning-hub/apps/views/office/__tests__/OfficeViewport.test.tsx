import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import type { OfficeClient, OfficeFrame, OfficeInfo, OfficeInput, OfficeRect, OfficeState } from '../officeClient';
import { OfficeViewport } from '../OfficeViewport';
import { officeLayout, officePages, officeRects, officeTiles, twipPoint, visibleArea } from '../officeViewportGeometry';
import { createOfficePainter } from '../officeViewportPaint';
import { officeSheetHeight } from '../officeViewportSheet';

vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: vi.fn(async () => true) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const info: OfficeInfo = {
  documentType: 'text', width: 9000, height: 27000, part: 0,
  rectangles: '0,0,9000,13500; 0,13500,9000,13500;', parts: [{ index: 0, name: '' }],
};
const view = { x: 0, y: 0, width: 632, height: 360, dpr: 2 };
const draw = vi.fn();

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('Image', class {
    onload!: () => void;
    set src(_value: string) { queueMicrotask(() => this.onload()); }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function setup(initialInfo = info, editing = true, zoom = 1, base64Content?: string) {
  const state: OfficeState = { info: initialInfo, selection: '', revision: 0, events: [] };
  const subscribers = new Set<(value: OfficeState) => void>();
  const client = {
    state,
    selectionAfterInput: vi.fn(async () => ({ selection: state.selection, version: 1 })),
    subscribe(listener: (value: OfficeState) => void) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    render: vi.fn(async (_rect: OfficeRect, width: number, height: number) => ({ width, height, png: 'AA==' })),
    input: vi.fn(async (_events: OfficeInput[]) => state),
    viewport: vi.fn(async (_area: Parameters<OfficeClient['viewport']>[0]) => state),
    command: vi.fn(async (_name: string) => state),
  };
  const props = {
    client: client as unknown as OfficeClient, info: initialInfo, part: 0, editing, refresh: 0, zoom, base64Content,
    onPartChange: vi.fn(), onError: vi.fn(), onZoomChange: vi.fn(),
  };
  const mount = render(<OfficeViewport {...props} />);
  const scroller = screen.getByRole('region');
  Object.defineProperties(scroller, { clientWidth: { value: view.width }, clientHeight: { value: view.height } });
  fireEvent.scroll(scroller);
  const publish = (events: OfficeState['events'], selection = '') => act(() => {
    state.selection = selection;
    for (const listener of subscribers) listener({ ...state, events, selection });
  });
  const textarea = screen.getByRole('textbox');
  const stage = mount.container.querySelector<HTMLElement>('[data-office-viewport]')!;
  return { client, props, scroller, mount, textarea, stage, publish };
}

async function styledWorkbook() {
  const zip = new JSZip();
  zip.file('xl/workbook.xml', '<workbook xmlns:r="urn:test"><sheets><sheet name="Styled" r:id="r2"/><sheet name="Custom" r:id="r9"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="r2" Target="/xl/worksheets/sheet3.xml"/><Relationship Id="r9" Target="worksheets/sheet5.xml"/></Relationships>');
  zip.file('xl/worksheets/sheet3.xml', '<worksheet><dimension ref="A1:C50000"/><sheetFormatPr defaultRowHeight="15"/><sheetData><row r="50000"><c r="B50000" s="3"/></row></sheetData><mergeCells><mergeCell ref="B50000:C50000"/></mergeCells></worksheet>');
  zip.file('xl/worksheets/sheet5.xml', '<worksheet><dimension ref="A1:B80"/><sheetFormatPr defaultRowHeight="15"/><sheetData><row r="1" hidden="1"/><row r="80" ht="45" customHeight="1"/></sheetData></worksheet>');
  return zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
}

describe('Office page geometry and rendering', () => {
  it('centers a Word excerpt using the native selection bounds and marks the original line', () => {
    const { mount, props, scroller, stage, publish } = setup();
    const selectionRect = { current: undefined as OfficeRect | undefined };
    mount.rerender(<OfficeViewport {...props} selectionRect={selectionRect} />);
    publish([{ type: 2, payload: '1200,9000,3000,240; 1200,9240,960,240' }], 'selected words');
    expect(selectionRect.current).toEqual({ x: 1200, y: 9000, width: 3000, height: 240 });
    const jump = { part: 0, rect: selectionRect.current };
    publish([{ type: 2, payload: '' }]);
    expect(selectionRect.current).toBeUndefined();
    mount.rerender(<OfficeViewport {...props} selectionRect={selectionRect} jump={jump} />);
    expect(scroller.scrollTop).toBeCloseTo(496);
    expect(stage.querySelector('[data-office-excerpt]')).toBeTruthy();
  });

  it('does not create a horizontal scrollbar from fractional paper width at fit zoom', () => {
    const paper = { ...info, width: 12474, height: 17406, rectangles: '284, 284, 11906, 16838' };
    expect(officeLayout(paper, 1, { ...view, width: 840 }).width).toBe(840);
    expect(officeLayout(paper, 1.5, { ...view, width: 840 }).width).toBeGreaterThan(840);
  });

  it('reaches the last merged row even if Calc only reports the first 51 blank rows', async () => {
    const sheet: OfficeInfo = { ...info, documentType: 'spreadsheet', height: 15300, width: 20107,
      parts: [{ index: 0, name: 'Styled' }], rectangles: '' };
    const { client, scroller, stage } = setup(sheet, false, 1, await styledWorkbook());
    await waitFor(() => expect(stage.style.height).toBe('1000000px'));
    scroller.scrollTop = 1_000_000 - view.height;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(client.render.mock.calls.at(-1)?.[0].y).toBeGreaterThan(14_980_000));
    expect(stage.querySelectorAll('canvas').length).toBeLessThan(20);
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -scroller.scrollTop, 1341, 1_000_000));
    fireEvent.mouseDown(stage, { clientX: 95, clientY: view.height - 10, detail: 1 });
    fireEvent.mouseUp(window, { clientX: 95, clientY: view.height - 10 });
    expect(client.input.mock.calls[0][0][0]).toMatchObject({ x: 1425, y: 14_999_850 });
  });

  it('uses the active sheet relationship, counts custom and hidden rows, and never shrinks native content', async () => {
    const book = await styledWorkbook();
    const controller = new AbortController();
    expect(await officeSheetHeight(book, 'Custom', 15300, controller.signal)).toBe(24300);
    expect(await officeSheetHeight(book, 'Custom', 30000, controller.signal)).toBe(0);
    expect(await officeSheetHeight(book, 'Missing', 15300, controller.signal)).toBe(0);
    controller.abort();
    expect(await officeSheetHeight(book, 'Styled', 15300, controller.signal)).toBe(0);
  });

  it('shows a delayed first-paint status and removes it without replacing the scroll viewport', async () => {
    const { client, scroller } = setup();
    let release!: (frame: OfficeFrame) => void;
    client.render.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    expect(await screen.findByText('officeEditor.loading')).toBeTruthy();
    release({ width: 100, height: 100, png: 'AA==' });
    await waitFor(() => expect(screen.queryByText('officeEditor.loading')).toBeNull());
    expect(scroller).toBe(screen.getByRole('region'));
    expect(scroller.getAttribute('aria-busy')).toBe('false');
  });

  it('fits Word at 100%, keeps a natural spreadsheet scale and bounds a large viewport to local tiles', () => {
    const layout = officeLayout(info, 1, view);
    expect(officePages(info)).toHaveLength(2);
    expect(twipPoint(116, 216, layout, info)).toEqual({ x: 1500, y: 3000 });
    expect(officeRects('{"rectangle":"2131, 2269, 0, 276"}')[0]).toEqual({ x: 2131, y: 2269, width: 0, height: 276 });
    expect(officeRects('1920, 1500, 959, 299, 2, 5')[0]).toEqual({ x: 1920, y: 1500, width: 959, height: 299 });
    const sheet: OfficeInfo = { ...info, documentType: 'spreadsheet', width: 20_000_000, height: 40_000_000 };
    const huge = { ...view, x: 400_000, y: 800_000 };
    const sheetLayout = officeLayout(sheet, 1, huge);
    expect(sheetLayout.scale).toBe(1 / 15);
    const area = visibleArea(sheet, sheetLayout, huge);
    const { tiles } = officeTiles(officePages(sheet), area, 0);
    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles.length).toBeLessThan(20);
    expect(tiles.every(tile => tile.pixelWidth <= 768 && tile.pixelHeight <= 768)).toBe(true);
    expect(tiles[0].rect.y).toBeGreaterThan(11_000_000);
    expect(tiles[0].rect.x).toBeGreaterThan(5_000_000);
    expect(tiles[0].pixelWidth / tiles[0].rect.width).toBeCloseTo(2 / 15);
  });

  it('skips late PNGs after scrolling, retains painted tiles on small scrolls and repaints invalidated regions', async () => {
    let finish!: (frame: OfficeFrame) => void;
    const frame = { width: 100, height: 100, png: 'AA==' };
    const renderTile = vi.fn(async (_rect: OfficeRect) => frame);
    renderTile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const client = { viewport: vi.fn(async () => undefined), render: renderTile } as unknown as OfficeClient;
    const report = vi.fn();
    const painter = createOfficePainter(client, report);
    const area = { x: 0, y: 0, width: 900, height: 900, pixelSize: 100, twipSize: 900 };
    const tile = (key: string, y: number) => ({ key, rect: { x: 0, y, width: 900, height: 900 }, pixelWidth: 100, pixelHeight: 100 });
    const canvases = new Map(['a', 'b'].map(key => [key, document.createElement('canvas')] as const));
    painter.update(area, [tile('a', 0)], canvases, 0);
    await waitFor(() => expect(renderTile).toHaveBeenCalledTimes(1));
    painter.update({ ...area, y: 900 }, [tile('b', 900)], canvases, 0);
    finish(frame);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(1));
    expect(renderTile).toHaveBeenCalledTimes(2);
    painter.update({ ...area, y: 910 }, [tile('b', 900)], canvases, 0);
    painter.invalidate({ x: 0, y: 10, width: 10, height: 10 });
    await Promise.resolve();
    expect(renderTile).toHaveBeenCalledTimes(2);
    painter.invalidate({ x: 0, y: 950, width: 10, height: 10 });
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(2));
    painter.dispose();
    expect(report).not.toHaveBeenCalled();
  });

  it('ignores a retired tile failure, updates only the edited tile and reports a current paint failure', async () => {
    let fail!: (error: unknown) => void;
    const renderTile = vi.fn(async (_rect: OfficeRect) => ({ width: 100, height: 100, png: 'AA==' }));
    renderTile.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const client = { viewport: vi.fn(async () => undefined), render: renderTile } as unknown as OfficeClient;
    const report = vi.fn();
    const painter = createOfficePainter(client, report);
    const area = { x: 0, y: 0, width: 900, height: 1800, pixelSize: 100, twipSize: 900 };
    const tile = (key: string, y: number) => ({ key, rect: { x: 0, y, width: 900, height: 900 }, pixelWidth: 100, pixelHeight: 100 });
    const canvases = new Map(['a', 'b', 'c'].map(key => [key, document.createElement('canvas')] as const));
    painter.update(area, [tile('a', 0)], canvases, 0);
    await waitFor(() => expect(renderTile).toHaveBeenCalledTimes(1));
    const visible = [tile('b', 900), tile('c', 1800)];
    painter.update({ ...area, y: 900 }, visible, canvases, 0);
    fail(new Error('gone'));
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(2));
    expect(report).not.toHaveBeenCalled();
    painter.invalidate({ x: 0, y: 950, width: 10, height: 10 }, 1);
    painter.update({ ...area, y: 900 }, visible, canvases, 1);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(3));
    expect(renderTile.mock.calls.map(([rect]) => rect.y)).toEqual([0, 900, 1800, 900]);
    const failure = new Error('current tile');
    renderTile.mockRejectedValueOnce(failure);
    painter.invalidate();
    await waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(failure));
    painter.dispose();
  });

  it('reports visible Word pages without snapping back and jumps to an explicit repeated target', async () => {
    const { props, mount, scroller } = setup();
    await waitFor(() => expect(draw).toHaveBeenCalled());
    expect(scroller.getAttribute('aria-busy')).toBe('false');
    scroller.scrollTop = 985;
    fireEvent.scroll(scroller);
    expect(props.onPartChange).toHaveBeenLastCalledWith(1);
    mount.rerender(<OfficeViewport {...props} part={1} />);
    expect(scroller.scrollTop).toBe(985);
    mount.rerender(<OfficeViewport {...props} part={1} jump={{ part: 1 }} />);
    expect(scroller.scrollTop).toBe(900);
    mount.rerender(<OfficeViewport {...props} part={0} jump={{ part: 0 }} />);
    expect(scroller.scrollTop).toBe(0);
    expect(props.onError).not.toHaveBeenCalled();
  });
});

describe('Office viewport input', () => {
  it('keeps the leftmost visible column in view when zooming a sheet from the toolbar', () => {
    const { mount, props, scroller } = setup({ ...info, documentType: 'spreadsheet', rectangles: '' }, false);
    mount.rerender(<OfficeViewport {...props} zoom={2} />);
    expect(scroller.scrollLeft).toBe(0);
    scroller.scrollLeft = 256;
    fireEvent.scroll(scroller);
    mount.rerender(<OfficeViewport {...props} zoom={1} />);
    expect(scroller.scrollLeft).toBe(128);
  });

  it.each([[1, 2], [2, 1], [2, 2]])(
    'keeps the Calc selection handle away from the A1 click at zoom %d and DPR %d',
    async (zoom, dpr) => {
      vi.stubGlobal('devicePixelRatio', dpr);
      const workbook = { ...info, documentType: 'spreadsheet' as const, width: 20107, height: 15300, rectangles: '' };
      const { client, stage } = setup(workbook, false, zoom);
      await waitFor(() => expect(stage.querySelector('[data-office-painted]')).toBeTruthy());
      const viewport = client.viewport.mock.calls[0][0];
      expect(viewport.twipSize / viewport.pixelSize).toBe(15);
      const [paint, pixels] = client.render.mock.calls[0];
      expect(paint.width / pixels).toBe(15 / (zoom * dpr));
      fireEvent.mouseDown(stage, { clientX: 27 * zoom, clientY: 8 * zoom, detail: 1 });
      fireEvent.mouseMove(window, { clientX: 155 * zoom, clientY: 52 * zoom, buttons: 1 });
      fireEvent.mouseUp(window, { clientX: 155 * zoom, clientY: 52 * zoom });
      expect(client.input.mock.calls[0][0][0]).toMatchObject({ x: 405, y: 120, modifiers: 0 });
      expect(client.input.mock.calls[1][0][0]).toMatchObject({ x: 2325, y: 780, modifiers: 4096 });
    },
  );

  it.each(['text', 'spreadsheet', 'presentation'] as const)(
    'extends a %s selection in read mode without native dragging or double-clicking',
    documentType => {
      const { client, stage } = setup({ ...info, documentType }, false);
      fireEvent.mouseDown(stage, { clientX: 116, clientY: 216, detail: 1 });
      fireEvent.mouseMove(window, { clientX: 216, clientY: 216, buttons: 1 });
      fireEvent.mouseUp(window, { clientX: 216, clientY: 216 });
      fireEvent.mouseDown(stage, { clientX: 216, clientY: 216, detail: 2 });
      fireEvent.mouseUp(window, { clientX: 216, clientY: 216, detail: 2 });
      expect(client.input.mock.calls.map(([batch]) => batch)).toEqual([
        [
          expect.objectContaining({ op: 'mouse', type: 0, count: 1, modifiers: 0 }),
          expect.objectContaining({ op: 'mouse', type: 1, count: 1, modifiers: 0 }),
        ],
        [
          expect.objectContaining({ op: 'mouse', type: 0, count: 1, modifiers: 4096 }),
          expect.objectContaining({ op: 'mouse', type: 1, count: 1, modifiers: 4096 }),
        ],
      ]);
    },
  );

  it('maps double clicks and drag to native document points and overlays the returned caret and selection', async () => {
    const { client, publish, stage, textarea } = setup();
    fireEvent.mouseDown(stage, { clientX: 116, clientY: 216, detail: 2 });
    fireEvent.mouseMove(window, { clientX: 216, clientY: 216, buttons: 1 });
    fireEvent.mouseUp(window, { clientX: 216, clientY: 216 });
    expect(document.activeElement).toBe(textarea);
    expect(client.input.mock.calls.flatMap(([batch]) => batch)).toEqual([
      { op: 'mouse', type: 0, x: 1500, y: 3000, count: 2, buttons: 1, modifiers: 0 },
      { op: 'mouse', type: 2, x: 3000, y: 3000, count: 2, buttons: 1, modifiers: 0 },
      { op: 'mouse', type: 1, x: 3000, y: 3000, count: 2, buttons: 1, modifiers: 0 },
    ]);
    publish([{ type: 1, payload: '2131, 2269, 0, 276' }, { type: 2, payload: '1500,3000,1500,200' }], 'Selected');
    expect(stage.querySelector('[data-office-caret]')).toBeTruthy();
    expect(stage.querySelector<HTMLElement>('[data-office-selection]')?.style.left).toBe('116px');
    fireEvent.keyDown(textarea, { key: 'c', metaKey: true });
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith('Selected'));
    publish([{ type: 5, payload: 'false' }, { type: 2, payload: 'EMPTY' }]);
    expect(stage.querySelector('[data-office-caret]')).toBeNull();
    expect(stage.querySelector('[data-office-selection]')).toBeNull();
  });

  it('extends a read-mode range beyond the window edge and stops scrolling on mouse-up', async () => {
    const { client, stage, scroller } = setup(info, false);
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 632, 360));
    vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -scroller.scrollTop, 632, 1800));
    fireEvent.mouseDown(stage, { clientX: 116, clientY: 216, detail: 1 });
    fireEvent.mouseMove(window, { clientX: 216, clientY: 460, buttons: 1 });
    await waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
    fireEvent.mouseUp(window, { clientX: 216, clientY: 460 });
    const y = scroller.scrollTop;
    await new Promise(requestAnimationFrame);
    expect(scroller.scrollTop).toBe(y);
    expect(client.input.mock.calls.at(-1)?.[0][0]).toMatchObject({
      op: 'mouse', type: 0, modifiers: 4096, y: (360 + y - 16) * 15,
    });
  });

  it('copies only the acknowledged range and aborts cut when selection changes, even for identical text', async () => {
    const { client, textarea, publish } = setup();
    publish([{ type: 2, payload: '1500,3000,1500,200' }], 'stale');
    client.selectionAfterInput.mockResolvedValueOnce({ selection: 'current', version: 2 });
    fireEvent.keyDown(textarea, { key: 'c', ctrlKey: true });
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledExactlyOnceWith('current'));
    act(() => textarea.focus());
    client.selectionAfterInput.mockResolvedValueOnce({ selection: 'same', version: 2 });
    client.selectionAfterInput.mockResolvedValueOnce({ selection: 'same', version: 3 });
    fireEvent.keyDown(textarea, { key: 'x', ctrlKey: true });
    await waitFor(() => expect(client.selectionAfterInput).toHaveBeenCalledTimes(3));
    expect(client.input).not.toHaveBeenCalled();
  });

  it('commits IME only once, forwards text and paste, and routes undo without stealing save', () => {
    const { client, textarea } = setup();
    fireEvent.compositionStart(textarea);
    fireEvent.compositionUpdate(textarea, { data: '中' });
    fireEvent.input(textarea, { target: { value: '中' }, isComposing: true });
    fireEvent.compositionEnd(textarea, { data: '中文' });
    fireEvent.input(textarea, { target: { value: '中文' } });
    fireEvent.input(textarea, { target: { value: 'a' } });
    fireEvent.keyDown(textarea, { key: 'ArrowLeft', shiftKey: true });
    fireEvent.paste(textarea, { clipboardData: { getData: () => '粘贴\n内容' } });
    expect(client.input.mock.calls.flatMap(([batch]) => batch)).toEqual([
      { op: 'composition', type: 0, text: '中' },
      { op: 'composition', type: 0, text: '中文' },
      { op: 'composition', type: 2, text: '' },
      { op: 'key', type: 0, character: 97, key: 0 },
      { op: 'key', type: 1, character: 97, key: 0 },
      { op: 'key', type: 0, character: 0, key: 4096 + 1026 },
      { op: 'key', type: 1, character: 0, key: 4096 + 1026 },
      { op: 'paste', text: '粘贴\n内容' },
    ]);
    fireEvent.keyDown(textarea, { key: 'z', ctrlKey: true });
    expect(client.command).toHaveBeenCalledExactlyOnceWith('Undo');
    expect(fireEvent.keyDown(textarea, { key: 's', ctrlKey: true })).toBe(true);
  });

  it('supports keyboard sheet changes and zoom while refusing document changes in reading mode', () => {
    const workbook: OfficeInfo = {
      ...info, documentType: 'spreadsheet', parts: [{ index: 0, name: 'First' }, { index: 1, name: 'Second' }],
    };
    const { client, props, textarea, stage, publish } = setup(workbook, false);
    fireEvent.keyDown(textarea, { key: 'PageDown', ctrlKey: true });
    expect(props.onPartChange).toHaveBeenCalledWith(1);
    fireEvent.keyDown(textarea, { key: '+', ctrlKey: true });
    expect(props.onZoomChange).toHaveBeenCalledWith(expect.any(Number));
    fireEvent.keyDown(textarea, { key: 'Delete' });
    fireEvent.paste(textarea, { clipboardData: { getData: () => 'do not write' } });
    fireEvent.keyDown(textarea, { key: 'b', ctrlKey: true });
    expect(client.input).not.toHaveBeenCalled();
    expect(client.command).not.toHaveBeenCalled();
    publish([{ type: 17, payload: '1920, 1500, 959, 299, 2, 5' }]);
    expect(stage.querySelector<HTMLElement>('[data-office-cell]')?.style.left).toBe('128px');
  });

  it('distinguishes clearing a selected cell from erasing text and ignores destructive modified keys', () => {
    const { client, textarea, publish } = setup({ ...info, documentType: 'spreadsheet' });
    publish([{ type: 17, payload: '0, 300, 959, 299, 0, 1' }], 'Apple');
    fireEvent.keyDown(textarea, { key: 'Backspace' });
    fireEvent.input(textarea, { target: { value: 'b' } });
    fireEvent.keyDown(textarea, { key: 'Backspace' });
    fireEvent.keyDown(textarea, { key: 'Delete', shiftKey: true });
    fireEvent.keyDown(textarea, { key: 'Backspace', altKey: true });
    fireEvent.keyDown(textarea, { key: 'Delete', metaKey: true });
    fireEvent(textarea, new InputEvent('beforeinput', { inputType: 'deleteContentBackward', cancelable: true }));
    expect(client.input.mock.calls.map(([batch]) => batch[0])).toEqual([
      { op: 'key', type: 0, character: 0, key: 1286 },
      { op: 'key', type: 0, character: 98, key: 0 },
      { op: 'key', type: 0, character: 0, key: 1283 },
      { op: 'key', type: 0, character: 0, key: 1283 },
    ]);
  });

  it('cancels interrupted IME pre-edit on blur without duplicating a late commit or swallowing the next key', () => {
    const { client, textarea } = setup();
    fireEvent.compositionStart(textarea);
    fireEvent.compositionUpdate(textarea, { data: '拼' });
    fireEvent.keyDown(textarea, { key: 'z', ctrlKey: true });
    fireEvent.blur(textarea);
    fireEvent.compositionEnd(textarea, { data: '拼' });
    fireEvent.keyDown(textarea, { key: 'ArrowRight' });
    expect(client.command).not.toHaveBeenCalled();
    expect(client.input.mock.calls.flatMap(([batch]) => batch)).toEqual([
      { op: 'composition', type: 0, text: '拼' },
      { op: 'composition', type: 0, text: '' },
      { op: 'composition', type: 2, text: '' },
      { op: 'key', type: 0, character: 0, key: 1027 },
      { op: 'key', type: 1, character: 0, key: 1027 },
    ]);
  });
});
