import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import type { OfficeClient, OfficeFrame, OfficeInfo, OfficeInput, OfficeRect, OfficeState } from '../officeClient';
import { OfficeViewport } from '../OfficeViewport';
import { intersects, officeLayout, officePages, officeRects, officeTiles, twipPoint, visibleArea } from '../officeViewportGeometry';
import { boundedWindow, reuseWindow, useOfficeWindow } from '../officeViewportWindow';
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
    isSlideCurrent: async ({ part }: { part: number }) => state.info.part === part,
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

describe('Office reading window', () => {
  const page = { x: 0, y: 0, width: 12_000, height: 18_000 };
  const area = { x: 4200, y: 4200, width: 1600, height: 1600, pixelSize: 100, twipSize: 1000 };

  it('keeps full detail at an exact budget, then trims overscan before lowering density', () => {
    const full = boundedWindow([page], area, 0, 160_000);
    expect(full.pixels).toBe(160_000);
    expect(full.overscan).toBe(0.5);
    expect(reuseWindow(full, { ...area, x: area.x + 399 })).toBe(true);
    expect(reuseWindow(full, { ...area, x: area.x + 400 })).toBe(false);
    expect(reuseWindow(full, { ...area, twipSize: 800 })).toBe(false);

    const tight = boundedWindow([page], area, 0, 40_000);
    expect(tight.twipSize).toBe(area.twipSize);
    expect(tight.overscan).toBe(0.125);
    expect(tight.pixels).toBe(40_000);
    expect(reuseWindow(tight, { ...area, y: area.y + 201 })).toBe(false);

    const limited = boundedWindow([page], area, 0, 39_999);
    expect(limited.overscan).toBe(0);
    expect(limited.twipSize).toBeGreaterThan(area.twipSize);
    expect(limited.pixels).toBeLessThanOrEqual(39_999);
    const covered = limited.tiles.reduce((sum, { rect }) => sum +
      Math.max(0, Math.min(rect.x + rect.width, 5800) - Math.max(rect.x, 4200)) *
      Math.max(0, Math.min(rect.y + rect.height, 5800) - Math.max(rect.y, 4200)), 0);
    expect(covered).toBe(area.width * area.height);
  });

  const slidePage = { x: 0, y: 0, width: 19201, height: 10801 };
  const slideArea = { x: 3276, y: 740, width: 11297, height: 8787, pixelSize: 768, twipSize: 6426 };

  it('shifts a zoomed slide only after settling and retains the alignment while panning', async () => {
    const pages = [slidePage];
    const initial = { ...slideArea, x: 0, y: 0, width: 19201, height: 10801, twipSize: 11326 };
    const { result, rerender } = renderHook(
      ({ area, zoom, part }) => useOfficeWindow(pages, area, part, zoom, 900, true, true),
      { initialProps: { area: initial, zoom: 1, part: 0 } },
    );
    const detail = () => result.current.tiles.filter(tile => !tile.preview);
    const initialKeys = detail().map(tile => tile.key);
    vi.useFakeTimers();
    try {
      rerender({ area: slideArea, zoom: 1.76, part: 0 });
      await act(() => vi.advanceTimersByTimeAsync(119));
      expect(detail().map(tile => tile.key)).toEqual(initialKeys);
      await act(() => vi.advanceTimersByTimeAsync(1));
      const shifted = detail();
      expect(shifted.filter(tile => intersects(tile.rect, slideArea))).toHaveLength(4);
      expect(shifted[0].rect.x).toBe(3213);
      expect(shifted.reduce((n, { rect }) => n + rect.width * rect.height, 0)).toBe(slidePage.width * slidePage.height);
      const left = { ...slideArea, x: 0 };
      rerender({ area: left, zoom: 1.76, part: 0 });
      expect(detail().map(tile => tile.key).sort()).toEqual(shifted.map(tile => tile.key).sort());
      rerender({ area: left, zoom: 1.76, part: 1 });
      expect(detail()[0].rect).toMatchObject({ x: 0, width: slideArea.twipSize });
    } finally {
      vi.useRealTimers();
    }
  });

  it('paints the visible slide in one frame before the side columns and crops a short last row', async () => {
    const grid = boundedWindow([slidePage], slideArea, 0, 5 * 1024 ** 2, true);
    const preview = { key: 'preview', rect: slidePage, pixelWidth: 220, pixelHeight: 124, preview: true };
    const tiles = [preview, ...grid.tiles];
    const canvases = new Map(tiles.map(tile => {
      const canvas = document.createElement('canvas');
      canvas.height = tile.pixelHeight;
      return [tile.key, canvas];
    }));
    const render = vi.fn(async (_rect: OfficeRect, width: number, height: number) => ({ width, height, png: 'AA==' }));
    const viewport = vi.fn(async (..._args: Parameters<OfficeClient['viewport']>) => undefined);
    const client = { viewport, render, isSlideCurrent: async () => true } as unknown as OfficeClient;
    const onError = vi.fn();
    const painter = createOfficePainter(client, onError, undefined, 0);
    painter.update(slideArea, tiles, canvases, 0);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(tiles.length));
    const scope = viewport.mock.calls[0][1]!;
    expect(scope.part).toBe(0);
    expect(scope.active()).toBe(true);
    expect(render.mock.calls[1]).toEqual([{ x: 3213, y: 0, width: 12852, height: 10801, part: 0 }, 1536, 1291, scope]);
    expect(draw.mock.calls.slice(1, 5).map(call => call.slice(1))).toEqual([
      [0, 0, 768, 768, 0, 0, 768, 768], [768, 0, 768, 768, 0, 0, 768, 768],
      [0, 768, 768, 523, 0, 0, 768, 523], [768, 768, 768, 523, 0, 0, 768, 523],
    ]);
    expect(render.mock.calls.slice(2).every(([rect]) => !intersects(rect, slideArea))).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    painter.dispose();
    expect(scope.active()).toBe(false);
  });

  function adjacentTiles() {
    const preview = { key: 'page', rect: page, pixelWidth: 147, pixelHeight: 220, preview: true };
    const tiles = [preview, ...[0, 1, 2, 3, 4].map(i => ({
      key: String(i),
      rect: { x: 4000 + (i % 2) * 1000, y: 4000 + Math.floor(i / 2) * 1000, width: 1000, height: 1000 },
      pixelWidth: 100, pixelHeight: 100,
    }))];
    const canvases = new Map(tiles.map(tile => {
      const canvas = document.createElement('canvas');
      canvas.height = tile.pixelHeight;
      return [tile.key, canvas];
    }));
    const render = vi.fn(async (_rect: OfficeRect, width: number, height: number) => ({ width, height, png: 'AA==' }));
    const client = { viewport: vi.fn(async () => undefined), render } as unknown as OfficeClient;
    const onError = vi.fn();
    const painter = createOfficePainter(client, onError);
    return { tiles, canvases, render, onError, painter };
  }

  it('batches only visible equal-size detail behind a painted page and crops each canvas separately', async () => {
    const { painter, tiles, canvases, render, onError } = adjacentTiles();
    painter.update(area, tiles, canvases, 0);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(6));
    expect(render.mock.calls).toEqual([
      [page, 147, 220],
      [{ x: 4000, y: 4000, width: 2000, height: 2000 }, 200, 200],
      [tiles[5].rect, 100, 100],
    ]);
    expect(draw.mock.calls.slice(1, 5).map(call => call.slice(1))).toEqual(
      [[0, 0], [100, 0], [0, 100], [100, 100]].map(([x, y]) => [x, y, 100, 100, 0, 0, 100, 100]),
    );
    expect(canvases.get('page')!.style.clipPath.match(/M /g)).toHaveLength(6);
    expect(onError).not.toHaveBeenCalled();
    painter.dispose();
  });

  it.each(['rejection', 'wrong dimensions'])('retries a failed batch individually after %s', async reason => {
    const { painter, tiles, canvases, render, onError } = adjacentTiles();
    render.mockImplementation(async (_rect, width, height) => {
      if (width === 200) {
        if (reason === 'rejection') throw new Error('batch unavailable');
        return { width: 100, height: 100, png: 'AA==' };
      }
      return { width, height, png: 'AA==' };
    });
    painter.update(area, tiles, canvases, 0);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(6));
    expect(render.mock.calls.map(([, width]) => width)).toEqual([147, 200, 100, 100, 100, 100, 100]);
    expect(onError).not.toHaveBeenCalled();
    painter.dispose();
  });

  it('discards retired members of a pending batch without dropping its remaining tiles', async () => {
    const { painter, tiles, canvases, render, onError } = adjacentTiles();
    let finish!: (frame: OfficeFrame) => void;
    render.mockResolvedValueOnce({ width: 147, height: 220, png: 'AA==' })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    painter.update(area, tiles, canvases, 0);
    await waitFor(() => expect(render).toHaveBeenCalledTimes(2));
    painter.update(area, [tiles[0], tiles[2], tiles[4]], canvases, 0);
    finish({ width: 200, height: 200, png: 'AA==' });
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(3));
    expect(render).toHaveBeenCalledTimes(2);
    expect(canvases.get('0')!.width).toBe(0);
    expect(canvases.get('1')!.dataset.officePainted).toBe('true');
    expect(canvases.get('3')!.dataset.officePainted).toBe('true');
    expect(onError).not.toHaveBeenCalled();
    painter.dispose();
  });

  it.each(['render', 'decode'] as const)('defers a failed %s prefetch until its tile is visible', async failure => {
    const paper = { ...info, width: 12474, height: 1643996, rectangles: '284,284,11906,16838;284,17406,11906,16838' };
    const viewport = { x: 0, y: 205, width: 900, height: 700, dpr: 1.5 };
    const layout = officeLayout(paper, 1, viewport);
    const at = (y: number) => visibleArea(paper, layout, { ...viewport, y });
    const initial = at(205);
    expect(initial.y + initial.height).toBe(12776);
    const { tiles } = boundedWindow(officePages(paper), initial, 0, 32 * 1024 ** 2);
    const target = tiles.find(tile => tile.rect.y === 17406 && tile.rect.x === 284)!;
    const canvases = new Map(tiles.map(tile => [tile.key, document.createElement('canvas')]));
    const onError = vi.fn();
    const onPainted = vi.fn();
    vi.stubGlobal('Image', class {
      onload!: () => void;
      onerror!: () => void;
      set src(value: string) { queueMicrotask(() => value.endsWith('bad') ? this.onerror() : this.onload()); }
    });
    let attempts = 0;
    const client = {
      viewport: vi.fn(async () => undefined),
      render: vi.fn(async (rect: OfficeRect) => {
        if (rect === target.rect && ++attempts === 1) {
          if (failure === 'render') throw new Error('prefetch failed');
          return { png: 'bad' };
        }
        return { png: 'AA==' };
      }),
    } as unknown as OfficeClient;
    const painter = createOfficePainter(client, onError, onPainted);
    painter.update(initial, tiles, canvases, 0);
    await waitFor(() => expect(attempts).toBe(1));
    expect(onPainted).toHaveBeenCalledExactlyOnceWith(true);
    expect(onError).not.toHaveBeenCalled();
    expect(draw).toHaveBeenCalledTimes(tiles.length - 1);
    const canvas = canvases.get(target.key)!;
    expect(canvas.dataset.officePainted).toBeUndefined();
    painter.update(at(230), tiles, canvases, 0);
    await Promise.resolve();
    expect(attempts).toBe(1);
    painter.update(at(655), tiles, canvases, 0);
    await waitFor(() => expect(canvas.dataset.officePainted).toBe('true'));
    expect(attempts).toBe(2);
    expect(onError).not.toHaveBeenCalled();
    painter.dispose();
  });

  it('retries an in-flight prefetch once after scrolling into view, then reports a visible failure', async () => {
    let reject!: (error: Error) => void;
    const failure = new Error('visible tile failed');
    const render = vi.fn().mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
      .mockRejectedValueOnce(failure);
    const client = { viewport: vi.fn(async () => undefined), render } as unknown as OfficeClient;
    const onError = vi.fn();
    const painter = createOfficePainter(client, onError);
    const tiles = [{ key: 'next', rect: { ...page, y: 9000 }, pixelWidth: 100, pixelHeight: 100 }];
    const canvases = new Map([['next', document.createElement('canvas')]]);
    painter.update(area, tiles, canvases, 0);
    await waitFor(() => expect(render).toHaveBeenCalledOnce());
    painter.update({ ...area, y: 9000 }, tiles, canvases, 0);
    reject(new Error('prefetch failed'));
    await waitFor(() => expect(onError).toHaveBeenCalledExactlyOnceWith(failure));
    expect(render).toHaveBeenCalledTimes(2);
    painter.dispose();
  });

  it('keeps the previous grid through a zoom burst, then reveals only decoded detail over the preview', async () => {
    const { client, props, mount, stage } = setup(info, false);
    const detail = () => stage.querySelector<HTMLCanvasElement>('canvas:not([data-office-preview])')!;
    const preview = stage.querySelector<HTMLCanvasElement>('[data-office-preview]')!;
    await waitFor(() => expect(detail().dataset.officePainted).toBe('true'));
    expect(preview.getAttribute('aria-hidden')).toBe('true');
    expect(preview.style.clipPath.match(/M /g)?.length).toBeGreaterThan(1);
    const old = detail();
    const before = old.style.width;
    let finish!: (frame: OfficeFrame) => void;
    client.render.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    vi.useFakeTimers();
    try {
      mount.rerender(<OfficeViewport {...props} zoom={1.25} />);
      expect(old.style.width).not.toBe(before);
      await act(() => vi.advanceTimersByTimeAsync(80));
      mount.rerender(<OfficeViewport {...props} zoom={1.5} />);
      await act(() => vi.advanceTimersByTimeAsync(119));
      expect(detail()).toBe(old);
      expect(client.viewport.mock.calls.at(-1)?.[0].twipSize).toBe(7680);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(detail()).not.toBe(old);
      expect(old.width).toBe(0);
      expect(preview.dataset.officePainted).toBe('true');
      expect(preview.style.clipPath.match(/M /g)).toHaveLength(1);
      await act(async () => { finish({ width: 100, height: 100, png: 'AA==' }); });
      expect(detail().dataset.officePainted).toBe('true');
      expect(preview.style.clipPath.match(/M /g)?.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards a delayed slide preview after switching parts and releases every retired canvas', async () => {
    const slide = { ...info, documentType: 'presentation' as const, rectangles: '',
      parts: [{ index: 0, name: 'A' }, { index: 1, name: 'B' }] };
    const { client, props, mount, stage } = setup(slide, false);
    let finish!: (frame: OfficeFrame) => void;
    client.render.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await waitFor(() => expect(client.render).toHaveBeenCalledOnce());
    const retired = Array.from(stage.querySelectorAll('canvas'));
    const next = { ...slide, part: 1 };
    client.state.info = next;
    mount.rerender(<OfficeViewport {...props} info={next} part={1} />);
    await waitFor(() => expect(stage.querySelectorAll('canvas:not([data-office-painted])')).toHaveLength(0));
    const current = Array.from(stage.querySelectorAll('canvas'));
    expect(current.length).toBeGreaterThan(1);
    expect(client.render.mock.calls[0][0]).toMatchObject({ part: 0 });
    for (const [rect] of client.render.mock.calls.slice(1)) expect(rect).toMatchObject({ part: 1 });
    expect(retired.every(canvas => !canvas.isConnected && canvas.width === 0)).toBe(true);
    draw.mockClear();
    await act(async () => finish({ width: 220, height: 140, png: 'AA==', part: 0 }));
    expect(draw).not.toHaveBeenCalled();
    expect(props.onError).not.toHaveBeenCalled();
    mount.unmount();
    expect(current.every(canvas => canvas.width === 0)).toBe(true);
  });

  it('continues with visible detail after an optional preview fails and drops invalidated previews', async () => {
    const { client, stage, props, publish } = setup(info, false);
    client.render.mockRejectedValueOnce(new Error('preview unavailable'));
    await waitFor(() => expect(stage.querySelector('canvas:not([data-office-preview])[data-office-painted]')).toBeTruthy());
    const preview = stage.querySelector<HTMLElement>('[data-office-preview]')!;
    expect(preview.dataset.officePainted).toBeUndefined();
    expect(props.onError).not.toHaveBeenCalled();
    publish([{ type: 0, payload: '100,100,100,100' }]);
    await waitFor(() => expect(preview.dataset.officePainted).toBe('true'));
    publish([{ type: 0, payload: '100,100,100,100' }]);
    expect(preview.dataset.officePainted).toBeUndefined();
  });

  it('clears reused canvases between documents with identical geometry, including a pending decode', async () => {
    const { client, props, mount, stage, scroller } = setup(info, false);
    const preview = stage.querySelector<HTMLCanvasElement>('[data-office-preview]')!;
    await waitFor(() => expect(preview.dataset.officePainted).toBe('true'));
    const images: Array<{ onload: () => void }> = [];
    vi.stubGlobal('Image', class {
      onload!: () => void;
      set src(_value: string) { images.push(this); }
    });
    mount.rerender(<OfficeViewport {...props} refresh={1} />);
    await waitFor(() => expect(images).toHaveLength(1));
    const replacement = { ...client, render: vi.fn(client.render.getMockImplementation()!) };
    mount.rerender(<OfficeViewport {...props} client={replacement as unknown as OfficeClient} />);
    await waitFor(() => expect(images).toHaveLength(2));
    expect(stage.querySelector('[data-office-painted]')).toBeNull();
    expect(scroller.getAttribute('aria-busy')).toBe('true');
    draw.mockClear();
    await act(async () => images[0].onload());
    expect(draw).not.toHaveBeenCalled();
    await act(async () => images[1].onload());
    expect(preview.dataset.officePainted).toBe('true');
    expect(preview.width).toBeGreaterThan(0);
    expect(scroller.getAttribute('aria-busy')).toBe('false');
    mount.unmount();
    await act(async () => images[2].onload());
    expect(draw).toHaveBeenCalledOnce();
  });

  it('does not start queued detail or publish a late error after unmount', async () => {
    const { client, props, mount } = setup(info, false);
    let reject!: (error: Error) => void;
    client.render.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    await waitFor(() => expect(client.render).toHaveBeenCalledOnce());
    mount.unmount();
    await act(async () => reject(new Error('closed')));
    expect(client.render).toHaveBeenCalledOnce();
    expect(draw).not.toHaveBeenCalled();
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
