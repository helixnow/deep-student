import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ArrowClockwise, CaretRight, Check, Desktop, HandPalm, Play, Plus, Stop, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog, DsDialogBody, DsDialogDescription, DsDialogFooter, DsDialogHeader, DsDialogTitle } from '@/components/ui/DsDialog';
import { Switch } from '@/components/ui/shad/Switch';
import { isMacOS } from '@/utils/platform';
import { getErrorMessage } from '@/utils/errorUtils';
import { cn } from '@/lib/utils';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import type { DesktopControlCommandArgs } from '../../../../../contracts/ipc/generated/L07-agent-skills-ptc';

const openEvent = 'chat:manage-desktop';
export const openDesktopPanel = (sessionId: string) =>
  dispatchTypedEvent(openEvent, sessionId);

interface Candidate { id: string; app: string; title: string; width: number; height: number }
interface Grant { ref: string; app: string; title: string; edit: boolean }
interface Access {
  sessionId: string;
  modelId: string;
  windows: Grant[];
  input: boolean;
  animate: boolean;
  preview: boolean;
  active: string | null;
  stopShortcut?: boolean;
  operation: string | null;
  request: string | null;
  paused: boolean;
  running: boolean;
}
interface Permissions { screenRecording: boolean; accessibility: boolean; locked: boolean }
type Permission = 'screenRecording' | 'accessibility';
type Request = DesktopControlCommandArgs['request'];

function control<T>(sessionId: string, request: Request) {
  return invoke<T>('desktop_control', { sessionId, request });
}

function WindowPreview({ sessionId, target }: { sessionId: string; target: Grant }) {
  const { t } = useTranslation('chatV2');
  const [src, setSrc] = useState('');
  const [failure, setFailure] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    let disposed = false;
    let pending = false;
    let timer: number | undefined;
    async function refresh() {
      window.clearTimeout(timer);
      if (disposed || pending || document.hidden) return;
      pending = true;
      try {
        const { jpeg } = await control<{ jpeg: string }>(sessionId, { op: 'preview', ref: target.ref });
        if (disposed || document.hidden) return;
        setSrc('data:image/jpeg;base64,' + jpeg);
        setFailure(false);
        timer = window.setTimeout(refresh, 1250);
      } catch {
        if (!disposed) { setSrc(''); setFailure(true); }
      } finally { pending = false; }
    }
    function visibility() {
      if (document.hidden) setSrc('');
      void refresh();
    }
    const dispose = registerEventEntries([{ target: 'document', type: 'visibilitychange', listener: visibility }]);
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      dispose();
    };
  }, [sessionId, target.ref, refreshKey]);

  return (
    <div className="flex h-[clamp(7rem,calc(85dvh_-_28rem),12rem)] items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/50 p-2 text-xs text-muted-foreground max-sm:h-[clamp(6rem,16dvh,9rem)]">
      {src ? <img className="h-full w-full object-contain" alt={target.title || target.app} src={src} /> :
        failure ? <div className="flex flex-wrap items-center justify-center gap-2">
          <span>{t('desktop.previewFailed')}</span>
          <DsButton variant="ghost" size="sm" onClick={() => { setFailure(false); setRefreshKey(value => value + 1); }}>
            <ArrowClockwise size={15} />{t('desktop.refresh')}
          </DsButton>
        </div> : t('desktop.loading')}
    </div>
  );
}

interface Props { sessionId: string; modelId: string | null; modelLabel: string }

export const DesktopPanel = React.memo(function DesktopPanel({ sessionId, modelId, modelLabel }: Props) {
  const { t } = useTranslation('chatV2');
  const [access, setAccess] = useState<Access | null>(null);
  const [open, setOpen] = useState(false);
  const [picker, setPicker] = useState(false);
  const [permissions, setPermissions] = useState<Permissions>();
  const [windows, setWindows] = useState<Candidate[]>([]);
  const [selected, select] = useState<string>();
  const [edit, setEdit] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [instruction, setInstruction] = useState('');
  const mounted = useRef(false);
  const active = access?.windows.find(item => item.ref === access.active);
  const choosing = !access || picker || !!access.request || !access.windows.length;
  const editable = permissions?.accessibility && !permissions.locked;
  const explain = useCallback((reason: unknown) => {
    const message = getErrorMessage(reason);
    switch (message) {
      case 'unsupported': return t('desktop.unsupported');
      case 'model_required': return t('desktop.model');
      case 'desktop_busy': return t('desktop.busy');
      case 'locked': return t('desktop.locked');
      case 'window_closed': return t('desktop.closed');
      default: return t('desktop.failed', { message });
    }
  }, [t]);

  // Sending the first message replaces the empty-state composer. Reconnect here.
  // The parent conversation owns revocation so this remount does not stop the first turn.
  useEffect(() => {
    mounted.current = true;
    const closeMenuListener = addTypedEventListener<string>(openEvent, id => {
      if (id === sessionId) setOpen(true);
    });
    const disconnect = () => { void control(sessionId, { op: 'disconnect' }).catch(() => undefined); };
    let live = true;
    const unlisten = listen<Access | null>('desktop-access-changed', ({ payload }) => {
      if (!live || (payload && payload.sessionId !== sessionId)) return;
      if (payload && payload.modelId !== modelId) return;
      setAccess(payload);
      if (!payload || payload.paused) { setOpen(false); setWindows([]); setPicker(false); }
      if (!payload?.paused) setInstruction('');
    });
    void unlisten.then(() => live ? control<Access | null>(sessionId, { op: 'connect', modelId: modelId ?? '' }) : null)
      .then(state => {
        if (!live) return;
        setAccess(previous => state && { ...state, stopShortcut: previous?.stopShortcut });
      })
      .catch(reason => { if (live) setError(explain(reason)); });
    const dispose = registerEventEntries([{ target: 'window', type: 'pagehide', listener: disconnect }]);
    return () => {
      live = false;
      mounted.current = false;
      closeMenuListener();
      dispose();
      void unlisten.then(off => off()).catch(() => undefined);
    };
  }, [sessionId, modelId, explain]);

  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!open || !modelId || access?.paused) return;
    let live = true;
    setLoading(true);
    setError('');
    select(undefined);
    setEdit(false);
    setWindows([]);
    async function read() {
      const status = await control<Permissions>(sessionId, { op: 'permissions' });
      if (!live) return;
      setPermissions(status);
      if (choosing && status.screenRecording && !status.locked) {
        const list = await control<{ windows: Candidate[] }>(sessionId, { op: 'windows' });
        if (live) setWindows(list.windows);
      }
    }
    void read().catch(e => { if (live) setError(explain(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [choosing, open, refresh, sessionId, modelId, explain, access?.paused]);

  const update = async (request: Request) => {
    const accepting = !!access?.request && request.op === 'share';
    if (accepting) setOpen(false);
    setBusy(true);
    setError('');
    try {
      await control<Access | null>(sessionId, request);
      if (!mounted.current) return;
      if (request.op === 'request') setRefresh(n => n + 1);
      else {
        setPicker(false);
        if (request.op === 'stop' || request.op === 'decline' || accepting) {
          setOpen(false);
          setWindows([]);
        }
      }
    } catch (reason) {
      setError(explain(reason));
    }
    finally { setBusy(false); }
  };
  const stop = (
    <DsButton variant={open ? 'danger' : 'ghost'} size="sm" className={cn(!open && 'shrink-0 px-2 text-destructive')}
      onClick={() => void update({ op: 'stop' })} data-testid="desktop-stop">
      <Stop weight="fill" size={13} />{t('desktop.stop')}
      {open && access?.stopShortcut && <kbd className="hidden text-xs opacity-80 sm:inline">
        {isMacOS() ? '⌘ ⇧ F12' : 'Ctrl Shift F12'}
      </kbd>}
    </DsButton>
  );
  const title = t('desktop.title');
  const description = modelId
    ? t(choosing ? 'desktop.consent' : 'desktop.active', { model: modelLabel })
    : t('desktop.model');
  const changeOpen = (value: boolean) => {
    setOpen(value);
    if (!value) {
      setWindows([]);
      setPicker(false);
      if (access?.request) void update({ op: 'decline' });
    }
  };
  const actionLabel = access?.operation === 'observe' ? t('desktop.observing')
    : access?.operation && !access.request ? t('desktop.acting')
      : access?.input ? t('desktop.inputOn')
        : t(active?.edit ? 'desktop.editable' : 'desktop.view');
  const requestTitle = t(access?.windows.length ? 'desktop.request' : 'desktop.firstRequest');
  const icon = <Desktop size={17} className="shrink-0 text-primary" />;
  return (
    <>
      {access && !open && (
        <div className="mb-2 min-w-0 space-y-2 border-b border-border pb-2" data-testid="desktop-sharing">
          {access.paused ? (
            <div className="space-y-2" data-testid="desktop-paused">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="flex items-center gap-2 text-ui font-medium" role="status">
                  <HandPalm size={17} className="text-primary" />{t('desktop.paused')}
                </span>
                {stop}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">{t('desktop.pausedHint')}</p>
              <div className="flex flex-wrap items-center gap-2">
                <input className="h-9 min-w-0 flex-[1_1_11rem] rounded-lg border border-border bg-background px-2.5 text-ui"
                  data-testid="desktop-instruction" aria-label={t('desktop.instruction')}
                  value={instruction} placeholder={t('desktop.instruction')} maxLength={1000}
                  onChange={e => setInstruction(e.target.value)} onKeyDown={e => e.stopPropagation()} />
                <DsButton size="sm" className="bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
                  disabled={busy} data-testid="desktop-resume"
                  onClick={() => void update({ op: 'resume', instruction })}>
                  <Play size={14} weight="fill" />{t('desktop.resume')}
                </DsButton>
              </div>
            </div>
          ) : (
            <>
              {active && (
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <DsButton variant="ghost" size="sm" className="min-w-0 flex-[1_1_7rem] shrink justify-start px-1.5"
                    data-testid="desktop-manage" onClick={() => setOpen(true)} aria-label={title} title={active.title || active.app}>
                    {icon}
                    <span className={cn('truncate', access.input && 'text-warning')} aria-live="polite">
                      {actionLabel} · {active.title || active.app}
                    </span>
                    <CaretRight size={13} className="shrink-0" />
                  </DsButton>
                  {access.running && !access.request && (
                    <DsButton variant="ghost" size="sm" className="px-2" disabled={busy} data-testid="desktop-pause"
                      onClick={() => void update({ op: 'pause' })}>
                      <HandPalm size={15} />{t('desktop.pause')}
                    </DsButton>
                  )}
                  {stop}
                </div>
              )}
              {access.request && (
                <section className="space-y-2 p-1" data-testid="desktop-invite">
                  <p className="flex items-center gap-2 text-ui font-medium">{icon}{requestTitle}</p>
                  <p role="status" className="max-h-24 overflow-auto text-ui leading-relaxed [overflow-wrap:anywhere]">
                    {access.request}
                  </p>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <span className="mr-auto min-w-0 flex-[1_1_12rem] text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                      {t('desktop.taskOnly', { model: modelLabel })}
                    </span>
                    <DsButton variant="ghost" size="sm" disabled={busy} data-testid="desktop-decline"
                      onClick={() => void update({ op: 'decline' })}>{t('desktop.decline')}</DsButton>
                    <DsButton size="sm" className="bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
                      disabled={busy} data-testid="desktop-choose"
                      onClick={() => setOpen(true)}>{t('desktop.choose')}</DsButton>
                  </div>
                </section>
              )}
            </>
          )}
          {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        </div>
      )}
      <DsDialog open={open} onOpenChange={changeOpen} aria-label={title} maxWidth="max-w-xl">
        <DsDialogHeader className="flex flex-col gap-1.5 space-y-0 pb-4 max-sm:py-3">
          <DsDialogTitle className="flex items-center gap-2 text-base">{icon}{title}</DsDialogTitle>
          <DsDialogDescription className="text-xs leading-relaxed">{description}</DsDialogDescription>
        </DsDialogHeader>
        <DsDialogBody className="space-y-4 py-4 text-sm max-sm:space-y-3 max-sm:py-3">
          {access?.request && (
            <div className="space-y-1 rounded-lg bg-muted p-3" role="status">
              <p className="font-medium">{requestTitle}</p>
              <p className="break-words text-muted-foreground">{access.request}</p>
            </div>
          )}
          {error && <p role="alert" className="break-words text-destructive">{error}</p>}
          {permissions?.locked && <p role="alert" className="text-warning">{t('desktop.locked')}</p>}
          {permissions && (['screenRecording', 'accessibility'] as Permission[]).map(permission =>
            !permissions[permission] && (
              <div key={permission} className="flex items-center gap-3">
                <span className="flex-1 text-muted-foreground">{t(`desktop.${permission}`)}</span>
                <DsButton variant="ghost" size="sm" disabled={busy}
                  onClick={() => void update({ op: 'request', permission })}>{t('desktop.grant')}</DsButton>
              </div>
            )
          )}
          {modelId && choosing && (
            <section className="flex min-w-0 flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t('desktop.choose')}</span>
                <DsButton variant="ghost" size="sm" disabled={loading || busy}
                  onClick={() => setRefresh(n => n + 1)}>
                  <ArrowClockwise size={15} />{t('desktop.refresh')}
                </DsButton>
              </div>
              {loading && <p role="status" className="text-muted-foreground">{t('desktop.loading')}</p>}
              {!loading && permissions?.screenRecording && !windows.length && !error && (
                <p className="text-muted-foreground">{t('desktop.none')}</p>
              )}
              <div className="flex max-h-60 min-w-0 flex-col gap-1 overflow-y-auto" aria-label={t('desktop.choose')}>
                {windows.map(item => (
                  <DsButton key={item.id} variant="nav" disabled={busy} aria-pressed={selected === item.id}
                    className={cn('w-full gap-3 rounded-lg border px-3 py-2',
                      selected === item.id && 'border-primary/25 bg-primary/5 text-foreground')}
                    onClick={() => select(item.id)} title={item.title}>
                    <Desktop size={18} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 text-left">
                      <span className="block truncate text-ui font-medium leading-5 text-foreground">{item.title || item.app}</span>
                      <span className="block truncate text-xs leading-4 text-muted-foreground">
                        {item.app} · {item.width} × {item.height}
                      </span>
                    </span>
                    {selected === item.id && <Check size={16} weight="bold" className="text-primary" />}
                  </DsButton>
                ))}
              </div>
              <label className="flex cursor-pointer items-center justify-between gap-3 border-t pt-3">
                <span>
                  <span className="block text-ui font-medium leading-6">{t('desktop.edit')}</span>
                  <span className="text-xs text-muted-foreground">{t('desktop.editHint')}</span>
                </span>
                <Switch size="sm" disabled={!editable || busy} checked={edit} onCheckedChange={setEdit}
                  aria-label={t('desktop.edit')} />
              </label>
            </section>
          )}
          {access && !choosing && (
            <>
              <section className="flex min-w-0 flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('desktop.shared', { count: access.windows.length })}
                  </span>
                  <DsButton variant="ghost" size="sm" className="text-primary" onClick={() => setPicker(true)} disabled={busy}>
                    <Plus size={14} />{t('desktop.add')}
                  </DsButton>
                </div>
                <div className="flex min-w-0 flex-col gap-1">
                  {access.windows.map(item => (
                    <div key={item.ref} className={cn('flex min-w-0 items-center gap-2 rounded-lg border px-2 py-1',
                      active === item ? 'border-primary/25 bg-primary/5' : 'border-border')}>
                      <DsButton variant="nav" aria-pressed={active === item}
                        className="min-w-0 flex-1 shrink gap-3 rounded-md px-1 py-1.5"
                        onClick={() => void update({ op: 'focus', ref: item.ref })} disabled={busy}>
                        <Desktop size={18} className={cn('shrink-0', active === item && 'text-primary')} />
                        <span className="min-w-0 flex-1 text-left">
                          <span className="block truncate text-ui font-medium leading-5 text-foreground"
                            title={item.title}>{item.title || item.app}</span>
                          <span className="block truncate text-xs leading-4 text-muted-foreground">{item.app}</span>
                        </span>
                        <span className="shrink-0 rounded-md bg-background px-2 py-1 text-xs text-muted-foreground">
                          {t(item.edit ? 'desktop.editable' : 'desktop.view')}
                        </span>
                      </DsButton>
                      <DsButton variant="ghost" size="sm" iconOnly aria-label={t('desktop.revoke', { app: item.app })}
                        title={t('desktop.revoke', { app: item.app })}
                        onClick={() => void update({ op: 'revoke', ref: item.ref })}>
                        <X size={15} />
                      </DsButton>
                    </div>
                  ))}
                </div>
                {access.preview && active && open && !access.paused && (
                  <WindowPreview key={active.ref} sessionId={sessionId} target={active} />
                )}
              </section>
              <section className="flex flex-col gap-3 border-t pt-4 max-sm:gap-2 max-sm:pt-3">
                {(['preview', 'animate', 'input'] as const).map(option => (
                  <label key={option} className="flex min-h-6 cursor-pointer items-start justify-between gap-4">
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className="text-ui font-medium leading-5">{t(`desktop.${option}`)}</span>
                      {option === 'input' && <span className="text-xs leading-relaxed text-muted-foreground">
                        {t(access.windows.some(w => w.edit) ? 'desktop.inputHint' : 'desktop.viewHint')}
                      </span>}
                    </span>
                    <Switch size="sm" className="mt-0.5" checked={access[option]} aria-label={t(`desktop.${option}`)}
                      disabled={busy || (option === 'input' && (!editable || !access.windows.some(w => w.edit)))}
                      onCheckedChange={enabled => void update({ op: 'configure', [option]: enabled })} />
                  </label>
                ))}
              </section>
            </>
          )}
        </DsDialogBody>
        <DsDialogFooter className="flex-wrap gap-3 max-sm:gap-2 max-sm:py-3">
          {!!access?.windows.length && <span className="mr-auto">{stop}</span>}
          <DsButton variant="ghost" size="sm" className={cn(!choosing && 'bg-primary/10 text-primary')}
            onClick={() => picker && !access?.request ? setPicker(false) : changeOpen(false)}>
            {access?.request ? t('desktop.decline') : choosing && modelId ? t('desktop.cancel') : t('desktop.done')}
          </DsButton>
          {choosing && modelId && (
            <DsButton size="sm" data-testid="desktop-share"
              className="bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
              disabled={!selected || busy || loading || !permissions?.screenRecording || permissions.locked}
              onClick={() => selected && void update({ op: access ? 'share' : 'start', modelId, id: selected, edit })}>
              {t(edit ? 'desktop.shareEdit' : 'desktop.share')}
            </DsButton>
          )}
        </DsDialogFooter>
      </DsDialog>
    </>
  );
});
