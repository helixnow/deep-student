import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { registerContentDirtyChecker } from '@/shared/content/contentDirtyRegistry';
import { useChatReaderTabs } from '../useChatReaderTabs';

const pdf = { type: 'file' as const, id: 'file_1', title: 'Figure.pdf', sourceMessageId: 'm1', sourceSessionId: 's1' };
const table = { type: 'file' as const, id: 'file_2', title: 'Table.csv', sourceMessageId: 'm2', sourceSessionId: 's1' };

describe('chat reader', () => {
  it('uses resource identity and preserves the latest origin and resolved title', () => {
    const { result } = renderHook(useChatReaderTabs);
    act(() => { result.current.setOpenApp(pdf); result.current.setOpenApp(table); });
    const [a, b] = result.current.tabs;
    act(() => result.current.rename(a.tabId, 'Revised.pdf'));
    expect(result.current.openApp?.id).toBe(table.id);
    act(() => result.current.setOpenApp({ ...pdf, title: 'PDF', sourceMessageId: 'm3' }));
    expect(result.current.openApp).toMatchObject({ title: 'Revised.pdf', sourceMessageId: 'm3' });
    expect(result.current.tabs.map(t => t.tabId)).toEqual([a.tabId, b.tabId]);
    act(() => result.current.setOpenApp({ ...pdf, id: 'file_other', title: 'Revised.pdf' }));
    expect(result.current.tabs).toHaveLength(3);
    act(() => result.current.resetReader());
    expect(result.current.tabs).toEqual([]);
    expect(result.current.openApp).toBeNull();
  });

  it('never mounts the current comparison twice and selects a neighbour on close', () => {
    const { result } = renderHook(useChatReaderTabs);
    act(() => { result.current.setOpenApp(pdf); result.current.setOpenApp(table); });
    const [a, b] = result.current.tabs;
    act(() => result.current.split(a.tabId));
    expect(result.current.splitView?.rightTabId).toBe(a.tabId);
    act(() => result.current.select(a.tabId));
    expect(result.current.splitView).toBeNull();
    act(() => { result.current.split(b.tabId); result.current.closeTab(a.tabId); });
    expect(result.current.activeTabId).toBe(b.tabId);
    expect(result.current.splitView).toBeNull();
    act(() => result.current.closeTab(b.tabId));
    expect(result.current.openApp).toBeNull();
  });

  it('uses the last focused pane for actions without moving its contents', () => {
    const { result } = renderHook(useChatReaderTabs);
    act(() => { result.current.setOpenApp(pdf); result.current.setOpenApp(table); });
    const [right, left] = result.current.tabs;
    act(() => result.current.split(right.tabId));
    act(() => result.current.focusPane(right.tabId));
    expect(result.current.openApp?.sourceMessageId).toBe('m1');
    expect(result.current.activeTabId).toBe(left.tabId);
    act(() => result.current.focusPane(left.tabId));
    expect(result.current.openApp?.sourceMessageId).toBe('m2');
    act(() => { result.current.focusPane(right.tabId); result.current.split(null); });
    expect(result.current.activeTabId).toBe(right.tabId);
  });

  it('preserves the editor when browsing and detaches dirty tabs from the previous conversation', () => {
    const { result } = renderHook(useChatReaderTabs);
    const off = registerContentDirtyChecker('note', 'n1', () => true);
    try {
      const note = { ...pdf, type: 'note' as const, id: 'n1', title: 'Draft' };
      act(() => { result.current.setOpenApp(note); result.current.setOpenApp(table); });
      const id = result.current.tabs[0].tabId;
      act(() => result.current.setOpenApp(null));
      expect(result.current.openApp).toBeNull();
      expect(result.current.mountedTabs).toHaveLength(2);
      act(() => result.current.resetReader());
      expect(result.current.tabs).toEqual([]);
      expect(result.current.mountedTabs.map(t => t.tabId)).toEqual([id]);
      act(() => result.current.setOpenApp({ type: 'note', id: 'n1', title: 'Draft' }));
      expect(result.current.activeTabId).toBe(id);
      expect(result.current.openApp?.sourceSessionId).toBeUndefined();
      expect(result.current.openApp?.sourceMessageId).toBeUndefined();
      expect(result.current.mountedTabs).toHaveLength(1);
    } finally {
      off();
    }
  });
});
