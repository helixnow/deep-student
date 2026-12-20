import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorView } from '@milkdown/prose/view';
import { bindInternalFileLinks } from '../internalFileLinks';

const { get, navigate, notify } = vi.hoisted(() => ({
  get: vi.fn(), navigate: vi.fn(), notify: vi.fn(),
}));

vi.mock('@/dstu/api', () => ({ dstu: { get } }));
vi.mock('@/events', () => ({ APP_EVENTS: { NAVIGATE_TO_VIEW: 'navigate' }, dispatchAppEvent: navigate }));
vi.mock('../../UnifiedNotification', () => ({ showGlobalNotification: notify }));

function clickPreview(text: string, href = '') {
  const root = document.createElement('div');
  root.className = 'milkdown-link-preview';
  const link = document.createElement('a');
  link.className = 'link-display';
  link.textContent = text;
  link.setAttribute('href', href);
  root.append(link);
  const dispose = bindInternalFileLinks(root, { dom: document.createElement('div') } as EditorView);
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  link.dispatchEvent(event);
  dispose();
  return event;
}

describe('Crepe file previews', () => {
  afterEach(() => vi.clearAllMocks());

  it('opens a verified library file in the app instead of navigating to an empty URL', async () => {
    get.mockResolvedValueOnce({ ok: true, value: { id: 'file_abc-1', type: 'file' } });
    expect(clickPreview('vfs://file_abc-1').defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('navigate', {
      view: 'learning-hub', openResource: '/file_abc-1',
    }));
    expect(get).toHaveBeenCalledWith('/file_abc-1');
  });

  it('keeps web URLs unchanged and rejects paths, note IDs and unreadable files', async () => {
    expect(clickPreview('vfs://file_fake', 'https://example.invalid/').defaultPrevented).toBe(false);
    expect(clickPreview('vfs://file_a/../b').defaultPrevented).toBe(true);
    expect(clickPreview('vfs://note_secret').defaultPrevented).toBe(true);
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'File not available' } });
    expect(clickPreview('vfs://file_gone').defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('error', expect.any(String), 'File not available'));
    expect(navigate).not.toHaveBeenCalled();
  });
});
