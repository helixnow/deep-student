// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickBackupFile } from '../../src/shell/backup-picker.ts';

const target = '/deep-student/tmp/backups/fresh.zip';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function installStorage(existing = false) {
  const writer = {
    write: vi.fn(async (_file: File) => undefined),
    close: vi.fn(async (): Promise<void> => undefined),
    abort: vi.fn(async () => undefined),
  };
  const handle = {
    getFile: vi.fn(async () => ({ size: 0, lastModified: 1 })),
    createWritable: vi.fn(async () => writer),
  };
  const directory = {
    getDirectoryHandle: async () => directory,
    getFileHandle: async (_name: string, options?: { create?: boolean }) => {
      if (!existing && !options?.create) throw new DOMException('missing', 'NotFoundError');
      return handle;
    },
    removeEntry: vi.fn(),
  };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => directory } });
  return { handle, writer, remove: directory.removeEntry };
}

function selectFile() {
  const pending = pickBackupFile(target);
  const input = document.querySelector('input')!;
  const file = new File([new Uint8Array([1, 2, 3])], 'backup.zip');
  Object.defineProperty(file, 'arrayBuffer', { value: () => { throw new Error('unexpected whole-file read'); } });
  Object.defineProperty(input, 'files', { value: [file] });
  input.dispatchEvent(new Event('change'));
  return { pending, file };
}

describe('backup file picker', () => {
  it.each(['QuotaExceededError', 'NotFoundError'])('preserves %s even when abort also fails', async name => {
    const { writer, remove } = installStorage();
    const failure = new DOMException('cannot copy', name);
    writer.write.mockRejectedValueOnce(failure);
    writer.abort.mockRejectedValueOnce(new Error('abort failed'));
    await expect(selectFile().pending).rejects.toBe(failure);
    expect(writer.close).not.toHaveBeenCalled();
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    expect(document.querySelector('input')).toBeNull();
  });

  it('passes the selected File directly and publishes its path only after close completes', async () => {
    const { writer, remove } = installStorage();
    let finish!: () => void;
    writer.close.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const { pending, file } = selectFile();
    const settled = vi.fn();
    void pending.then(settled, settled);
    await vi.waitFor(() => expect(writer.close).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    expect(writer.write.mock.calls[0]?.[0]).toBe(file);
    finish();
    await expect(pending).resolves.toEqual({ path: target, name: 'backup.zip', size: 3 });
    expect(writer.abort).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('refuses to write or remove a pre-existing target, even an empty one', async () => {
    const { handle, remove } = installStorage(true);
    await expect(selectFile().pending).rejects.toThrow(/already exists/);
    expect(handle.createWritable).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('propagates a failed close without deleting a same-name entry', async () => {
    const { writer, remove } = installStorage();
    writer.close.mockRejectedValueOnce(new Error('close failed'));
    writer.abort.mockImplementationOnce(() => { throw new Error('abort failed'); });
    await expect(selectFile().pending).rejects.toThrow('close failed');
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
  });
});
