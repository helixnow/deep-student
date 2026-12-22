import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import { registerContentDirtyChecker } from '@/shared/content';
import { NotesEditorHeader } from '@/features/notes/components/NotesEditorHeader';
import { addTypedEventListener } from '@/events';
import { toVfsError, VfsError, VfsErrorCode } from '@/shared/result';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), getContent: vi.fn(), setMetadata: vi.fn(), update: vi.fn(),
  editorProps: null as any,
  withHeader: false,
  watch: vi.fn(),
}));
vi.mock('@/dstu', () => ({
  dstu: {
    get: mocks.get, getContent: mocks.getContent, setMetadata: mocks.setMetadata, update: mocks.update,
    watch: mocks.watch,
  },
  updatedAtToVersionToken: (ms: number | null | undefined) => typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined,
}));
vi.mock('@/features/notes/markdownWindowSettings', () => ({ loadInitialLineWindowSetting: async () => 100 }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/stores/systemStatusStore', () => ({ useSystemStatusStore: Object.assign(
  (selector: (state: { maintenanceMode: boolean }) => unknown) => selector({ maintenanceMode: false }),
  { getState: () => ({ maintenanceMode: false }) },
) }));
vi.mock('@/features/workbench/apps/notes/wikilinkRenameSync', () => ({
  syncWikiLinksAfterNoteRename: vi.fn(async () => ({ scanFailed: false, updatedSources: 0, skippedDirtySources: 0, failedSources: 0, truncated: false })),
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => false }));
vi.mock('@/components/layout', () => ({ useMobileSubviewChrome: () => false }));
vi.mock('@/features/notes/NotesCrepeEditor', () => ({
  NotesCrepeEditor: (props: any) => {
    mocks.editorProps = props;
    return <div data-testid="editor">
      {mocks.withHeader && <NotesEditorHeader lastSaved={null} noteId={props.noteId}
        initialTitle={props.initialTitle} onTitleChange={props.onTitleChange} />}
    </div>;
  },
}));
vi.mock('@/features/notes/NotesContextPanel', () => ({ NotesContextPanel: () => null }));
import NoteContentView from '@/features/learning-hub/apps/views/NoteContentView';

const ok = <T,>(value: T) => ({ ok: true as const, value });
const conflict = () => ({ ok: false as const, error: new VfsError(VfsErrorCode.CONFLICT, 'stale expected_updated_at') });
const conflictMessage = new VfsError(VfsErrorCode.CONFLICT, 'stale expected_updated_at').toUserMessage();
const iso = (ms: number) => new Date(ms).toISOString();

// Backend OCC: every write must carry the current updated_at and advances it.
let disk: DstuNode;
let diskBody: string;
let clock: number;
function bump(patch: Partial<DstuNode> = {}, metadata: Record<string, unknown> = {}) {
  clock += 1000;
  disk = { ...disk, ...patch, updatedAt: clock, metadata: { ...disk.metadata, ...metadata } };
}

/** Body writes through the same OCC check as metadata writes. */
function occBodyUpdates() {
  mocks.update.mockImplementation(async (_path: string, content: string, _type: string, options?: { expectedUpdatedAtMs?: number }) => {
    if (options?.expectedUpdatedAtMs !== disk.updatedAt) return conflict();
    diskBody = content;
    bump();
    return ok({ ...disk });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.editorProps = null;
  mocks.withHeader = false;
  clock = 1000;
  disk = { id: 'note_a', path: '/note_a', type: 'note', name: '旧标题', createdAt: 1000, updatedAt: clock, metadata: { tags: ['old'] } };
  diskBody = 'body\n';
  mocks.get.mockImplementation(async () => ok(disk));
  mocks.getContent.mockImplementation(async () => ok(diskBody));
  mocks.setMetadata.mockImplementation(async (_path: string, metadata: { title?: string; tags?: string[] }, expected?: string) => {
    if (expected !== iso(disk.updatedAt)) return conflict();
    bump(metadata.title !== undefined ? { name: metadata.title } : {}, metadata.tags ? { tags: metadata.tags } : {});
    return ok(undefined);
  });
});
afterEach(() => cleanup());

async function openNote() {
  render(<NoteContentView node={disk} isActive />);
  await screen.findByTestId('editor');
  return mocks.editorProps;
}

/** The body autosave has reached the backend (updated_at advanced) but its response is still on the way. */
async function bodySaveInFlight(props: any) {
  let deliver!: () => void;
  mocks.update.mockImplementationOnce(async (_path: string, content: string) => {
    diskBody = content;
    bump();
    const savedAt = disk.updatedAt;
    await new Promise<void>((resolve) => { deliver = resolve; });
    return ok({ ...disk, updatedAt: savedAt });
  });
  let saved!: Promise<unknown>;
  act(() => { saved = props.onSave('body edited\n'); });
  await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
  return async () => { await act(async () => { deliver(); await saved; }); };
}

describe('NoteContentView metadata writes racing the body autosave', () => {
  it('uses the fresh disk title and version when opening and restoring a stale tab', async () => {
    const stale = disk;
    bump({ name: 'Restored' });
    render(<NoteContentView node={stale} displayTitle={stale.name} isActive />);
    await screen.findByTestId('editor');
    expect(mocks.editorProps.initialTitle).toBe('Restored');
    bump({ name: 'Restored again' });
    await act(async () => { mocks.watch.mock.calls.at(-1)![1]({ type: 'restored', node: disk }); });
    expect(mocks.editorProps.initialTitle).toBe('Restored again');
    await act(async () => { await mocks.editorProps.onTitleChange('Local'); });
    expect(mocks.setMetadata).toHaveBeenCalledWith('/note_a', { title: 'Local' }, iso(3000));
  });

  it.each([false, true])('rejects a blurred draft after a remote rename with a dirty body (save body first: %s)', async (saveFirst) => {
    mocks.withHeader = true;
    const original = disk;
    const panel = (displayTitle: string) => <NoteContentView node={original} displayTitle={displayTitle} isActive />;
    const { rerender } = render(panel(original.name));
    const input = await screen.findByDisplayValue(original.name);
    const release = registerContentDirtyChecker('note', original.id, () => true);
    try {
      fireEvent.change(input, { target: { value: 'Local' } });
      bump({ name: 'Remote' });
      rerender(panel(disk.name));
      act(() => { mocks.watch.mock.calls.at(-1)![1]({ type: 'updated', node: disk }); });
      expect(mocks.get).toHaveBeenCalledTimes(1);
      expect(mocks.editorProps.initialTitle).toBe('Remote');
      if (saveFirst) {
        occBodyUpdates();
        await act(async () => { await mocks.editorProps.onSave('Local body'); });
        expect(diskBody).toBe('Local body');
      }
      expect(input).toHaveValue('Local');
      fireEvent.blur(input);
      await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'));
      expect(mocks.setMetadata).toHaveBeenCalledTimes(1);
      expect(mocks.setMetadata).toHaveBeenCalledWith('/note_a', { title: 'Local' }, iso(1000));
      expect(disk.name).toBe('Remote');
    } finally {
      release();
    }
  });

  it('retries a blurred title draft if only the body version advanced', async () => {
    mocks.withHeader = true;
    const props = await openNote();
    const input = screen.getByDisplayValue(disk.name);
    fireEvent.change(input, { target: { value: 'Local' } });
    occBodyUpdates();
    await act(async () => { await props.onSave('Local body'); });
    fireEvent.blur(input);
    await waitFor(() => expect(disk.name).toBe('Local'));
    expect(mocks.setMetadata.mock.calls.map(call => call[2])).toEqual([iso(1000), iso(2000)]);
    expect(diskBody).toBe('Local body');
  });

  it('leaves the draft intact while a coordinated write holds the note and allows saving after release', async () => {
    const props = await openNote();
    occBodyUpdates();
    const lease = toVfsError('CONFLICT(notes.lease_conflict): Stored revision changed; reload before retrying');
    mocks.update.mockResolvedValueOnce({ ok: false, error: lease });
    const onRefresh = vi.fn();
    const dispose = addTypedEventListener('notes:external-updated', onRefresh);
    try {
      await expect(props.onSave('edited while busy')).rejects.toThrow(lease.toUserMessage());
      expect(mocks.update).toHaveBeenCalledTimes(1);
      expect(onRefresh).not.toHaveBeenCalled();
      expect(diskBody).toBe('body\n');
      await act(async () => { await props.onSave('edited while busy'); });
      expect(diskBody).toBe('edited while busy');
    } finally {
      dispose();
    }
  });

  it.each(['title', 'tags'])('keeps a body written by another window between a successful %s change and its readback', async (field) => {
    const props = await openNote();
    mocks.get.mockImplementationOnce(async () => {
      bump();
      diskBody = 'their later edit\n';
      return ok(disk);
    });
    await act(async () => {
      if (field === 'title') await props.onTitleChange('新标题');
      else await props.onTagsChange(['new']);
    });
    expect(mocks.setMetadata).toHaveBeenCalledTimes(1);
    expect(diskBody).toBe('their later edit\n');
    occBodyUpdates();
    await act(async () => {
      await expect(props.onSave('my draft\n')).rejects.toMatchObject({ isNoteConflict: true });
    });
    expect(diskBody).toBe('their later edit\n');
  });

  it('does not adopt a different title written during a tags readback', async () => {
    const props = await openNote();
    mocks.get.mockImplementationOnce(async () => {
      bump({ name: '外部新标题' });
      return ok(disk);
    });
    await act(async () => { await props.onTagsChange(['new']); });
    await expect(props.onTitleChange('我的标题')).rejects.toThrow(conflictMessage);
    expect(disk.name).toBe('外部新标题');
  });

  it('RF-W09-note-metadata-conflict-retry: a title saved while the body autosave is in flight is kept', async () => {
    const props = await openNote();
    const finishBody = await bodySaveInFlight(props);
    await act(async () => { await props.onTitleChange('新标题'); });
    expect(disk.name).toBe('新标题');
    expect(mocks.setMetadata).toHaveBeenCalledTimes(2);
    expect(mocks.setMetadata.mock.calls[1][2]).toBe(iso(2000));
    await finishBody();
  });

  it('RF-W09-note-metadata-conflict-retry: tags saved while the body autosave is in flight are kept', async () => {
    const props = await openNote();
    const finishBody = await bodySaveInFlight(props);
    await act(async () => { await props.onTagsChange(['old', 'new']); });
    expect(disk.metadata?.tags).toEqual(['old', 'new']);
    await finishBody();
  });

  it('a title renamed elsewhere is still a conflict: no retry, the other rename survives', async () => {
    const props = await openNote();
    bump({ name: '别处改的标题' });
    await expect(props.onTitleChange('新标题')).rejects.toThrow(conflictMessage);
    expect(mocks.setMetadata).toHaveBeenCalledTimes(1);
    expect(disk.name).toBe('别处改的标题');
  });

  it('tags changed elsewhere are still a conflict: no retry', async () => {
    const props = await openNote();
    bump({}, { tags: ['theirs'] });
    await expect(props.onTagsChange(['mine'])).rejects.toThrow(conflictMessage);
    expect(mocks.setMetadata).toHaveBeenCalledTimes(1);
    expect(disk.metadata?.tags).toEqual(['theirs']);
  });

  it('RF-W09-note-metadata-conflict-retry: after a retried tags write, the next autosave does not overwrite a body written elsewhere', async () => {
    const props = await openNote();
    // Another window wrote the body; this window is dirty, so its watch only records the newer version.
    bump();
    diskBody = 'theirs\n';
    await act(async () => { await props.onTagsChange(['old', 'new']); });
    expect(disk.metadata?.tags).toEqual(['old', 'new']);
    expect(mocks.setMetadata).toHaveBeenCalledTimes(2);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    occBodyUpdates();
    const conflicts: unknown[] = [];
    const onConflict = (event: Event) => conflicts.push((event as CustomEvent).detail);
    window.addEventListener('notes:content-conflict', onConflict);
    try {
      await act(async () => { await props.onSave('mine\n').catch(() => {}); });
    } finally {
      window.removeEventListener('notes:content-conflict', onConflict);
    }
    expect(await mocks.update.mock.results[0].value).toMatchObject({ ok: false });
    expect(conflicts).toHaveLength(1);
    expect(diskBody).toBe('theirs\n');
  });

  it('RF-W09-note-metadata-conflict-retry: after a retried title write, the next autosave does not overwrite a body written elsewhere', async () => {
    const props = await openNote();
    bump();
    diskBody = 'theirs\n';
    await act(async () => { await props.onTitleChange('新标题'); });
    expect(disk.name).toBe('新标题');
    expect(mocks.setMetadata).toHaveBeenCalledTimes(2);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    occBodyUpdates();
    const conflicts: unknown[] = [];
    const onConflict = (event: Event) => conflicts.push((event as CustomEvent).detail);
    window.addEventListener('notes:content-conflict', onConflict);
    try {
      await act(async () => { await props.onSave('mine\n').catch(() => {}); });
    } finally {
      window.removeEventListener('notes:content-conflict', onConflict);
    }
    expect(await mocks.update.mock.results[0].value).toMatchObject({ ok: false });
    expect(conflicts).toHaveLength(1);
    expect(diskBody).toBe('theirs\n');
  });

  it('RF-W09-note-metadata-conflict-retry: after a retry that raced its own body save, the next autosave still lands without a conflict', async () => {
    const props = await openNote();
    const finishBody = await bodySaveInFlight(props);
    await act(async () => { await props.onTitleChange('新标题'); });
    await finishBody();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    occBodyUpdates();
    const conflicts: unknown[] = [];
    const onConflict = (event: Event) => conflicts.push(event);
    window.addEventListener('notes:content-conflict', onConflict);
    try {
      await act(async () => { await props.onSave('body edited again\n'); });
    } finally {
      window.removeEventListener('notes:content-conflict', onConflict);
    }
    expect(conflicts).toHaveLength(0);
    expect(diskBody).toBe('body edited again\n');
    expect(disk.name).toBe('新标题');
  });

  it('RF-W09-note-metadata-conflict-retry: retries once only, even if the body keeps landing in between', async () => {
    const props = await openNote();
    mocks.setMetadata.mockImplementation(async () => { bump(); return conflict(); });
    await expect(props.onTitleChange('新标题')).rejects.toThrow(conflictMessage);
    expect(mocks.setMetadata).toHaveBeenCalledTimes(2);
    expect(disk.name).toBe('旧标题');
  });

  it('RF-W09-note-metadata-conflict-retry: a failed re-read reports the conflict without retrying', async () => {
    const props = await openNote();
    bump();
    mocks.get.mockResolvedValueOnce({ ok: false, error: new VfsError(VfsErrorCode.UNKNOWN, 'disk unavailable') });
    await expect(props.onTitleChange('新标题')).rejects.toThrow(conflictMessage);
    expect(mocks.setMetadata).toHaveBeenCalledTimes(1);
    expect(disk.name).toBe('旧标题');
  });
});
