import { afterEach, describe, expect, it } from 'vitest';
import {
  clearComposerDraft,
  composerDraftStorageKey,
  writeComposerDraft,
  readPastedContents,
  writePastedContents,
} from '@/shared/chat/composerDraftStorage';
import { restoreComposerDraftIfSafe } from '../composerDraftStorage';

const SESSION_ID = 'sess_draft_test';

afterEach(() => {
  clearComposerDraft(SESSION_ID);
});

describe('composerDraftStorage', () => {
  it('builds a stable session-scoped key', () => {
    expect(composerDraftStorageKey(SESSION_ID)).toBe(`dstu.chatv2.draft.${SESSION_ID}`);
    expect(composerDraftStorageKey(null)).toBeNull();
  });

  it('restores draft only when idle and input is empty', () => {
    writeComposerDraft(SESSION_ID, 'hello draft');
    expect(restoreComposerDraftIfSafe(SESSION_ID, '', 'idle')).toBe('hello draft');
    expect(restoreComposerDraftIfSafe(SESSION_ID, 'typed', 'idle')).toBeNull();
  });

  it('discards stale draft while streaming so empty→docked remount cannot revive sent text', () => {
    writeComposerDraft(SESSION_ID, 'already sent');
    expect(restoreComposerDraftIfSafe(SESSION_ID, '', 'streaming')).toBeNull();
    expect(restoreComposerDraftIfSafe(SESSION_ID, '', 'sending')).toBeNull();
    expect(sessionStorage.getItem(composerDraftStorageKey(SESSION_ID)!)).toBeNull();
  });

  it('retains ordered materials independently of text and clears them together on send', () => {
    writePastedContents(SESSION_ID, ['first', 'second']);
    writeComposerDraft(SESSION_ID, 'compare');
    expect(readPastedContents(SESSION_ID)).toEqual(['first', 'second']);
    expect(readPastedContents('other')).toEqual([]);
    clearComposerDraft(SESSION_ID);
    expect(readPastedContents(SESSION_ID)).toEqual([]);
  });

  it('clearComposerDraft removes persisted text synchronously', () => {
    writeComposerDraft(SESSION_ID, 'pending');
    clearComposerDraft(SESSION_ID);
    expect(sessionStorage.getItem(composerDraftStorageKey(SESSION_ID)!)).toBeNull();
  });
});
