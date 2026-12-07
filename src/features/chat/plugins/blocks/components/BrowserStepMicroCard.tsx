/**
 * Chat V2 - 单行浏览器步骤微缩卡
 *
 * 接通 `blocksDigest.browserActivity` 或连续 `browser_*` 时间线节点组，
 * 在聊天流 / 任务条中以克制的单行状态条展示：
 * `Globe` 图标 + 当前操作域名 + 中文意图 + 步数 + 耗时，执行中附单一「接管」按钮。
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CaretRight,
  CheckCircle,
  CircleNotch,
  Globe,
  HandPalm,
  WarningCircle,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  BROWSER_APP_TYPE_ID,
  focusBrowserContentApi,
  showBrowserContentWindow,
  takeOverBrowserApi,
} from '@/features/browser';
import * as workbenchHost from '@/shared/workbenchHost';
import type { BrowserToolDigestEntry } from '@/features/chat/components/agent-task/blocksDigest';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { isMobilePlatform } from '@/utils/platform';

function safeIsWorkbenchHostEnabled(): boolean {
  try {
    return typeof workbenchHost.isWorkbenchHostEnabled === 'function'
      ? workbenchHost.isWorkbenchHostEnabled()
      : true;
  } catch {
    return true;
  }
}

export interface BrowserStepMicroCardProps {
  /** 来自 `blocksDigest.browserActivity` 的摘要序列 */
  entries?: readonly BrowserToolDigestEntry[];
  /** 可选单步覆盖：当前意图描述 */
  intent?: string;
  /** 可选单步覆盖：当前操作域名 */
  domain?: string;
  /** 可选单步覆盖：总步数 */
  stepCount?: number;
  /** 可选单步覆盖：总耗时（毫秒） */
  durationMs?: number;
  /** 可选单步覆盖：运行状态 */
  status?: 'pending' | 'running' | 'success' | 'error';
  /** 可选：时间线分组展开状态 */
  isExpanded?: boolean;
  /** 可选：点击切换展开明细 */
  onToggleExpand?: () => void;
  /** 可选：无障碍关联展开面板 ID */
  contentId?: string;
  /** 可选覆盖：点击「接管」回调 */
  onTakeOver?: () => void | Promise<void>;
  className?: string;
}

function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

function extractHost(url?: string): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function resolveLatestHost(entries: readonly BrowserToolDigestEntry[]): string | null {
  for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
    const entry = entries[idx];
    if ('url' in entry && entry.url) {
      const host = extractHost(entry.url);
      if (host) return host;
    }
  }
  return null;
}

function resolveEntryIntent(
  entry: BrowserToolDigestEntry,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (entry.kind === 'browser_action') {
    if (entry.intent) return entry.intent;
    const toolLabel = t(`tools.${entry.toolName}`, { ns: 'mcp', defaultValue: '' });
    const host = extractHost(entry.url);
    if (toolLabel && toolLabel !== `tools.${entry.toolName}`) {
      return host ? `${toolLabel} · ${host}` : toolLabel;
    }
    return host ?? t('blocks.mcpTool.browserMicroCard.defaultIntent');
  }
  if (entry.kind === 'browser_screenshot') {
    const label = t('tools.browser_screenshot', { ns: 'mcp', defaultValue: '' });
    const host = extractHost(entry.url);
    return host && label ? `${label} · ${host}` : label || t('blocks.mcpTool.browserMicroCard.defaultIntent');
  }
  if (entry.kind === 'browser_extract_content') {
    const label = t('tools.browser_extract_content', { ns: 'mcp', defaultValue: '' });
    const target = entry.title || extractHost(entry.url);
    return target && label ? `${label} · ${target}` : label || t('blocks.mcpTool.browserMicroCard.defaultIntent');
  }
  if (entry.kind === 'browser_tabs') {
    return t('tools.browser_tabs', { ns: 'mcp', defaultValue: '' }) || t('blocks.mcpTool.browserMicroCard.defaultIntent');
  }
  return t('tools.browser_observe', { ns: 'mcp', defaultValue: '' }) || t('blocks.mcpTool.browserMicroCard.defaultIntent');
}

export const BrowserStepMicroCard: React.FC<BrowserStepMicroCardProps> = ({
  entries,
  intent,
  domain,
  stepCount,
  durationMs,
  status,
  isExpanded,
  onToggleExpand,
  contentId,
  onTakeOver,
  className,
}) => {
  const { t } = useTranslation(['chatV2', 'mcp']);
  const [takingOver, setTakingOver] = useState(false);
  const takeOverLockRef = useRef(false);

  const derived = useMemo(() => {
    const list = entries ?? [];
    const latest = list.length > 0 ? list[list.length - 1] : undefined;

    const totalSteps =
      stepCount
      ?? list.reduce((sum, entry) => {
        if (entry.kind === 'browser_action' && typeof entry.stepCount === 'number' && entry.stepCount > 0) {
          return sum + entry.stepCount;
        }
        return sum + 1;
      }, 0);

    const computedDuration =
      durationMs
      ?? list.reduce((sum, entry) => {
        if (
          entry.kind === 'browser_action'
          && typeof entry.startedAt === 'number'
          && typeof entry.endedAt === 'number'
          && entry.endedAt >= entry.startedAt
        ) {
          return sum + (entry.endedAt - entry.startedAt);
        }
        return sum;
      }, 0);

    const hasRunning = list.some((entry) => entry.status === 'running' || entry.status === 'pending');
    const hasError = !hasRunning && list.some((entry) => entry.status === 'error');
    const resolvedStatus: 'pending' | 'running' | 'success' | 'error' =
      status ?? (hasRunning ? 'running' : hasError ? 'error' : 'success');

    const resolvedIntent =
      intent
      ?? (latest
        ? resolveEntryIntent(latest, t)
        : t('blocks.mcpTool.browserMicroCard.defaultIntent'));

    const resolvedHost = domain ?? resolveLatestHost(list) ?? undefined;
    const showSeparateDomain = Boolean(resolvedHost && !resolvedIntent.includes(resolvedHost));

    return {
      totalSteps,
      durationText: computedDuration > 0 ? formatDurationMs(computedDuration) : '',
      resolvedStatus,
      resolvedIntent,
      resolvedHost,
      showSeparateDomain,
    };
  }, [domain, durationMs, entries, intent, status, stepCount, t]);

  const workbenchHostEnabled = safeIsWorkbenchHostEnabled();
  const canTakeOverInShell = Boolean(onTakeOver) || (!isMobilePlatform() && workbenchHostEnabled);

  const handleTakeOver = useCallback(async () => {
    if (takeOverLockRef.current || !canTakeOverInShell) return;
    takeOverLockRef.current = true;
    setTakingOver(true);
    try {
      if (onTakeOver) {
        await onTakeOver();
      } else {
        await takeOverBrowserApi();
        workbenchHost.launchWorkbenchApp({ typeId: BROWSER_APP_TYPE_ID, reason: 'api' });
        await Promise.allSettled([showBrowserContentWindow(), focusBrowserContentApi()]);
      }
    } catch (error: unknown) {
      showGlobalNotification(
        'error',
        t('blocks.mcpTool.browserMicroCard.takeOverFailed', {
          ns: 'chatV2',
          error: getErrorMessage(error),
        }),
      );
    } finally {
      takeOverLockRef.current = false;
      setTakingOver(false);
    }
  }, [canTakeOverInShell, onTakeOver, t]);

  if (!intent && (!entries || entries.length === 0)) {
    return null;
  }

  const isRunning = derived.resolvedStatus === 'running' || derived.resolvedStatus === 'pending';

  return (
    <div
      data-testid="browser-step-micro-card"
      className={cn(
        'flex min-w-0 items-center gap-2 rounded-lg border border-border/45 bg-muted/20 px-2.5 py-1.5 text-xs',
        className,
      )}
    >
      {onToggleExpand ? (
        <DsButton
          variant="ghost"
          size="sm"
          onClick={onToggleExpand}
          aria-expanded={isExpanded}
          aria-controls={contentId}
          data-testid="browser-micro-card-expand-trigger"
          className={cn(
            '!h-auto !min-h-0 min-w-0 flex-1 !justify-start !gap-2 !p-0 text-xs font-normal hover:!bg-transparent',
            coarseHitClassFor24,
          )}
        >
          <Globe size={14} className="shrink-0 text-muted-foreground" />
          {derived.showSeparateDomain && derived.resolvedHost && (
            <span
              data-testid="browser-micro-card-domain"
              className="shrink-0 max-w-[160px] truncate rounded bg-background/70 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
              title={derived.resolvedHost}
            >
              {derived.resolvedHost}
            </span>
          )}
          <span
            className="min-w-0 flex-1 truncate text-left text-foreground"
            title={derived.resolvedIntent}
          >
            {derived.resolvedIntent}
          </span>
          {derived.totalSteps > 0 && (
            <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">
              {t('blocks.mcpTool.browserMicroCard.stepsCount', {
                ns: 'chatV2',
                count: derived.totalSteps,
              })}
            </span>
          )}
          {derived.durationText && (
            <span className="shrink-0 font-mono tabular-nums text-2xs text-muted-foreground">
              {derived.durationText}
            </span>
          )}
          <CaretRight
            size={12}
            className={cn('shrink-0 text-muted-foreground transition-transform', isExpanded && 'rotate-90')}
            aria-hidden="true"
          />
        </DsButton>
      ) : (
        <>
          <Globe size={14} className="shrink-0 text-muted-foreground" />
          {derived.showSeparateDomain && derived.resolvedHost && (
            <span
              data-testid="browser-micro-card-domain"
              className="shrink-0 max-w-[160px] truncate rounded bg-background/70 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
              title={derived.resolvedHost}
            >
              {derived.resolvedHost}
            </span>
          )}
          <span
            className="min-w-0 flex-1 truncate text-foreground"
            title={derived.resolvedIntent}
          >
            {derived.resolvedIntent}
          </span>
          {derived.totalSteps > 0 && (
            <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">
              {t('blocks.mcpTool.browserMicroCard.stepsCount', {
                ns: 'chatV2',
                count: derived.totalSteps,
              })}
            </span>
          )}
          {derived.durationText && (
            <span className="shrink-0 font-mono tabular-nums text-2xs text-muted-foreground">
              {derived.durationText}
            </span>
          )}
        </>
      )}

      {isRunning && canTakeOverInShell ? (
        <DsButton
          variant="ghost"
          size="sm"
          disabled={takingOver}
          onClick={() => void handleTakeOver()}
          className="relative z-10 shrink-0 gap-1 border border-border/55 bg-background/80 px-2 text-xs text-foreground hover:bg-[var(--interactive-hover)]"
          data-testid="browser-micro-card-takeover-btn"
        >
          {takingOver ? (
            <CircleNotch size={12} className="shrink-0 animate-spin" />
          ) : (
            <HandPalm size={12} className="shrink-0" />
          )}
          <span>
            {takingOver
              ? t('blocks.mcpTool.browserMicroCard.takingOver', { ns: 'chatV2' })
              : t('blocks.mcpTool.browserMicroCard.takeOver', { ns: 'chatV2' })}
          </span>
        </DsButton>
      ) : isRunning ? (
        <CircleNotch
          size={14}
          className="shrink-0 animate-spin text-muted-foreground"
          aria-label={t('blocks.mcpTool.browserMicroCard.running', { ns: 'chatV2' })}
        />
      ) : derived.resolvedStatus === 'error' ? (
        <WarningCircle
          size={14}
          className="shrink-0 text-destructive"
          aria-label={t('blocks.mcpTool.browserMicroCard.failed', { ns: 'chatV2' })}
        />
      ) : (
        <CheckCircle
          size={14}
          className="shrink-0 text-success"
          aria-label={t('blocks.mcpTool.browserMicroCard.completed', { ns: 'chatV2' })}
        />
      )}
    </div>
  );
};

export default BrowserStepMicroCard;
