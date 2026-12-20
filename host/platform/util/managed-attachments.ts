/**
 * Portable spelling for paths stored by the old chat and exercise editors.
 * Never follow the sender's absolute path. A moved slot can only identify
 * an attachment by its known internal root and its safe relative suffix.
 */
export function managedAttachmentPath(raw: string): string | undefined {
  if (typeof raw !== 'string' || !raw || /^(?:data|blob):/i.test(raw)) return;
  let path = raw.trim().replace(/\\/g, '/');
  const protocol = /^(?:file:\/\/(?:localhost)?(?=\/)|(?:asset|tauri):\/\/localhost\/|https?:\/\/(?:asset|tauri)\.localhost\/)/i;
  if (protocol.test(path)) {
    const encoded = path.replace(protocol, '').split(/[?#]/, 1)[0]!;
    try { path = decodeURIComponent(encoded).replace(/\\/g, '/'); } catch { return; }
  }
  if (path.includes('\0') || path.split('/').includes('..')) return;
  path = path.replace(/^(?:[a-z]:)?\/(?:.*\/)?slots\/slot[AB]\//i, '')
    .replace(/^(?:\.\/|active\/|app_data\/|assets\/)/, '');
  if (!/^(?:images|documents|audio|videos|notes_assets|vfs_blobs)\//.test(path)) return;
  if (path.split('/').some(part => !part || part === '.' || part === '..')) return;
  return path;
}
