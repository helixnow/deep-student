import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createOfficePainter } from '../officeViewportPaint';
import { OfficeClient, type OfficeRequest, type OfficeState } from '../officeClient';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', async original => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()), invoke,
}));

let state: OfficeState;
const edit = (client: OfficeClient, text: string) => client.input([{ op: 'paste', text }]);
const operations = () => invoke.mock.calls.map(([, { request }]) => request.op);

beforeEach(() => {
  state = {
    info: { documentType: 'text', width: 600, height: 800, rectangles: '', part: 0, parts: [] },
    revision: 0, selection: 'same words', events: [],
  };
  invoke.mockReset().mockImplementation(async (command: string, { request }: { request: OfficeRequest }) => {
    expect(command).toBe('office_document');
    if (request.op === 'open') return { sessionId: 'test', ...state };
    if (!('sessionId' in request) || request.sessionId !== 'test') throw new Error('wrong owner');
    if (request.op === 'input') state = { ...state, revision: state.revision + 1 };
    if (request.op === 'snapshot') return { base64: 'file', revision: state.revision };
    return state;
  });
});

describe('OfficeClient', () => {
  it('opens a restricted document in read-only mode on the host', async () => {
    await OfficeClient.open('pptx', 'preview', true);
    expect(invoke).toHaveBeenCalledWith('office_document', {
      request: { op: 'open', format: 'pptx', base64: 'preview', readOnly: true },
    });
  });

  it('does not copy the preceding selection after a failed or abandoned input', async () => {
    const client = await OfficeClient.open('docx', 'original');
    invoke.mockRejectedValueOnce(new Error('input rejected'));
    await expect(client.command('SelectAll')).rejects.toThrow('input rejected');
    await expect(client.selectionAfterInput()).rejects.toThrow('selection unavailable');
    await client.command('SelectAll');
    expect((await client.selectionAfterInput()).selection).toBe('same words');
    await client.close();
    await expect(client.selectionAfterInput()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('exports queued input and keeps subsequent edits dirty when upload finishes', async () => {
    const client = await OfficeClient.open('docx', 'original');
    const first = edit(client, 'a');
    expect(client.dirty).toBe(true);
    const exportFile = client.snapshot();
    const second = edit(client, 'b');
    await Promise.all([first, second]);
    const snapshot = await exportFile;
    expect(snapshot.revision).toBe(1);
    client.markSaved(snapshot.revision);
    expect(client.dirty).toBe(true);
    client.markSaved((await client.snapshot()).revision);
    expect(client.dirty).toBe(false);
    expect(operations()).toEqual(['open', 'input', 'snapshot', 'input', 'snapshot']);
  });

  it('ties identical selections to the input that actually produced each reply', async () => {
    const client = await OfficeClient.open('docx', 'original');
    const versions: number[] = [];
    client.subscribe(() => versions.push(client.selectionVersion));
    const first = client.command('SelectAll');
    const second = client.command('SelectAll');
    const opening = client.selectionAfterInput();
    await Promise.all([first, second]);
    expect(await opening).toEqual({ selection: 'same words', version: 2 });
    expect(versions).toEqual([1, 2]);
    expect(await client.replaceSelection(1, 'same words', 'outdated')).toBe(false);
    expect(await client.replaceSelection(2, 'same words', 'accepted')).toBe(true);
    expect(await client.replaceSelection(2, 'same words', 'duplicate')).toBe(false);
    expect(operations()).toEqual(['open', 'command', 'command', 'state', 'input']);
  });

  it('checks native selection immediately before replacement and recovers after a failed export', async () => {
    const client = await OfficeClient.open('docx', 'original');
    state = { ...state, selection: 'different' };
    expect(await client.replaceSelection(0, 'same words', 'outdated')).toBe(false);
    expect(client.dirty).toBe(false);
    await edit(client, 'a');
    invoke.mockRejectedValueOnce(new Error('export failed'));
    await expect(client.snapshot()).rejects.toThrow('export failed');
    expect(client.dirty).toBe(true);
    expect((await client.snapshot()).revision).toBe(1);
  });

  it.each(['changed', 'rejected', 'same', 'back', 'first rejected', 'last rejected', 'disposed', 'closed'])(
    'rechecks slide paints queued behind a menu thumbnail (%s)', async outcome => {
      state.info.documentType = 'presentation';
      const client = await OfficeClient.open('pptx', 'slides');
      const rect = { x: 0, y: 0, width: 14400, height: 8100 };
      const frame = { png: 'AA==', width: 720, height: 405, part: 0 };
      let release!: () => void;
      const thumbnail = new Promise<void>(resolve => { release = resolve; });
      invoke.mockImplementation(async (_, { request }) => {
        if (request.op === 'part') {
          if (outcome === 'rejected' || (outcome === 'first rejected' && request.part === 1)
            || (outcome === 'last rejected' && request.part === 0)) throw new Error('navigation failed');
          state = { ...state, info: { ...state.info, part: request.part } };
          return state;
        }
        if (request.op === 'render') {
          if (request.rect.part === 36) await thumbnail;
          return { ...frame, part: request.rect.part };
        }
      });
      const menu = client.render({ ...rect, part: 36 }, 220, 124);
      await Promise.resolve();
      expect(operations()).toEqual(['open', 'render']);
      let mounted = true;
      const slide = { part: 0, active: () => mounted };
      const detail = client.render({ ...rect, part: 0 }, 720, 405, slide);
      const first = client.setPart(['same', 'disposed', 'closed'].includes(outcome) ? 0 : 1);
      const back = ['back', 'first rejected', 'last rejected'].includes(outcome) ? client.setPart(0) : undefined;
      if (outcome === 'disposed') mounted = false;
      const close = outcome === 'closed' ? client.close() : undefined;
      release();
      await expect(menu).resolves.toMatchObject({ part: 36 });
      if (outcome === 'rejected' || outcome === 'first rejected') await expect(first).rejects.toThrow('navigation failed');
      else await first;
      if (outcome === 'last rejected') await expect(back).rejects.toThrow('navigation failed');
      else await back;
      await close;
      const resumed = ['same', 'rejected', 'back', 'first rejected'].includes(outcome);
      expect(await detail).toEqual(resumed ? frame : null);
      expect(operations()).toEqual([
        'open', 'render', 'part', ...(back ? ['part'] : []), ...(resumed ? ['render'] : []), ...(close ? ['close'] : []),
      ]);
      if (resumed) expect(invoke.mock.calls.at(-1)?.[1].request).toEqual({
        op: 'render', sessionId: 'test', rect: { ...rect, part: 0 }, pixelWidth: 720, pixelHeight: 405,
      });
    },
  );

  it.each(['changed', 'rejected', 'same', 'current', 'disposed'])(
    'reports an in-flight paint failure only for the surviving slide (%s)', async outcome => {
      state.info.documentType = 'presentation';
      const client = await OfficeClient.open('pptx', 'slides');
      const rect = { x: 0, y: 0, width: 100, height: 100, part: 0 };
      let fail!: () => void;
      invoke.mockImplementationOnce(() => new Promise((_, reject) => {
        fail = () => reject(new Error('render failed'));
      }));
      let mounted = true;
      const paint = client.render(rect, 100, 100, { part: 0, active: () => mounted });
      await Promise.resolve();
      expect(operations()).toEqual(['open', 'render']);
      if (outcome === 'disposed') mounted = false;
      if (outcome === 'rejected') invoke.mockRejectedValueOnce(new Error('navigation failed'));
      else invoke.mockResolvedValueOnce({ ...state, info: { ...state.info, part: outcome === 'changed' ? 1 : 0 } });
      const change = outcome === 'current' || outcome === 'disposed' ? undefined : client.setPart(outcome === 'same' ? 0 : 1);
      fail();
      if (outcome === 'changed' || outcome === 'disposed') await expect(paint).resolves.toBeNull();
      else await expect(paint).rejects.toThrow('render failed');
      if (outcome === 'rejected') await expect(change).rejects.toThrow('navigation failed');
      else await change;
    },
  );

  it('keeps another document active while a slide viewport waits on its own part change', async () => {
    state.info.documentType = 'presentation';
    const first = await OfficeClient.open('pptx', 'left');
    const other = await OfficeClient.open('pptx', 'right');
    const rect = { x: 0, y: 0, width: 100, height: 100 };
    const slide = { part: 0, active: () => true };
    let release!: () => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ ...state, info: { ...state.info, part: 1 } });
    }));
    const change = first.setPart(1);
    const area = first.viewport({ ...rect, pixelSize: 100, twipSize: 100 }, slide);
    await other.render({ ...rect, part: 0 }, 100, 100, slide);
    expect(operations()).toEqual(['open', 'open', 'part', 'render']);
    release();
    await change;
    await expect(area).resolves.toBeNull();
    expect(operations()).not.toContain('viewport');
  });

  it.each(['changed', 'rejected', 'same', 'disposed'].flatMap(outcome =>
    [true, false].map(failed => ({ outcome, failed }))))(
    'only delivers a decoded image or its error to the surviving slide ($outcome, failed=$failed)', async ({ outcome, failed }) => {
      state.info.documentType = 'presentation';
      const client = await OfficeClient.open('pptx', 'slides');
      const rect = { x: 0, y: 0, width: 100, height: 100 };
      const tile = { key: 'detail', rect, pixelWidth: 100, pixelHeight: 100 };
      const errors = vi.fn();
      const painter = createOfficePainter(client, errors, undefined, 0);
      const canvas = document.createElement('canvas');
      const drawImage = vi.fn();
      const context = vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
      let deliver!: () => void;
      const decoding = new Promise<void>(resolve => {
        vi.stubGlobal('Image', class {
          onerror!: () => void;
          onload!: () => void;
          set src(_url: string) {
            deliver = () => failed ? this.onerror() : this.onload();
            resolve();
          }
        });
      });
      try {
        invoke.mockResolvedValueOnce(state).mockResolvedValueOnce({ width: 100, height: 100, part: 0, png: 'AA==' });
        painter.update({ ...rect, pixelSize: 100, twipSize: 100 }, [tile], new Map([[tile.key, canvas]]), 0);
        await decoding;
        let settle!: () => void;
        const target = outcome === 'same' || outcome === 'disposed' ? 0 : 1;
        invoke.mockImplementationOnce(() => new Promise((resolve, reject) => {
          settle = () => outcome === 'rejected' ? reject(new Error('navigation failed'))
            : resolve({ ...state, info: { ...state.info, part: target } });
        }));
        const change = client.setPart(target);
        deliver();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(errors).not.toHaveBeenCalled();
        expect(drawImage).not.toHaveBeenCalled();
        if (outcome === 'disposed') painter.dispose();
        settle();
        if (outcome === 'rejected') await expect(change).rejects.toThrow('navigation failed');
        else await change;
        await new Promise(resolve => setTimeout(resolve, 0));
        const current = outcome === 'same' || outcome === 'rejected';
        expect(drawImage).toHaveBeenCalledTimes(current && !failed ? 1 : 0);
        if (current && failed) {
          expect(errors).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Invalid Office tile image' }));
        } else expect(errors).not.toHaveBeenCalled();
      } finally {
        painter.dispose();
        context.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it('closes once after queued work, disallowing input after close', async () => {
    const client = await OfficeClient.open('docx', 'original');
    await Promise.all([edit(client, 'save me'), client.snapshot(), client.close(), client.close()]);
    await expect(edit(client, 'late')).rejects.toMatchObject({ name: 'AbortError' });
    expect(operations()).toEqual(['open', 'input', 'snapshot', 'close']);
  });
});
