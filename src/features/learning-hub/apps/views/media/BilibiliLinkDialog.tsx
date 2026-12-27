/**
 * 「B 站链接」弹窗：贴链接 → 解析（标题 / 分 P / 字幕轨）→ 导入。
 *
 * - create：新建链接条目（不下载视频，播放走内嵌播放器）；同一视频同一分 P 再导入复用原条目。
 *   多 P 视频列出全部分 P 可勾选，逐 P 导入（每 P 一个条目），每 P 之间节流，可随时停止
 * - attach：给本地媒体导入同一视频在 B 站上的字幕（替换现有字幕，免去转写费用）
 * - refetch：链接条目重新获取自己的字幕（链接固定，可换字幕轨）
 */
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleNotch, Television } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import {
  DsDialog,
  DsDialogBody,
  DsDialogDescription,
  DsDialogFooter,
  DsDialogHeader,
  DsDialogTitle,
} from '@/components/ui/DsDialog';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { Input } from '@/components/ui/shad/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/shad/Select';
import { getErrorMessage } from '@/utils/errorUtils';
import { formatMediaRefTimestamp } from './mediaRefTime';
import {
  importBilibiliBatch, runBilibiliCommand,
  type BatchProgress, type BilibiliBatchSummary, type BilibiliLinkDialogResult,
} from './bilibiliLinkTask';
import { bilibiliLinkApi, stripBilibiliExtension, type BilibiliProbe } from './bilibiliLinkApi';
import { BilibiliAccountPanel } from './BilibiliAccountPanel';

export type BilibiliLinkDialogMode =
  | { kind: 'create' }
  | { kind: 'attach'; resourceId: string; name: string }
  | { kind: 'refetch'; resourceId: string; name: string; url: string; page: number };

type LinkSelection =
  | { mode: BilibiliLinkDialogMode | null }
  | { resourceId: string; name: string }
  | { error: unknown };

/** 选择条目时即取得归属。描述读取没有可取消的任务 ID，同一条目重选也是一次新选择。 */
export function useBilibiliLinkSelection(onError: (error: unknown) => void) {
  const [selection, setSelection] = useState<LinkSelection>({ mode: null });
  const mode = 'mode' in selection ? selection.mode : null;
  const replace = useCallback((expected: LinkSelection, next: LinkSelection) => {
    setSelection((current) => current === expected ? next : current);
  }, []);

  const select = useCallback(({ id, name, isLink }: { id: string; name: string; isLink: boolean }) => {
    if (!isLink) {
      setSelection({ mode: { kind: 'attach', resourceId: id, name } });
      return;
    }
    const reading = { resourceId: id, name: stripBilibiliExtension(name) };
    setSelection(reading);
    void bilibiliLinkApi.getLink(reading.resourceId).then(
      ({ url, page }) => replace(reading, { mode: { kind: 'refetch', ...reading, url, page } }),
      (error: unknown) => replace(reading, { error }),
    );
  }, [replace]);

  const create = useCallback(() => {
    setSelection((current) =>
      'mode' in current && current.mode?.kind === 'create' ? current : { mode: { kind: 'create' } },
    );
  }, []);

  useEffect(() => {
    if ('error' in selection) {
      onError(selection.error);
      replace(selection, { mode: null });
    }
  }, [onError, replace, selection]);

  const onOpenChange = (open: boolean) => {
    if (!open) replace(selection, { mode: null });
  };
  return { mode, select, create, onOpenChange };
}

export type { BilibiliBatchSummary, BilibiliLinkDialogResult } from './bilibiliLinkTask';

export interface BilibiliLinkDialogProps {
  open: boolean;
  mode: BilibiliLinkDialogMode;
  onOpenChange: (open: boolean) => void;
  onDone?: (result: BilibiliLinkDialogResult) => void;
  /** 批量导入每 P 之间的间隔 */
  batchIntervalMs?: number;
  /** 单 P 请求失败后重试前的等待 */
  retryDelayMs?: number;
}

const BATCH_INTERVAL_MS = 400;
const RETRY_DELAY_MS = 3000;
const PAGE_LIST_LIMIT = 8;

type Translate = (key: string, options?: Record<string, unknown>) => unknown;

/** 批量导入结果的一句话汇总（新建 + 更新 / 跳过 / 失败 / 停止） */
export function summarizeBilibiliBatch(summary: BilibiliBatchSummary, t: Translate, language?: string): string {
  const sep = (language ?? '').toLowerCase().startsWith('zh') ? '、' : ', ';
  const pageList = (pages: number[]) =>
    pages.slice(0, PAGE_LIST_LIMIT).map((p) => `P${p}`).join(sep) +
    (pages.length > PAGE_LIST_LIMIT ? ` (+${pages.length - PAGE_LIST_LIMIT})` : '');
  const parts = [String(t('learningHub:mediaBilibili.batchDone', { count: summary.created + summary.updated }))];
  if (summary.skipped.length > 0) {
    parts.push(String(t('learningHub:mediaBilibili.batchSkipped', { pages: pageList(summary.skipped) })));
  }
  if (summary.failed.length > 0) {
    parts.push(
      String(
        t('learningHub:mediaBilibili.batchFailed', {
          pages: pageList(summary.failed.map((f) => f.page)),
          message: summary.failed[summary.failed.length - 1].message,
        }),
      ),
    );
  }
  if (summary.remaining > 0) {
    parts.push(String(t('learningHub:mediaBilibili.batchStopped', { count: summary.remaining })));
  }
  return parts.join(sep === '、' ? '；' : '; ');
}

export const BilibiliLinkDialog: React.FC<BilibiliLinkDialogProps> = ({
  open,
  mode,
  onOpenChange,
  onDone,
  batchIntervalMs = BATCH_INTERVAL_MS,
  retryDelayMs = RETRY_DELAY_MS,
}) => {
  const { t } = useTranslation(['learningHub', 'common']);
  const titleId = useId();
  const fixedLink = mode.kind === 'refetch';
  const [input, setInput] = useState('');
  const [probe, setProbe] = useState<BilibiliProbe | null>(null);
  const [selectedPages, setSelectedPages] = useState<Set<number>>(() => new Set());
  const [lan, setLan] = useState<string | null>(null);
  const [activity, setActivity] = useState<'probe' | 'import' | BatchProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [batchSummary, setBatchSummary] = useState<BilibiliBatchSummary | null>(null);
  const active = useRef<AbortController | null>(null);

  // 切换目标或关闭时先撤销结果归属。即使桥断开导致取消失败，旧响应也不能更新新弹窗。
  const discard = useCallback(() => {
    const previous = active.current;
    active.current = null;
    previous?.abort();
  }, []);

  const run = useCallback(async <T,>(
    kind: 'probe' | 'import',
    load: (signal: AbortSignal) => Promise<T>,
    commit: (result: T) => void,
  ) => {
    discard();
    const task = new AbortController();
    active.current = task;
    setActivity(kind);
    setError(null);
    setBatchSummary(null);
    try {
      const result = await load(task.signal);
      if (active.current === task) commit(result);
    } catch (err: unknown) {
      if (active.current === task) setError(getErrorMessage(err));
    } finally {
      if (active.current === task) {
        active.current = null;
        setActivity(null);
      }
    }
  }, [discard]);

  const resetLink = useCallback((link: string) => {
    discard();
    setInput(link);
    setProbe(null);
    setActivity(null);
    setError(null);
    setBatchSummary(null);
  }, [discard]);

  const runProbe = useCallback((link: string, page: number | null) => {
    const text = link.trim();
    if (!text) return;
    setProbe(null);
    return run('probe', (signal) => runBilibiliCommand(signal, (id) => bilibiliLinkApi.probe(text, page, id)), (result) => {
      setProbe(result);
      setSelectedPages(new Set([result.page]));
      setLan(result.defaultLan);
    });
  }, [run]);

  const resourceId = mode.kind === 'create' ? null : mode.resourceId;
  const fixedUrl = fixedLink ? mode.url : '';
  const fixedPage = fixedLink ? mode.page : null;
  useLayoutEffect(() => {
    if (!open) return;
    resetLink(fixedUrl);
    if (fixedLink) void runProbe(fixedUrl, fixedPage);
    return discard;
  }, [open, resourceId, fixedLink, fixedUrl, fixedPage, resetLink, runProbe, discard]);

  const multiPage = mode.kind === 'create' && (probe?.pages.length ?? 0) > 1;
  const busy = activity !== null;
  const probing = activity === 'probe';
  const importing = busy && !probing;
  const batch = typeof activity === 'object' ? activity : null;

  const handlePageChange = (value: string) => {
    const next = Number(value);
    if (Number.isFinite(next) && next !== probe?.page) void runProbe(input, next);
  };

  const togglePage = useCallback((value: number) => {
    setSelectedPages((prev) => {
      const next = new Set(prev);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return next;
    });
  }, []);

  const canImport = (() => {
    if (!probe || busy) return false;
    if (!multiPage) return probe.tracks.length > 0;
    if (selectedPages.size === 0) return false;
    // 只勾了已知没有字幕的那一 P
    return !(selectedPages.size === 1 && selectedPages.has(probe.page) && probe.tracks.length === 0);
  })();

  const handleImport = () => {
    if (!probe || !canImport) return;
    const pages = multiPage ? [...selectedPages].sort((a, b) => a - b) : [probe.page];
    const load = async (signal: AbortSignal): Promise<BilibiliLinkDialogResult> => {
      if (pages.length > 1) {
        return importBilibiliBatch({ signal, probe, pages, lan, batchIntervalMs, retryDelayMs, onProgress: setActivity });
      }
      if (mode.kind === 'create') {
        const result = await runBilibiliCommand(signal, (id) => bilibiliLinkApi.create(input.trim(), pages[0], lan, id));
        return { fileId: result.fileId, created: result.created, segments: result.segments, name: result.name };
      }
      const transcript = await runBilibiliCommand(signal, (id) =>
        bilibiliLinkApi.importSubtitle(mode.resourceId, input.trim(), pages[0], lan, id));
      return {
        fileId: mode.resourceId,
        created: false,
        segments: transcript.segments.filter((s) => s.status === 'done').length,
        name: mode.name,
      };
    };
    void run('import', load, (result) => {
      onDone?.(result);
      const summary = result.batch;
      if (summary && (summary.failed.length || summary.remaining)) {
        const pendingPages = new Set(summary.failed.map((item) => item.page));
        pages.slice(pages.length - summary.remaining).forEach((value) => pendingPages.add(value));
        setBatchSummary(summary);
        setSelectedPages(pendingPages);
      } else {
        onOpenChange(false);
      }
    });
  };

  // 主动停止批量任务仍需汇总当前页，保留未处理的分 P 供重试。
  const requestStop = () => {
    if (!batch) return;
    setActivity({ ...batch, stopping: true });
    active.current?.abort();
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && batch) return requestStop();
    if (!next) discard();
    onOpenChange(next);
  };

  const title =
    mode.kind === 'create'
      ? t('learningHub:mediaBilibili.dialogTitleCreate')
      : mode.kind === 'attach'
        ? t('learningHub:mediaBilibili.dialogTitleAttach')
        : t('learningHub:mediaBilibili.dialogTitleRefetch');
  const description =
    mode.kind === 'create'
      ? t('learningHub:mediaBilibili.dialogDescCreate')
      : mode.kind === 'attach'
        ? t('learningHub:mediaBilibili.dialogDescAttach', { name: mode.name })
        : t('learningHub:mediaBilibili.dialogDescRefetch');

  const selectedPage = probe?.pages.find((p) => p.page === probe.page) ?? null;
  const pageDurationMs = selectedPage?.durationMs || probe?.durationMs || 0;
  const importCount = multiPage ? selectedPages.size : 1;

  return (
    <DsDialog open={open} onOpenChange={handleOpenChange} aria-labelledby={titleId} maxWidth="max-w-lg">
      <DsDialogHeader>
        <DsDialogTitle id={titleId}>{title}</DsDialogTitle>
        <DsDialogDescription>{description}</DsDialogDescription>
      </DsDialogHeader>
      <DsDialogBody className="space-y-4 py-4" data-bilibili-dialog={mode.kind}>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || fixedLink) return;
            void runProbe(input, null);
          }}
        >
          <Input
            autoFocus={!fixedLink}
            value={input}
            readOnly={fixedLink || importing}
            onChange={(event) => resetLink(event.target.value)}
            placeholder={t('learningHub:mediaBilibili.linkPlaceholder')}
            aria-label={t('learningHub:mediaBilibili.linkLabel')}
            className="h-9 flex-1 text-sm [@media(pointer:coarse)]:text-base"
            data-bilibili-link-input=""
          />
          {!fixedLink && (
            <DsButton
              type="submit"
              variant="outline"
              size="sm"
              disabled={!input.trim() || busy}
              className="shrink-0 gap-1.5 rounded-xl border-border/70 bg-background/60 px-3.5 text-foreground hover:bg-muted/50"
            >
              {probing ? <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              {t('learningHub:mediaBilibili.parse')}
            </DsButton>
          )}
        </form>

        {probing && !probe ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
            <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            {t('learningHub:mediaBilibili.parsing')}
          </p>
        ) : null}

        {probe ? (
          <div className="space-y-3" data-bilibili-probe={probe.bvid}>
            <div className="flex items-start gap-3">
              {probe.cover ? (
                // referrerPolicy 必须写在 src 前：React 按书写顺序设属性，WebKit 一拿到 src
                // 就带着本地 Referer 发请求，B 站图床防盗链回 403
                <img
                  referrerPolicy="no-referrer"
                  src={probe.cover}
                  alt=""
                  className="h-[54px] w-24 shrink-0 rounded-md bg-muted object-cover"
                />
              ) : (
                <span className="flex h-[54px] w-24 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                  <Television size={20} weight="duotone" aria-hidden="true" />
                </span>
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <p className="line-clamp-2 text-sm font-medium text-foreground">{probe.title}</p>
                <p className="truncate text-xs text-muted-foreground tabular-nums">
                  {[
                    probe.owner,
                    multiPage
                      ? t('learningHub:mediaBilibili.pageCount', { count: probe.pages.length })
                      : pageDurationMs > 0
                        ? formatMediaRefTimestamp(pageDurationMs / 1000)
                        : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
            </div>

            {multiPage ? (
              <div className="flex flex-col gap-1.5 text-xs text-muted-foreground" data-bilibili-pages="">
                <div className="flex items-center justify-between gap-2">
                  <span>
                    {t('learningHub:mediaBilibili.pagesLabel', {
                      selected: selectedPages.size,
                      total: probe.pages.length,
                    })}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <DsButton
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => setSelectedPages(new Set(probe.pages.map((p) => p.page)))}
                      data-bilibili-select-all=""
                    >
                      {t('learningHub:mediaBilibili.selectAll')}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => setSelectedPages(new Set())}
                      data-bilibili-select-none=""
                    >
                      {t('learningHub:mediaBilibili.selectNone')}
                    </DsButton>
                  </div>
                </div>
                <ul
                  className="max-h-56 overflow-y-auto overscroll-contain rounded-lg border border-border/35 bg-foreground/[0.015]"
                  aria-label={t('learningHub:mediaBilibili.pageLabel')}
                >
                  {probe.pages.map((p) => {
                    const checkboxId = `${titleId}-p${p.page}`;
                    return (
                      <li key={p.page} className="flex items-center gap-2 px-2.5 py-1.5 text-sm text-foreground">
                        <Checkbox
                          id={checkboxId}
                          checked={selectedPages.has(p.page)}
                          onCheckedChange={() => togglePage(p.page)}
                          disabled={busy}
                          data-bilibili-page-check={p.page}
                        />
                        <label htmlFor={checkboxId} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">P{p.page}</span>
                          <span className="min-w-0 flex-1 truncate">{p.part || probe.title}</span>
                          {p.durationMs > 0 ? (
                            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                              {formatMediaRefTimestamp(p.durationMs / 1000)}
                            </span>
                          ) : null}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : probe.pages.length > 1 ? (
              <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                {t('learningHub:mediaBilibili.pageLabel')}
                <Select value={String(probe.page)} onValueChange={handlePageChange} disabled={busy || fixedLink}>
                  <SelectTrigger className="h-9 text-sm" data-bilibili-page-select="">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {probe.pages.map((p) => (
                      <SelectItem key={p.page} value={String(p.page)}>
                        {t('learningHub:mediaBilibili.pageOption', { page: p.page, part: p.part || probe.title })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            ) : null}

            {probe.tracks.length > 0 ? (
              <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                {t('learningHub:mediaBilibili.trackLabel')}
                <Select value={lan ?? probe.tracks[0].lan} onValueChange={setLan} disabled={busy}>
                  <SelectTrigger className="h-9 text-sm" data-bilibili-track-select="">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {probe.tracks.map((track) => (
                      <SelectItem key={track.lan} value={track.lan}>
                        {track.ai
                          ? t('learningHub:mediaBilibili.trackAiOption', { name: track.lanDoc })
                          : track.lanDoc}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {multiPage && selectedPages.size > 1 ? (
                  <span className="leading-relaxed">{t('learningHub:mediaBilibili.batchTrackHint')}</span>
                ) : null}
              </label>
            ) : probe.subtitleError ? (
              <p role="alert" className="break-words text-xs text-destructive" data-bilibili-subtitle-error="">{probe.subtitleError}</p>
            ) : (
              <p className="rounded-md bg-muted/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground" data-bilibili-no-tracks="">
                {multiPage
                  ? t('learningHub:mediaBilibili.noTracksPage', { page: probe.page })
                  : t('learningHub:mediaBilibili.noTracks')}
              </p>
            )}

            {mode.kind === 'create' && !multiPage && probe.existingId ? (
              <p className="text-xs leading-relaxed text-muted-foreground" data-bilibili-existing="">
                {t('learningHub:mediaBilibili.existing')}
              </p>
            ) : null}
          </div>
        ) : null}

        {batch ? (
          <div className="space-y-1.5" role="status" aria-live="polite" data-bilibili-batch-progress="">
            <p className="truncate text-xs text-muted-foreground tabular-nums">
              {t('learningHub:mediaBilibili.batchProgress', {
                index: batch.index,
                total: batch.total,
                page: batch.page,
                part: batch.part,
              })}
            </p>
            <span
              className="block h-1 w-full overflow-hidden rounded-full bg-[color:var(--surface-muted)]"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={batch.total}
              aria-valuenow={batch.index - 1}
            >
              <span
                className="block h-full rounded-full bg-primary"
                style={{ width: `${Math.round(((batch.index - 1) / batch.total) * 100)}%` }}
              />
            </span>
          </div>
        ) : null}

        {batchSummary && <p role="status" className="break-words text-xs text-muted-foreground" data-bilibili-batch-summary="">{summarizeBilibiliBatch(batchSummary, t)}</p>}
        {error ? (
          <p className="break-words text-xs leading-relaxed text-destructive" role="alert" data-bilibili-error="">
            {error}
          </p>
        ) : null}
        <BilibiliAccountPanel className="border-border/25 bg-transparent px-2.5 py-1.5" />
      </DsDialogBody>
      <DsDialogFooter>
        {batch ? (
          <DsButton
            variant="outline"
            size="sm"
            onClick={requestStop}
            disabled={batch.stopping}
            data-bilibili-stop=""
            className="rounded-xl border-border/70 bg-background/60 px-3.5 text-foreground"
          >
            {batch.stopping ? t('learningHub:mediaBilibili.stopping') : t('learningHub:mediaBilibili.stop')}
          </DsButton>
        ) : (
          <DsButton
            variant="outline"
            size="sm"
            onClick={() => handleOpenChange(false)}
            disabled={importing}
            className="rounded-xl border-border/70 bg-background/60 px-3.5 text-foreground hover:bg-muted/50"
          >
            {t('common:cancel')}
          </DsButton>
        )}
        <DsButton
          variant="primary"
          size="sm"
          onClick={handleImport}
          disabled={!canImport}
          className="gap-1.5 rounded-xl border-primary/40 bg-primary/15 px-4 font-medium text-primary hover:bg-primary/25 disabled:border-border/50 disabled:bg-muted/40 disabled:text-muted-foreground"
          data-bilibili-confirm=""
        >
          {importing ? <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          {mode.kind !== 'create'
            ? t('learningHub:mediaBilibili.confirmAttach')
            : importCount > 1
              ? t('learningHub:mediaBilibili.confirmBatch', { count: importCount })
              : t('learningHub:mediaBilibili.confirmCreate')}
        </DsButton>
      </DsDialogFooter>
    </DsDialog>
  );
};

export default BilibiliLinkDialog;
