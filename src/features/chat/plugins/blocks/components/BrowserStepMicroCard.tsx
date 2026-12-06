/**
 * Chat V2 - 单行浏览器步骤微缩卡
 *
 * 接通 `blocksDigest.browserActivity` 或单个浏览器工具状态，
 * 在聊天流 / 任务条中以克制的单行状态条展示：
 * `Globe` 图标 + 中文意图 + 步数 + 耗时，执行中附单一「接管」按钮。
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle, CircleNotch, Globe, HandPalm, WarningCircle } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  BROWSER_APP_TYPE_ID,
  focusBrowserContentApi,
  showBrowserContentWindow,
  takeOverBrowserApi,
} from '@/features/browser';
import { launchWorkbenchApp } from '@/shared/workbenchHost';
import type { BrowserToolDigestEntry } from '@/features/chat/components/agent-task/blocksDigest';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';

export interface BrowserStepMicroCardProps {
  /** 来自 `blocksDigest.browserActivity` 的摘要序列 */
  entries?: readonly BrowserToolDigestEntry[];
  /** 可选单步覆盖：当前意图描述 */
  intent?: string;
  /** 可选单步覆盖：总步数 */
  stepCount?: number;
  /** 可选单步覆盖：总耗时（毫秒） */
  durationMs?: number;
  /** 可选单步覆盖：运行状态 */
  status?: 'pending' | 'running' | 'success' | 'error';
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
  stepCount,
  durationMs,
  status,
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
    const hasError = !hasRunning && latest?.status === 'error';
    const resolvedStatus: 'pending' | 'running' | 'success' | 'error' =
      status ?? (hasRunning ? 'running' : hasError ? 'error' : 'success');

    const resolvedIntent =
      intent
      ?? (latest
        ? resolveEntryIntent(latest, t)
        : t('blocks.mcpTool.browserMicroCard.defaultIntent'));

    return {
      totalSteps,
      durationText: computedDuration > 0 ? formatDurationMs(computedDuration) : '',
      resolvedStatus,
      resolvedIntent,
    };
  }, [durationMs, entries, intent, status, stepCount, t]);

  const handleTakeOver = useCallback(async () => {
    if (takeOverLockRef.current) return;
    takeOverLockRef.current = true;
    setTakingOver(true);
    try {
      if (onTakeOver) {
        await onTakeOver();
      } else {
        await takeOverBrowserApi();
        launchWorkbenchApp({ typeId: BROWSER_APP_TYPE_ID, reason: 'api' });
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
  }, [onTakeOver, t]);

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
      <Globe size={14} className="shrink-0 text-muted-foreground" />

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

      {isRunning ? (
        <DsButton
          variant="ghost"
          size="sm"
          disabled={takingOver}
          onClick={() => void handleTakeOver()}
          className="shrink-0 gap-1 border border-border/55 bg-background/80 px-2 text-xs text-foreground hover:bg-[var(--interactive-hover)]"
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
