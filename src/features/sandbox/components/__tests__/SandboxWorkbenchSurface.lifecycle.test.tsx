import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saveWidgetLocalState } from '@/components/previews/widgetLocalState';
import { usePinnedArtifactStore } from '@/stores/pinnedArtifactStore';
import { launchSandboxWorkbench, pinArtifactToCanvas } from '../../launchSandboxWorkbench';
import {
  LEGACY_SANDBOX_OWNER_KEY,
  SANDBOX_DRAFT_STORAGE_KEY,
  useSandboxWorkbenchStore,
} from '../../store/useSandboxWorkbenchStore';
import { SandboxWorkbenchSurface } from '../SandboxWorkbenchSurface';

const { createNote, invoke } = vi.hoisted(() => ({ createNote: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/dstu', () => ({ dstu: { create: createNote }, sanitizeName: (value: string) => value }));

const owner = 'sandbox:chat:examples';
const sample = {
  title: 'First',
  language: 'html',
  content: '<p>First</p>',
  sourceMessageId: 'first',
  sessionId: 'examples',
};

function frame() {
  return document.querySelector<HTMLIFrameElement>('iframe.interactive-html-canvas-frame')!;
}

function applySource(content: string) {
  if (!screen.queryByTestId('canvas-source-editor')) fireEvent.click(screen.getByTestId('canvas-toggle-source'));
  fireEvent.change(screen.getByTestId('canvas-source-editor'), { target: { value: content } });
  fireEvent.click(screen.getByTestId('canvas-run-source-button'));
}

function requestDelayedEdit() {
  let resolve!: (value: string) => void;
  invoke.mockReturnValueOnce(new Promise<string>((done) => { resolve = done; }));
  fireEvent.click(screen.getByTestId('canvas-toggle-edit'));
  fireEvent.change(screen.getByTestId('canvas-edit-instruction'), { target: { value: 'Update heading' } });
  fireEvent.click(screen.getByTestId('canvas-apply-patch'));
  expect(screen.getByTestId('canvas-apply-patch')).toBeDisabled();
  return () => act(async () => resolve(JSON.stringify({ source: '<p>Late reply</p>' })));
}

describe('Sandbox canvas lifecycle', () => {
  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    usePinnedArtifactStore.getState().resetPinnedArtifacts();
    useSandboxWorkbenchStore.setState(useSandboxWorkbenchStore.getInitialState());
    createNote.mockReset().mockResolvedValue({ ok: true, value: { id: 'saved' } });
    invoke.mockReset();
  });

  it('opens, edits and saves an ordinary code block independently of a previous pin', async () => {
    const pinned = pinArtifactToCanvas(sample, owner);
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    act(() => launchSandboxWorkbench({
      sourceType: 'chat-code-block', sourceMessageId: 'second',
      language: 'html', title: 'Second', content: '<p>Second</p>',
    }, owner));
    expect(frame().srcdoc).toContain('<p>Second</p>');
    applySource('<p>Edited second</p>');
    fireEvent.click(screen.getByTestId('sandbox-save-to-space-button'));
    await waitFor(() => expect(createNote).toHaveBeenCalledWith('/', expect.objectContaining({
      name: 'Second', content: expect.stringContaining('<p>Edited second</p>'),
    })));
    const pins = usePinnedArtifactStore.getState();
    expect(pins.recordsById[pinned.artifactId]).toEqual(pinned);
    expect(pins.getActiveArtifactForSession('examples')).toBeNull();
    expect(useSandboxWorkbenchStore.getState().activeSession?.content).toBe('<p>Edited second</p>');
  });

  it('keeps the displayed, selected and saved revision aligned when an edit recreates the latest version', async () => {
    pinArtifactToCanvas(sample, owner);
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    applySource('<p>Latest</p>');
    fireEvent.click(screen.getByTestId('sandbox-version-pill-v1'));
    applySource('<p>Latest</p>');
    expect(frame().srcdoc).toContain('<p>Latest</p>');
    expect(screen.getByTestId('sandbox-version-pill-v2')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('sandbox-save-to-space-button'));
    await waitFor(() => expect(createNote.mock.calls[0]?.[1].content).toContain('<p>Latest</p>'));
  });

  it('isolates two windows in the same chat and does not detach the other window’s pin on close', () => {
    const pin = pinArtifactToCanvas(sample, 'sandbox:chat-page:2');
    launchSandboxWorkbench({
      ...sample, sourceType: 'chat-code-block', title: 'Other', content: '<p>Other</p>',
    }, owner);
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    expect(frame().srcdoc).toContain('<p>Other</p>');
    act(() => useSandboxWorkbenchStore.getState().closeSession(owner));
    expect(usePinnedArtifactStore.getState().getActiveArtifactForSession('examples')).toEqual(pin);
  });

  it('starts a different revision without replaying the previous widget state', () => {
    const { widgetId } = pinArtifactToCanvas(sample, owner);
    saveWidgetLocalState({ widgetId, source: sample.content }, { modelContent: { answer: 'first-only-answer' } });
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    expect(frame().srcdoc).toContain('first-only-answer');
    applySource('<p>Second</p>');
    expect(frame().srcdoc).not.toContain('first-only-answer');
  });

  it('does not apply a reply after the old canvas is replaced in the same window', async () => {
    launchSandboxWorkbench({ ...sample, sourceType: 'chat-code-block' }, owner);
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    const finish = requestDelayedEdit();
    act(() => launchSandboxWorkbench({
      ...sample, sourceType: 'chat-code-block', title: 'Other', content: '<p>Other</p>',
    }, owner));
    await finish();
    expect(frame().srcdoc).toContain('<p>Other</p>');
    expect(useSandboxWorkbenchStore.getState().sessionRevisionsByOwner[owner].revisions).toHaveLength(1);
  });

  it('allows a second work to be saved while the first save is pending', async () => {
    let finishFirst!: (value: { id: string }) => void;
    createNote.mockReturnValueOnce(new Promise<{ id: string }>((resolve) => { finishFirst = resolve; }));
    pinArtifactToCanvas(sample, owner);
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    fireEvent.click(screen.getByTestId('sandbox-save-to-space-button'));
    await waitFor(() => expect(createNote).toHaveBeenCalledTimes(1));
    act(() => { pinArtifactToCanvas({ ...sample, title: 'Second', content: '<p>Two</p>' }, owner); });
    const save = screen.getByTestId('sandbox-save-to-space-button');
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(createNote).toHaveBeenCalledTimes(2));
    await act(async () => finishFirst({ id: 'first-save' }));
    expect(createNote.mock.calls[1][1].name).toBe('Second');
  });

  it('discards a delayed edit after switching versions without losing local undo after a normal commit', async () => {
    pinArtifactToCanvas(sample, owner);
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    applySource('<p>Second</p>');
    expect(screen.getByTestId('canvas-undo-button')).toBeEnabled();
    const finish = requestDelayedEdit();
    fireEvent.click(screen.getByTestId('sandbox-version-pill-v1'));
    await finish();
    expect(screen.getByTestId('sandbox-version-pill-v1')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('sandbox-version-pill-v3')).toBeNull();
    expect(screen.queryByTestId('canvas-undo-button')).toBeNull();
    expect(frame().srcdoc).toContain('<p>First</p>');
  });

  it('keeps manual edits made during a pending patch and the original undo history', async () => {
    pinArtifactToCanvas(sample, owner);
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    const finish = requestDelayedEdit();
    applySource('<p>Manual</p>');
    await finish();
    expect(screen.getByTestId('canvas-source-editor')).toHaveValue('<p>Manual</p>');
    expect(screen.queryByTestId('sandbox-version-pill-v3')).toBeNull();
    fireEvent.click(screen.getByTestId('canvas-undo-button'));
    expect(frame().srcdoc).toContain('<p>First</p>');
  });

  it('waits for the current frame, ignores prior frames and preserves script errors until cleared', () => {
    pinArtifactToCanvas(sample, owner);
    render(<SandboxWorkbenchSurface ownerKey={owner} embedded />);
    const ready = (source: Window | null) => fireEvent(window, new MessageEvent('message', {
      source, data: { type: 'ds-canvas-ready' },
    }));
    const old = frame().contentWindow;
    expect(screen.queryByTestId('sandbox-runtime-ok-message')).toBeNull();
    ready(old);
    expect(screen.getByTestId('sandbox-runtime-ok-message')).toBeInTheDocument();
    applySource('<p>Next</p>');
    ready(old);
    expect(screen.queryByTestId('sandbox-runtime-ok-message')).toBeNull();
    fireEvent(window, new MessageEvent('message', {
      source: frame().contentWindow,
      data: { source: 'ds-sandbox-runtime', type: 'runtime-error', message: 'Example error' },
    }));
    ready(frame().contentWindow);
    fireEvent.click(screen.getByTestId('sandbox-version-pill-v2'));
    expect(screen.getByTestId('sandbox-runtime-error-message')).toHaveTextContent('Example error');
    fireEvent.click(screen.getByTestId('sandbox-runtime-clear-error'));
    expect(screen.getByTestId('sandbox-runtime-ok-message')).toBeInTheDocument();
  });

  it('recovers valid draft content when no usable version entries remain, respecting its preview mode', () => {
    window.localStorage.setItem(SANDBOX_DRAFT_STORAGE_KEY, JSON.stringify({
      title: 'Draft', content: '<p>Recovered</p>', mode: 'safe-preview', artifactKind: 'html',
      revisions: [null, { version: 2 }], activeVersion: 2,
    }));
    render(<SandboxWorkbenchSurface ownerKey={LEGACY_SANDBOX_OWNER_KEY} />);
    expect(document.querySelector('iframe')?.srcdoc).toContain('<p>Recovered</p>');
    expect(screen.getByTestId('sandbox-version-pill-v1')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('sandbox-runtime-console')).toBeNull();
  });
});
