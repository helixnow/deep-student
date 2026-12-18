import React, { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { BellSlash, CaretRight, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { cn } from '@/utils/cn';
import { ThreadContentShell } from './ThreadContentShell';

export type MobileEmptyBadgeSnoozeScope = 'today' | 'week';

export interface MobileEmptyBadgeSnoozeRecord {
  scope: MobileEmptyBadgeSnoozeScope;
  until: number;
}

export const MOBILE_EMPTY_BADGE_SNOOZE_KEY = 'chat.mobileEmptyBadgeSnooze';

const snoozeListeners = new Set<() => void>();
let cachedRawSnooze: string | null | undefined;
let cachedParsedSnooze: MobileEmptyBadgeSnoozeRecord | null = null;

function notifySnoozeListeners(): void {
  for (const listener of snoozeListeners) {
    listener();
  }
}

/**
 * 计算提示入口静默截止时间戳（本地时区）：
 * - `today`：次日 00:00:00（当天不再显示）
 * - `week`：下周一 00:00:00（本周不再显示，按周一至周日自然周计算）
 */
export function computeMobileEmptyBadgeSnoozeUntil(
  scope: MobileEmptyBadgeSnoozeScope,
  now: Date = new Date()
): number {
  if (scope === 'today') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0).getTime();
  }
  const dayOfWeek = now.getDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const daysUntilNextMonday = dayOfWeek === 0 ? 1 : 8 - dayOfWeek;
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + daysUntilNextMonday,
    0,
    0,
    0,
    0
  ).getTime();
}

function readBadgeSnoozeSnapshot(): MobileEmptyBadgeSnoozeRecord | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(MOBILE_EMPTY_BADGE_SNOOZE_KEY);
  } catch {
    return null;
  }

  if (raw === cachedRawSnooze) {
    if (cachedParsedSnooze && cachedParsedSnooze.until <= Date.now()) {
      clearMobileEmptyBadgeSnooze(false);
      return null;
    }
    return cachedParsedSnooze;
  }

  cachedRawSnooze = raw;
  if (!raw) {
    cachedParsedSnooze = null;
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<MobileEmptyBadgeSnoozeRecord>;
    if (
      (parsed.scope === 'today' || parsed.scope === 'week') &&
      typeof parsed.until === 'number' &&
      Number.isFinite(parsed.until) &&
      parsed.until > Date.now()
    ) {
      cachedParsedSnooze = { scope: parsed.scope, until: parsed.until };
      return cachedParsedSnooze;
    }
  } catch {
    /* 损坏的本地存储值直接忽略并清理 */
  }

  clearMobileEmptyBadgeSnooze(false);
  return null;
}

function subscribeBadgeSnooze(listener: () => void): () => void {
  snoozeListeners.add(listener);
  return () => {
    snoozeListeners.delete(listener);
  };
}

export function snoozeMobileEmptyBadge(
  scope: MobileEmptyBadgeSnoozeScope,
  now: Date = new Date()
): MobileEmptyBadgeSnoozeRecord {
  const record: MobileEmptyBadgeSnoozeRecord = {
    scope,
    until: computeMobileEmptyBadgeSnoozeUntil(scope, now),
  };
  const serialized = JSON.stringify(record);
  cachedRawSnooze = serialized;
  cachedParsedSnooze = record;
  try {
    localStorage.setItem(MOBILE_EMPTY_BADGE_SNOOZE_KEY, serialized);
  } catch {
    /* 隐私模式或写入受限时仍保留当前会话内存态 */
  }
  notifySnoozeListeners();
  return record;
}

export function clearMobileEmptyBadgeSnooze(shouldNotify = true): void {
  cachedRawSnooze = null;
  cachedParsedSnooze = null;
  try {
    localStorage.removeItem(MOBILE_EMPTY_BADGE_SNOOZE_KEY);
  } catch {
    /* 忽略清理异常 */
  }
  if (shouldNotify) {
    notifySnoozeListeners();
  }
}

export interface MobileEmptyStateToggleProps {
  title: React.ReactNode;
  brandIcon: React.ReactNode;
  renderCard: () => React.ReactNode;
  /** 当存在今日到期任务时，副标题动作链接采用轻主色强调提示 */
  hasAccent?: boolean;
  /** 会话切换时自动收起，恢复默认安静的空态欢迎语 */
  resetKey?: string | null;
  className?: string;
  contentClassName?: string;
  titleId?: string;
  actions?: React.ReactNode;
}

const EASE_OUT_QUART = [0.22, 1, 0.36, 1] as const;

/**
 * 移动端空会话交互式欢迎舞台：
 * - 默认居中展示干净的品牌标志、欢迎语与轻量副标题动作链接（无悬浮问号角标）；
 * - 点击副标题动作链接或品牌标志后，欢迎语平滑切换为今日冲刺 / 复习卡片；
 * - 展开卡片后可选择「当天不显示」或「本周不显示」提示链接：选择后自动收起并隐藏收起态入口链接，
 *   静默期间主动点击品牌标志仍可打开卡片并随时恢复入口。
 */
export const MobileEmptyStateToggle: React.FC<MobileEmptyStateToggleProps> = ({
  title,
  brandIcon,
  renderCard,
  hasAccent = false,
  resetKey,
  className,
  contentClassName,
  titleId,
  actions,
}) => {
  const { t } = useTranslation('chatV2');
  const prefersReducedMotion = useReducedMotion();
  const [showCard, setShowCard] = useState(false);
  const activeSnooze = useSyncExternalStore(
    subscribeBadgeSnooze,
    readBadgeSnoozeSnapshot,
    () => null
  );
  const generatedTitleId = useId();
  const headingId = titleId ?? generatedTitleId;

  useEffect(() => {
    setShowCard(false);
  }, [resetKey]);

  // 跨天或跨周回到页面时刷新一次过期检查，让入口链接自动恢复
  useEventRegistry(
    activeSnooze
      ? [
          {
            target: 'document',
            type: 'visibilitychange',
            listener: () => {
              if (document.visibilityState === 'visible' && activeSnooze.until <= Date.now()) {
                clearMobileEmptyBadgeSnooze();
              }
            },
          },
        ]
      : [],
    [activeSnooze]
  );

  const handleSnooze = (scope: MobileEmptyBadgeSnoozeScope) => {
    snoozeMobileEmptyBadge(scope);
    setShowCard(false);
  };

  const handleRestoreBadge = () => {
    clearMobileEmptyBadgeSnooze();
  };

  const showSubtitleLink = !showCard && activeSnooze === null;

  const layoutTransition = prefersReducedMotion
    ? { duration: 0.01 }
    : { type: 'spring' as const, stiffness: 420, damping: 32, mass: 0.85 };

  const badgeTransition = prefersReducedMotion
    ? { duration: 0.01 }
    : { duration: 0.16, ease: EASE_OUT_QUART };

  return (
    <ThreadContentShell className={cn('flex min-h-full items-center', className)}>
      <section
        data-slot="thread-empty-state"
        aria-labelledby={headingId}
        className={cn(
          'flex w-full flex-col items-center justify-center gap-3.5 text-center',
          contentClassName
        )}
      >
        {/* 展开卡片时保留读屏标题，确保 section 的 aria-labelledby 始终有效 */}
        {showCard ? (
          <h2 id={headingId} className="sr-only">
            {title}
          </h2>
        ) : null}

        <motion.div
          layout="position"
          transition={layoutTransition}
          whileTap={prefersReducedMotion ? undefined : { scale: 0.94 }}
        >
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            data-slot="thread-empty-brand"
            data-testid="mobile-empty-logo-toggle"
            aria-expanded={showCard}
            aria-label={
              showCard
                ? t('messageList.empty.hideTodayCard')
                : t('messageList.empty.showTodayCard')
            }
            onClick={() => setShowCard((prev) => !prev)}
            className={cn(
              'relative !h-12 !w-12 rounded-2xl border transition-[background-color,border-color,box-shadow] duration-200',
              showCard
                ? 'border-primary/25 bg-primary/[0.07] text-foreground shadow-[var(--shadow-shell-soft)]'
                : 'border-transparent bg-transparent text-muted-foreground/80 hover:bg-[var(--interactive-hover)] hover:text-foreground'
            )}
          >
            <span
              className={cn(
                'flex items-center justify-center transition-transform duration-200',
                showCard && 'scale-95'
              )}
            >
              {brandIcon}
            </span>

            <AnimatePresence initial={false}>
              {showCard ? (
                <motion.span
                  key="close-indicator"
                  aria-hidden="true"
                  initial={prefersReducedMotion ? false : { opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  transition={badgeTransition}
                  className="pointer-events-none absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full border border-border/60 bg-background text-muted-foreground"
                >
                  <X size={10} weight="bold" />
                </motion.span>
              ) : null}
            </AnimatePresence>
          </DsButton>
        </motion.div>

        <div className="relative w-full">
          <AnimatePresence mode="popLayout" initial={false}>
            {showCard ? (
              <motion.div
                key="today-card"
                layout="position"
                initial={prefersReducedMotion ? false : { opacity: 0, y: 10, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={
                  prefersReducedMotion
                    ? { opacity: 0 }
                    : {
                        opacity: 0,
                        y: -8,
                        scale: 0.96,
                        transition: { duration: 0.16, ease: EASE_OUT_QUART },
                      }
                }
                transition={
                  prefersReducedMotion
                    ? { duration: 0.01 }
                    : { type: 'spring', stiffness: 400, damping: 30, mass: 0.85 }
                }
                className="w-full text-left"
              >
                {renderCard()}

                <div
                  data-testid="mobile-empty-badge-snooze-bar"
                  className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5 text-xs text-muted-foreground"
                >
                  <span className="inline-flex items-center gap-1 text-muted-foreground/80">
                    <BellSlash size={12} aria-hidden="true" />
                    {activeSnooze
                      ? activeSnooze.scope === 'week'
                        ? t('messageList.empty.badgeSnoozedWeek')
                        : t('messageList.empty.badgeSnoozedToday')
                      : t('messageList.empty.badgeSnoozeLabel')}
                  </span>
                  {activeSnooze ? (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      data-testid="mobile-empty-snooze-restore"
                      onClick={handleRestoreBadge}
                      className="h-7 rounded-full border border-border/60 bg-background/50 px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                    >
                      {t('messageList.empty.badgeSnoozeRestore')}
                    </DsButton>
                  ) : (
                    <>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        data-testid="mobile-empty-snooze-today"
                        onClick={() => handleSnooze('today')}
                        className="h-7 rounded-full border border-border/60 bg-background/50 px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                      >
                        {t('messageList.empty.badgeSnoozeToday')}
                      </DsButton>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        data-testid="mobile-empty-snooze-week"
                        onClick={() => handleSnooze('week')}
                        className="h-7 rounded-full border border-border/60 bg-background/50 px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                      >
                        {t('messageList.empty.badgeSnoozeWeek')}
                      </DsButton>
                    </>
                  )}
                </div>
              </motion.div>
            ) : (
              <motion.div
                key="welcome"
                data-slot="thread-empty-welcome"
                layout="position"
                initial={prefersReducedMotion ? false : { opacity: 0, y: -8, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.96 }}
                transition={
                  prefersReducedMotion
                    ? { duration: 0.01 }
                    : { duration: 0.22, ease: EASE_OUT_QUART }
                }
                className="flex w-full flex-col items-center gap-2"
              >
                <h2
                  id={headingId}
                  data-slot="thread-empty-primary-action"
                  className="text-balance text-2xl font-medium text-foreground"
                >
                  {title}
                </h2>
                {showSubtitleLink ? (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    data-testid="mobile-empty-subtitle-action"
                    onClick={() => setShowCard(true)}
                    className={cn(
                      'h-7 gap-1 rounded-full px-2.5 text-xs font-normal transition-colors',
                      hasAccent
                        ? 'text-primary/85 hover:bg-primary/[0.08] hover:text-primary'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <span>{t('messageList.empty.showTodayCard')}</span>
                    <CaretRight size={12} weight="bold" aria-hidden="true" />
                  </DsButton>
                ) : null}
                {actions}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </section>
    </ThreadContentShell>
  );
};
