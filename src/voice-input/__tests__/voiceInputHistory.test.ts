import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appendVoiceInputHistoryEntry, clearVoiceInputHistory, loadVoiceInputHistory } from '../history';

const { invoke, saveSetting, deleteSetting } = vi.hoisted(() => ({
  invoke: vi.fn(), saveSetting: vi.fn(), deleteSetting: vi.fn(),
}));
vi.mock('@/utils/shared', () => ({ isTauriRuntime: true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/utils/settingsApi', () => ({
  getSetting: async () => invoke('get_setting').catch(() => null),
  saveSetting, deleteSetting,
}));

describe('dictation history persistence', () => {
  let stored: string | null;
  beforeEach(() => {
    vi.clearAllMocks();
    stored = JSON.stringify([{ id: 'old', text: 'previous', createdAt: '2026-01-02T00:00:00Z' }]);
    invoke.mockImplementation(async () => stored);
    saveSetting.mockImplementation(async (_key, value) => { stored = value; });
    deleteSetting.mockImplementation(async () => { stored = null; });
  });

  it('preserves both transcripts with overlapping writes', async () => {
    await Promise.all([
      appendVoiceInputHistoryEntry({ text: 'first', createdAt: '2026-01-03T00:00:00Z' }),
      appendVoiceInputHistoryEntry({ text: 'second', createdAt: '2026-01-04T00:00:00Z' }),
    ]);
    expect((await loadVoiceInputHistory()).map(row => row.text)).toEqual(['second', 'first', 'previous']);
  });

  it('never resurrects an in-flight transcript after a later clear', async () => {
    let resolve!: (value: string | null) => void;
    const gate = new Promise<string | null>(done => { resolve = done; });
    invoke.mockImplementationOnce(() => gate);
    const saving = appendVoiceInputHistoryEntry({ text: 'before clear' });
    const clearing = clearVoiceInputHistory();
    resolve(stored);
    await Promise.all([saving, clearing]);
    expect(await loadVoiceInputHistory()).toEqual([]);
  });

  it('never overwrites unreadable native history, and lets the next write retry', async () => {
    invoke.mockRejectedValueOnce(new Error('offline'));
    await expect(appendVoiceInputHistoryEntry({ text: 'one' })).rejects.toThrow();
    expect(saveSetting).not.toHaveBeenCalled();
    await appendVoiceInputHistoryEntry({ text: 'two', createdAt: '2026-01-04T00:00:00Z' });
    expect((await loadVoiceInputHistory()).map(row => row.text)).toEqual(['two', 'previous']);
  });

  it('preserves a malformed stored payload until explicitly cleared', async () => {
    stored = '{';
    await expect(appendVoiceInputHistoryEntry({ text: 'new' })).rejects.toThrow();
    expect(stored).toBe('{');
    await clearVoiceInputHistory();
    expect(await loadVoiceInputHistory()).toEqual([]);
  });

  it('keeps at most the last 12 entries after reopening legacy history', async () => {
    stored = JSON.stringify([null, { text: '   ' }, ...Array.from({ length: 15 }, (_, i) => ({
      text: 'entry ' + i, createdAt: new Date(1760000000000 + i * 1000).toISOString(),
    }))]);
    const rows = await loadVoiceInputHistory();
    expect(rows).toHaveLength(12);
    expect(rows[0].text).toBe('entry 14');
    expect(rows[11].text).toBe('entry 3');
    expect(new Set(rows.map(row => row.id)).size).toBe(12);
  });
});
