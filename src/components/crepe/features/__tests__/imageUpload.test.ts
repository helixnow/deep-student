import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectInvokeCallsMatchContract } from '@/__tests__/helpers/ipcContract';

const { invokeMock, notificationMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  notificationMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@tauri-apps/api/core')>();
  return { ...original, invoke: invokeMock };
});

vi.mock('../../../UnifiedNotification', () => ({
  showGlobalNotification: notificationMock,
}));

vi.mock('../../../../debug-panel/plugins/CrepeImageUploadDebugPlugin', () => ({
  emitImageUploadDebug: vi.fn(),
}));

import {
  createImageBlockConfig,
  createImageUploader,
  createTransientBlobUrlRegistry,
  injectTauriImagePicker,
  pickImageWithTauriDialog,
} from '../imageUpload';

describe('createImageUploader', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    notificationMock.mockReset();
    delete (window as any).__TAURI_INTERNALS__;
  });

  afterEach(() => {
    delete (window as any).__TAURI_INTERNALS__;
  });

  it('registers fallback blob URLs so hosts can revoke them on destroy', async () => {
    const createObjectUrl = vi.fn(() => 'blob:mock-url');
    const revokeObjectUrl = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectUrl,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revokeObjectUrl,
    });
    const registry = createTransientBlobUrlRegistry();
    const upload = createImageUploader(undefined, registry);

    const result = await upload(new File(['image'], 'diagram.png', { type: 'image/png' }));

    expect(result).toBe('blob:mock-url');
    expect(invokeMock).not.toHaveBeenCalled();

    registry.releaseAll();
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:mock-url');

    registry.releaseAll();
    expect(revokeObjectUrl).toHaveBeenCalledTimes(1);
  });

  it('does not persist a transient blob URL when note asset storage fails', async () => {
    invokeMock.mockRejectedValueOnce(new Error('disk full'));
    const createObjectUrl = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectUrl,
    });
    const upload = createImageUploader('note-1');

    const result = await upload(new File(['image'], 'diagram.png', { type: 'image/png' }));

    expect(result).toBe('');
    expect(invokeMock).toHaveBeenCalledWith('notes_save_asset', expect.objectContaining({
      noteId: 'note-1',
      defaultExt: 'png',
    }));
    expectInvokeCallsMatchContract(invokeMock.mock.calls, 'notes_save_asset');
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(notificationMock).toHaveBeenCalledWith('error', expect.any(String));
  });

  it('normalizes a persisted Windows asset path before inserting it into Markdown', async () => {
    invokeMock.mockResolvedValueOnce({
      absolute_path: String.raw`C:\data\notes_assets\_global\note-1\image.png`,
      relative_path: String.raw`notes_assets\_global\note-1\image.png`,
    });
    const upload = createImageUploader('note-1');

    const result = await upload(new File(['image'], 'diagram.png', { type: 'image/png' }));

    expect(result).toBe('notes_assets/_global/note-1/image.png');
  });

  it('loads legacy Windows asset paths through the Tauri image proxy', async () => {
    (window as any).__TAURI_INTERNALS__ = {};
    invokeMock.mockResolvedValueOnce('data:image/png;base64,aW1hZ2U=');
    const config = createImageBlockConfig('note-1');

    const result = await config.proxyDomURL?.(
      String.raw`notes_assets\_global\note-1\image.png`
    );

    expect(invokeMock).toHaveBeenCalledWith('get_image_as_base64', {
      relativePath: 'notes_assets/_global/note-1/image.png',
    });
    expect(result).toBe('data:image/png;base64,aW1hZ2U=');
  });
});

describe('createImageUploader size limit (50MB, aligned with backend notes_save_asset)', () => {
  const MB = 1024 * 1024;

  /** 小内容 + 伪造 size，避免在测试里真的分配几十 MB 内存 */
  const makeImageFile = (size: number, name = 'photo.jpg'): File => {
    const file = new File(['x'], name, { type: 'image/jpeg' });
    Object.defineProperty(file, 'size', { value: size });
    return file;
  };

  beforeEach(() => {
    invokeMock.mockReset();
    notificationMock.mockReset();
  });

  it('accepts a 25MB photo instead of rejecting it at the old 10MB limit', async () => {
    invokeMock.mockResolvedValueOnce({
      absolute_path: '/data/notes_assets/_global/note-1/photo.jpg',
      relative_path: 'notes_assets/_global/note-1/photo.jpg',
    });
    const upload = createImageUploader('note-1');

    const result = await upload(makeImageFile(25 * MB));

    expect(result).toBe('notes_assets/_global/note-1/photo.jpg');
    expect(invokeMock).toHaveBeenCalledWith('notes_save_asset', expect.objectContaining({
      noteId: 'note-1',
    }));
    expect(notificationMock).not.toHaveBeenCalled();
  });

  it('accepts a file just above the old 10MB limit', async () => {
    invokeMock.mockResolvedValueOnce({
      absolute_path: '/data/notes_assets/_global/note-1/photo.jpg',
      relative_path: 'notes_assets/_global/note-1/photo.jpg',
    });
    const upload = createImageUploader('note-1');

    const result = await upload(makeImageFile(10 * MB + 1));

    expect(result).toBe('notes_assets/_global/note-1/photo.jpg');
    expect(notificationMock).not.toHaveBeenCalled();
  });

  it('still rejects a file just above the 50MB backend limit', async () => {
    const upload = createImageUploader('note-1');

    const result = await upload(makeImageFile(50 * MB + 1));

    expect(result).toBe('');
    expect(invokeMock).not.toHaveBeenCalled();
    expect(notificationMock).toHaveBeenCalledTimes(1);
    expect(notificationMock).toHaveBeenCalledWith('warning', expect.any(String));
  });

  it('accepts a file at exactly 50MB', async () => {
    invokeMock.mockResolvedValueOnce({
      absolute_path: '/data/notes_assets/_global/note-1/photo.jpg',
      relative_path: 'notes_assets/_global/note-1/photo.jpg',
    });
    const upload = createImageUploader('note-1');

    const result = await upload(makeImageFile(50 * MB));

    expect(result).toBe('notes_assets/_global/note-1/photo.jpg');
    expect(notificationMock).not.toHaveBeenCalled();
  });
});

describe('pickImageWithTauriDialog browser / WebUI fallback', () => {
  afterEach(() => {
    delete (window as any).__TAURI_INTERNALS__;
    delete (globalThis as any).__DS_WEBUI__;
    document.querySelectorAll('input[type="file"]').forEach((el) => el.remove());
  });

  function selectFile(picked: File) {
    return vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      expect(this.accept).toBe('image/*');
      Object.defineProperty(this, 'files', { value: [picked], configurable: true });
      this.dispatchEvent(new Event('change'));
    });
  }

  it('falls back to browser <input type="file" accept="image/*"> in WebUI / non-Tauri browser instead of returning null', async () => {
    (window as any).__TAURI_INTERNALS__ = {};
    (globalThis as any).__DS_WEBUI__ = true;
    const picked = new File(['png'], 'diagram.png', { type: 'image/png' });
    const clickSpy = selectFile(picked);

    try {
      const file = await pickImageWithTauriDialog();
      expect(file).toBe(picked);
    } finally {
      clickSpy.mockRestore();
    }
  });

  it('bubbles the uploaded URL and original file from the image placeholder', async () => {
    const root = document.createElement('div');
    root.className = 'milkdown-image-block';
    root.innerHTML = '<div class="image-placeholder"><span></span></div>';
    const file = new File(['png'], 'diagram.png', { type: 'image/png' });
    const clickSpy = selectFile(file);
    const uploaded = vi.fn();
    root.addEventListener('crepe:image-uploaded', uploaded);
    const trigger = root.querySelector('span')!;
    trigger.addEventListener('click', event => event.stopPropagation());
    const dispose = injectTauriImagePicker(root, async () => 'asset.png');
    try {
      trigger.click();
      await vi.waitFor(() => expect(uploaded).toHaveBeenCalledTimes(1));
      const event = uploaded.mock.calls[0][0];
      expect(event.target).toBe(root.firstElementChild);
      expect(event).toMatchObject({ bubbles: true, cancelable: false });
      expect(event.detail).toStrictEqual({ url: 'asset.png', file });
      expect(event.detail.file).toBe(file);
      dispose();
      trigger.click();
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      clickSpy.mockRestore();
    }
  });
});
