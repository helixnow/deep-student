import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, FileArrowDown, Folder } from '@phosphor-icons/react';
import { resolve } from '@tauri-apps/api/path';
import { exists, readDir, type DirEntry } from '@tauri-apps/plugin-fs';
import { openPath } from '@tauri-apps/plugin-opener';
import { DsButton } from '@/components/ui/DsButton';
import { GroupTitle } from '../settingsTabPrimitives';

/** Native mobile only. The mobile opener saves an OPFS file through the system picker.
 * Never pass an untrusted executable to the desktop opener. */
export function MobileIsolatedFiles({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation('data');
  const [folder, setFolder] = useState<string[]>([]);
  const [listing, setListing] = useState<{ path: string; entries: DirEntry[] }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    setFailed(false);
    setListing(undefined);
    void (async () => {
      // The mobile shell resolves relative paths from the sandbox root. AppData is a subdirectory.
      const path = await resolve('slots', 'slotA', '.restore_pending_trust', ...folder);
      if (!folder.length && !await exists(path)) return;
      const entries = (await readDir(path)).filter(entry =>
        !entry.isSymlink && (entry.isFile || entry.isDirectory) && entry.name !== '.' && entry.name !== '..'
        && !/[\\/]/.test(entry.name));
      if (current) setListing({ path, entries });
    })().catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [folder]);

  const save = async (path: string) => {
    setBusy(true);
    setFailed(false);
    try { await openPath(path); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  };

  if (!failed && !folder.length && !listing?.entries.length) return null;
  const displayName = (name: string) => name === 'user-skills' ? t('governance.isolated_mobile_skills')
    : name === 'agents' ? t('governance.isolated_mobile_agents') : name;
  return (
    <section className="min-w-0">
      <GroupTitle title={t('governance.isolated_mobile_title')} description={t('governance.isolated_mobile_description')} />
      <div className="space-y-1 rounded-2xl bg-muted p-3">
        {folder.length > 0 && (
          <DsButton variant="ghost" size="sm" className="min-h-11 w-full min-w-0 justify-start"
            disabled={busy} onClick={() => setFolder(folder.slice(0, -1))}
            aria-label={t('governance.isolated_mobile_back')}>
            <ArrowLeft className="shrink-0" />
            <span className="truncate">{[displayName(folder[0]!), ...folder.slice(1)].join(' / ')}</span>
          </DsButton>
        )}
        {failed && <p role="alert" className="text-sm text-destructive">{t('governance.isolated_mobile_error')}</p>}
        {listing?.entries.map(entry => (
          <DsButton key={entry.name} variant="ghost" size="sm" disabled={disabled || busy}
            className="min-h-11 w-full min-w-0 justify-start"
            onClick={() => entry.isDirectory ? setFolder([...folder, entry.name]) : void save(`${listing.path}/${entry.name}`)}>
            {entry.isDirectory ? <Folder className="shrink-0" /> : <FileArrowDown className="shrink-0" />}
            <span className="truncate">{folder.length ? entry.name : displayName(entry.name)}</span>
            {entry.isFile && <span className="ms-auto shrink-0">{t('governance.isolated_mobile_save')}</span>}
          </DsButton>
        ))}
      </div>
    </section>
  );
}
