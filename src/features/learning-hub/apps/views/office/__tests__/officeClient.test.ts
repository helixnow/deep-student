import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('closes once after queued work, disallowing input after close', async () => {
    const client = await OfficeClient.open('docx', 'original');
    await Promise.all([edit(client, 'save me'), client.snapshot(), client.close(), client.close()]);
    await expect(edit(client, 'late')).rejects.toMatchObject({ name: 'AbortError' });
    expect(operations()).toEqual(['open', 'input', 'snapshot', 'close']);
  });
});
