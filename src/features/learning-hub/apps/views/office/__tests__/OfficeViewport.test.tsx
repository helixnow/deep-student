import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import type { OfficeClient, OfficeFrame, OfficeInfo, OfficeInput, OfficeRect, OfficeState } from '../officeClient';
import { OfficeViewport } from '../OfficeViewport';
import { officeLayout, officePages, officeRects, officeTiles, twipPoint, visibleArea } from '../officeViewportGeometry';
import { createOfficePainter } from '../officeViewportPaint';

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

function setup(initialInfo = info, editing = true) {
  const state: OfficeState = { info: initialInfo, selection: '', revision: 0, events: [] };
  const subscribers = new Set<(value: OfficeState) => void>();
  const client = {
    state,
    subscribe(listener: (value: OfficeState) => void) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    render: vi.fn(async (_rect: OfficeRect, width: number, height: number) => ({ width, height, png: 'AA==' })),
    input: vi.fn(async (_events: OfficeInput[]) => state),
    viewport: vi.fn(async () => state),
    command: vi.fn(async (_name: string) => state),
  };
  const props = {
    client: client as unknown as OfficeClient, info: initialInfo, part: 0, editing, refresh: 0, zoom: 1,
    onPartChange: vi.fn(), onError: vi.fn(), onZoomChange: vi.fn(),
  };
  const mount = render(<OfficeViewport {...props} />);
  const scroller = screen.getByRole('region');
  Object.defineProperties(scroller, { clientWidth: { value: view.width }, clientHeight: { value: view.height } });
  fireEvent.scroll(scroller);
  const publish = (events: OfficeState['events'], selection = '') => act(() => {
    for (const listener of subscribers) listener({ ...state, events, selection });
  });
  const textarea = screen.getByRole('textbox');
  const stage = mount.container.querySelector<HTMLElement>('[data-office-viewport]')!;
  return { client, props, scroller, mount, textarea, stage, publish };
}

describe('Office page geometry and rendering', () => {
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

  it('reports visible Word pages without snapping back and jumps to an explicit repeated target', async () => {
    const { props, mount, scroller } = setup();
    await waitFor(() => expect(draw).toHaveBeenCalled());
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

  it('maps double clicks and drag to native document points and overlays the returned caret and selection', () => {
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
    expect(copyTextToClipboard).toHaveBeenCalledWith('Selected');
    publish([{ type: 5, payload: 'false' }, { type: 2, payload: 'EMPTY' }]);
    expect(stage.querySelector('[data-office-caret]')).toBeNull();
    expect(stage.querySelector('[data-office-selection]')).toBeNull();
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
});
