/**
 * UserAgreementDialog - 首次启动用户协议弹窗
 *
 * 依据《生成式人工智能服务管理暂行办法》第9条，
 * 要求与用户签订服务协议，明确双方权利义务。
 *
 * 功能：
 * - 首次启动时展示用户协议 + 隐私政策摘要 + 内容使用规范
 * - 用户必须明确同意后方可使用
 * - 同意状态存入本地数据库
 *
 * 样式：纯简洁风格，不使用 shadcn Dialog
 */
import React, { useState, useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { CaretRight } from '@phosphor-icons/react';
import { Z_INDEX } from '@/config/zIndex';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import '../onboarding/startup-sheet.css';

// ============================================================================
// 常量与本地同意记录存取
// ============================================================================
export const USER_AGREEMENT_ACCEPTED_KEY = 'user_agreement_accepted';
export const USER_AGREEMENT_VERSION = '1.0.0';
export const LEGAL_CONSENT_STORAGE_KEY = 'deepstudent_legal_consent';

export interface LegalConsentRecord {
  version: string;
  acceptedAt: string;
}

export function readLegalConsentRecord(): LegalConsentRecord | null {
  try {
    const raw = localStorage.getItem(LEGAL_CONSENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LegalConsentRecord> | null;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.version === USER_AGREEMENT_VERSION &&
      typeof parsed.acceptedAt === 'string' &&
      !Number.isNaN(Date.parse(parsed.acceptedAt))
    ) {
      return {
        version: parsed.version,
        acceptedAt: parsed.acceptedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function persistLegalConsentRecord(now: Date = new Date()): LegalConsentRecord {
  const record: LegalConsentRecord = {
    version: USER_AGREEMENT_VERSION,
    acceptedAt: now.toISOString(),
  };
  try {
    localStorage.setItem(LEGAL_CONSENT_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Ignore storage write errors in restricted WebViews.
  }
  return record;
}

function formatSettingError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message) return record.message;
    if (typeof record.detail === 'string' && record.detail) return record.detail;
    if (typeof record.code === 'string' && record.code) return record.code;
    try {
      return JSON.stringify(error);
    } catch {
      return 'Unserializable error';
    }
  }
  return String(error);
}

function isNonTransientSettingError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const code =
      typeof record.code === 'string'
        ? record.code.toLowerCase()
        : typeof record.kind === 'string'
          ? record.kind.toLowerCase()
          : typeof record.error_type === 'string'
            ? record.error_type.toLowerCase()
            : '';
    if (
      code === 'configuration' ||
      code === 'permission' ||
      code === 'forbidden' ||
      code === 'unauthorized' ||
      code === 'validation' ||
      code === 'invalid_argument' ||
      code === 'unsupported'
    ) {
      return true;
    }
    const status = typeof record.status === 'number' ? record.status : undefined;
    if (status === 400 || status === 401 || status === 403 || status === 404 || status === 422) {
      return true;
    }
  }
  const msg = formatSettingError(error);
  return /白名单|allowlist|forbidden|unauthorized|内部凭据|configuration|disallowed|禁止访问|拒绝通过通用设置/i.test(
    msg,
  );
}

// ============================================================================
// Hook: useUserAgreement
// ============================================================================
export function useUserAgreement() {
  const [needsAgreement, setNeedsAgreement] = useState<boolean | null>(null);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const pendingTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    const timers = pendingTimersRef.current;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const waitCancellable = useCallback((ms: number): Promise<void> => {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingTimersRef.current.delete(timer);
        resolve();
      }, ms);
      pendingTimersRef.current.add(timer);
    });
  }, []);

  const checkAgreement = useCallback(async () => {
    const myGen = ++generationRef.current;
    const isStale = () => !mountedRef.current || generationRef.current !== myGen;

    // 时序修复：版本更新时数据库可能正在执行迁移，get_setting 可能暂时失败。
    // 如果首次检查因瞬态错误失败，进行重试而非直接判定为"需要同意"；
    // 若为明确的配置/白名单/权限拒绝，则立即停止重试避免无意义阻塞启动。
    const tryCheck = async (): Promise<
      { status: 'agreed' } | { status: 'not_agreed' } | { status: 'transient_error'; error: unknown } | { status: 'fatal_error'; error: unknown }
    > => {
      try {
        const accepted = (await invoke('get_setting', {
          key: USER_AGREEMENT_ACCEPTED_KEY,
        })) as string | null;
        return { status: accepted === USER_AGREEMENT_VERSION ? 'agreed' : 'not_agreed' };
      } catch (error) {
        return {
          status: isNonTransientSettingError(error) ? 'fatal_error' : 'transient_error',
          error,
        };
      }
    };

    const firstResult = await tryCheck();
    if (isStale()) return;
    if (firstResult.status === 'agreed') {
      setNeedsAgreement(false);
      return;
    }
    if (firstResult.status === 'not_agreed') {
      setNeedsAgreement(true);
      return;
    }
    if (firstResult.status === 'fatal_error') {
      console.warn(
        '[Legal] Non-transient error checking user agreement; skipping retries:',
        formatSettingError(firstResult.error),
      );
      setNeedsAgreement(readLegalConsentRecord() === null);
      return;
    }

    // 首次检查遇到瞬态错误（数据库可能正在迁移），后台重试
    console.warn(
      '[Legal] User agreement check failed; database may be migrating, retrying:',
      formatSettingError(firstResult.error),
    );
    const retryDelays = [500, 1000, 2000, 3000, 5000];
    for (const delay of retryDelays) {
      await waitCancellable(delay);
      if (isStale()) return;
      const result = await tryCheck();
      if (isStale()) return;
      if (result.status === 'agreed') {
        console.log('[Legal] Retry succeeded: user has already accepted the agreement');
        setNeedsAgreement(false);
        return;
      }
      if (result.status === 'not_agreed') {
        setNeedsAgreement(true);
        return;
      }
      if (result.status === 'fatal_error') {
        console.warn(
          '[Legal] Non-transient error during agreement retry; stopping retries:',
          formatSettingError(result.error),
        );
        setNeedsAgreement(readLegalConsentRecord() === null);
        return;
      }
    }

    // 所有重试均失败：优先尊重本地已落盘的同版本同意记录，避免瞬态故障误拦已同意用户
    const hasLocalConsent = readLegalConsentRecord() !== null;
    console.error(
      '[Legal] All retries failed; falling back to local consent record:',
      hasLocalConsent ? 'accepted' : 'required',
    );
    if (!isStale()) {
      setNeedsAgreement(!hasLocalConsent);
    }
  }, [waitCancellable]);

  const acceptAgreement = useCallback(async () => {
    const myGen = ++generationRef.current;
    const isStale = () => !mountedRef.current || generationRef.current !== myGen;
    persistLegalConsentRecord();
    try {
      await invoke('save_setting', {
        key: USER_AGREEMENT_ACCEPTED_KEY,
        value: USER_AGREEMENT_VERSION,
      });
      if (!isStale()) setNeedsAgreement(false);
    } catch (err) {
      if (isNonTransientSettingError(err)) {
        console.warn(
          '[Legal] Non-transient error persisting agreement acceptance:',
          formatSettingError(err),
        );
        if (!isStale()) setNeedsAgreement(false);
        return;
      }
      // 瞬态保存失败：尝试重试一次
      try {
        await waitCancellable(500);
        if (isStale()) return;
        await invoke('save_setting', {
          key: USER_AGREEMENT_ACCEPTED_KEY,
          value: USER_AGREEMENT_VERSION,
        });
        if (!isStale()) setNeedsAgreement(false);
      } catch (retryErr) {
        // 重试仍失败：允许继续使用，但提示用户下次启动可能再次显示
        console.warn(
          '[Legal] Failed to persist agreement acceptance; dialog may show again on next launch:',
          formatSettingError(retryErr),
        );
        if (!isStale()) setNeedsAgreement(false);
      }
    }
  }, [waitCancellable]);

  return { needsAgreement, checkAgreement, acceptAgreement };
}

// ============================================================================
// 简洁风格 Toggle 块组件
// ============================================================================
interface ToggleBlockProps {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}

const ToggleBlock: React.FC<ToggleBlockProps> = ({
  title,
  defaultOpen = false,
  children,
}) => {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  return (
    <div className="select-none">
      {/* Toggle 触发行 —— 简洁风格：无边框，hover 浅色背景 */}
      <DsButton variant="ghost" size="sm" onClick={() => setIsOpen(!isOpen)} className={cn('!w-full !justify-start !px-2 !py-1.5 !h-auto -mx-2 !rounded-[4px] !text-left', 'text-[14px] font-medium text-foreground/90', 'hover:bg-foreground/[0.04] active:bg-foreground/[0.06]')}>
        {/* 展开箭头 —— 简洁 三角形风格 */}
        <CaretRight
          className={cn(
            'h-[18px] w-[18px] text-foreground/40 flex-shrink-0',
            'transition-transform duration-150 ease-out',
            isOpen && 'rotate-90'
          )}
          weight="regular"
/>
        <span className="flex-1 min-w-0 truncate py-0.5 leading-normal">{title}</span>
      </DsButton>

      {/* 展开内容 —— 带左侧缩进，模拟 简洁 toggle 嵌套 */}
      {isOpen && (
        <div className="pl-[30px] pr-1 pb-1 pt-0.5">
          <div className="text-[13px] text-foreground/70 leading-[1.65] space-y-2">
            {children}
          </div>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// 主组件
// ============================================================================
interface UserAgreementDialogProps {
  onAccept: () => void;
  /** 预览模式：允许关闭弹窗，不要求同意 */
  preview?: boolean;
  /** 预览模式下控制弹窗显隐 */
  open?: boolean;
  /** 预览模式下关闭回调 */
  onClose?: () => void;
}

export const UserAgreementDialog: React.FC<UserAgreementDialogProps> = ({
  onAccept,
  preview,
  open,
  onClose,
}) => {
  const { t, i18n } = useTranslation('common');
  const alternateLanguage = i18n?.language?.startsWith('zh') ? 'en-US' : 'zh-CN';
  const [consentChecked, setConsentChecked] = useState<boolean>(() => readLegalConsentRecord() !== null);

  const isVisible = preview ? (open ?? false) : true;

  // 退场动画延迟卸载：先播放 200ms 退场动画，再真正卸载
  // 强制首次同意模式必须首帧可见；只有可关闭的预览模式需要延迟挂载。
  const [shouldRender, setShouldRender] = useState(isVisible);
  const panelRef = useFocusTrap<HTMLDivElement>(shouldRender);
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);

  const updateScrollCue = useCallback(() => {
    const el = bodyScrollRef.current;
    if (!el) return;
    setHasMoreBelow(el.scrollHeight - el.clientHeight - el.scrollTop > 4);
  }, []);

  useEffect(() => {
    if (!shouldRender) return;
    updateScrollCue();
    const el = bodyScrollRef.current;
    const ro =
      typeof ResizeObserver !== 'undefined' && el
        ? new ResizeObserver(() => updateScrollCue())
        : null;
    if (ro && el) {
      ro.observe(el);
      if (el.firstElementChild) {
        ro.observe(el.firstElementChild);
      }
    }
    return () => {
      ro?.disconnect();
    };
  }, [shouldRender, updateScrollCue]);

  // 动画状态
  const [mounted, setMounted] = useState(isVisible && !preview);
  useEffect(() => {
    if (isVisible) {
      setShouldRender(true);
      if (!preview) {
        setMounted(true);
        return;
      }
      // 后台或尚未激活的桌面 WebView 可能暂停 rAF。保留下一帧入场动画，
      // 同时用定时器保证预览弹窗不会永久停留在 opacity-0。
      const frameId = requestAnimationFrame(() => setMounted(true));
      const fallbackTimer = window.setTimeout(() => setMounted(true), 100);
      return () => {
        cancelAnimationFrame(frameId);
        window.clearTimeout(fallbackTimer);
      };
    } else {
      setMounted(false);
      const timer = setTimeout(() => setShouldRender(false), 200);
      return () => clearTimeout(timer);
    }
  }, [isVisible, preview]);

  // ESC 关闭（仅预览模式）
  useEffect(() => {
    if (!preview || !shouldRender) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose?.();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [preview, shouldRender, onClose]);

  // ★ 2026-07-08（移动端审计 D-9）：Android 返回键接入。
  // 预览模式：返回键关闭弹窗（与 Esc 同语义）。
  // 首启强制同意模式刻意不注册：返回键落到底层导航兜底
  // （首启无历史 → 应用退到后台），符合 Android 同意页惯例。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!preview || !shouldRender) return;
    return registerBackHandler(() => {
      onCloseRef.current?.();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [preview, shouldRender]);

  // 锁定 body 滚动，防止弹窗打开时页面背后可滚动
  useEffect(() => {
    if (!shouldRender) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [shouldRender]);

  if (!shouldRender) return null;

  const handleOverlayClick = (e: React.MouseEvent) => {
    if (preview && e.target === e.currentTarget) {
      onClose?.();
    }
  };

  const dialog = (
    <div
      className={cn(
        'fixed inset-0 flex items-center justify-center p-3 sm:p-4',
        'transition-opacity duration-200 ease-out',
        mounted ? 'opacity-100' : 'opacity-0',
      )}
      style={{
        zIndex: Z_INDEX.modal,
        // Portal 到 body：--mobile-safe-area-*（app-shell 作用域）不可见，
        // 必须走 :root 级 --android-safe-area-* 链（对齐 command-palette.css 注释）
        paddingTop: 'calc(0.5rem + var(--android-safe-area-top, env(safe-area-inset-top, 0px)))',
        paddingBottom: 'calc(0.5rem + var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px)))',
        paddingLeft: 'calc(0.75rem + var(--android-safe-area-left, env(safe-area-inset-left, 0px)))',
        paddingRight: 'calc(0.75rem + var(--android-safe-area-right, env(safe-area-inset-right, 0px)))',
      }}
      onClick={handleOverlayClick}
    >
      {/* 遮罩层 —— 极简，无 blur；pointer-events-none 让点击穿透到外层处理 preview 关闭 */}
      <div
        className={cn(
          'pointer-events-none absolute inset-0 bg-foreground/25',
          'transition-opacity duration-200',
          mounted ? 'opacity-100' : 'opacity-0',
        )}
/>

      {/* 面板 */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-agreement-title"
        data-startup-consent={preview ? undefined : ''}
        tabIndex={-1}
        className={cn(
          'startup-sheet relative flex w-full max-w-[520px] flex-col overflow-hidden outline-none',
          'max-h-[calc(100dvh_-_1rem_-_var(--android-safe-area-top,env(safe-area-inset-top,0px))_-_var(--android-safe-area-bottom,env(safe-area-inset-bottom,0px)))]',
          'sm:max-h-[min(80dvh,calc(100dvh_-_1.5rem_-_var(--android-safe-area-top,env(safe-area-inset-top,0px))_-_var(--android-safe-area-bottom,env(safe-area-inset-bottom,0px))))]',
          'bg-background',
          // 简洁风格：极其干净的阴影，几乎无边框
          'rounded-lg',
          'shadow-[0_0_0_1px_rgba(0,0,0,0.04),0_8px_24px_rgba(0,0,0,0.12),0_2px_8px_rgba(0,0,0,0.08)]',
          'dark:shadow-[0_0_0_1px_rgba(255,255,255,0.06),0_8px_24px_rgba(0,0,0,0.4),0_2px_8px_rgba(0,0,0,0.3)]',
          // 入场动画
          'transition-all duration-200 ease-out',
          mounted
            ? 'opacity-100 scale-100 translate-y-0'
            : 'opacity-0 scale-[0.97] translate-y-2',
        )}
      >
        {/* 标题与条款共用阅读区，横屏大字时仍给正文和同意选项各自留出空间。 */}
        <div className="startup-sheet-content relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          ref={bodyScrollRef}
          onScroll={updateScrollCue}
          data-testid="user-agreement-scroll-body"
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pt-3.5 pb-3 sm:pt-6 sm:pb-4 scroll-area--native sm:px-6 [@media(max-height:480px)]:pt-2"
          onWheel={(e) => e.stopPropagation()}
        >
          <div className="space-y-0.5">
            <header className="mb-3 border-b border-foreground/[0.06] pb-2.5 sm:mb-4 sm:pb-4 [@media(max-height:480px)]:mb-1 [@media(max-height:480px)]:pb-1">
              <div className="flex flex-wrap items-center justify-between gap-x-2">
                <h1 id="user-agreement-title" className="text-lg font-semibold text-foreground leading-tight tracking-[-0.01em] sm:text-[20px]">
                  {t('legal.userAgreement.welcomeTitle')}
                </h1>
                {!preview && (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    lang={alternateLanguage}
                    className="min-h-11 px-1 text-ui text-primary"
                    onClick={() => {
                      void i18n.changeLanguage(alternateLanguage);
                      void invoke('save_setting', { key: 'language', value: alternateLanguage }).catch(() => {});
                    }}
                  >
                    {t(alternateLanguage === 'zh-CN' ? 'welcome_onboarding.lang_zh' : 'welcome_onboarding.lang_en')}
                  </DsButton>
                )}
              </div>
              <p className="mt-1.5 text-[13px] text-foreground/50 leading-relaxed">
                {t('legal.userAgreement.welcomeDesc')}
              </p>
            </header>
            {/* 用户协议 */}
            <ToggleBlock
              title={t('legal.userAgreement.agreementTitle')}
              defaultOpen={true}
            >
              <p>{t('legal.userAgreement.agreementContent.intro')}</p>

              <div className="space-y-3 mt-2">
                <AgreementItem
                  title={t('legal.userAgreement.agreementContent.aiFeatures')}
                  content={t('legal.userAgreement.agreementContent.aiFeaturesDesc')}
/>
                <AgreementItem
                  title={t('legal.userAgreement.agreementContent.dataProcessing')}
                  content={t('legal.userAgreement.agreementContent.dataProcessingDesc')}
/>
                <AgreementItem
                  title={t('legal.userAgreement.agreementContent.userRights')}
                  content={t('legal.userAgreement.agreementContent.userRightsDesc')}
/>
                <AgreementItem
                  title={t('legal.userAgreement.agreementContent.intellectualProperty')}
                  content={t('legal.userAgreement.agreementContent.intellectualPropertyDesc')}
/>
                <AgreementItem
                  title={t('legal.userAgreement.agreementContent.crossBorderData')}
                  content={t('legal.userAgreement.agreementContent.crossBorderDataDesc')}
/>
              </div>
            </ToggleBlock>

            {/* 隐私政策 */}
            <ToggleBlock
              title={t('legal.userAgreement.privacyTitle')}
            >
              <p>{t('legal.privacyPolicy.sections.overview.content')}</p>

              <div className="space-y-2 mt-2">
                <PolicyItem
                  title={t('legal.privacyPolicy.sections.localStorage.title')}
                  content={t('legal.privacyPolicy.sections.localStorage.content')}
/>
                <PolicyItem
                  title={t('legal.privacyPolicy.sections.llmApi.title')}
                  content={t('legal.privacyPolicy.sections.llmApi.content')}
/>
                <PolicyItem
                  title={t('legal.privacyPolicy.sections.errorReporting.title')}
                  content={t('legal.privacyPolicy.sections.errorReporting.content')}
/>
                <PolicyItem
                  title={t('legal.privacyPolicy.sections.noTracking.title')}
                  content={t('legal.privacyPolicy.sections.noTracking.content')}
/>
              </div>
            </ToggleBlock>

            {/* 内容使用规范 */}
            <ToggleBlock
              title={t('legal.userAgreement.contentSafetyTitle')}
            >
              <p>{t('legal.userAgreement.contentSafety.intro')}</p>
              <ul className="mt-2 space-y-0.5">
                {[1, 2, 3, 4, 5, 6, 7].map(i => (
                  <li key={i} className="flex items-start gap-1.5">
                    <span className="mt-[7px] h-1 w-1 rounded-full bg-foreground/30 flex-shrink-0" />
                    <span>{t(`legal.userAgreement.contentSafety.rule${i}`)}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-warning font-medium">
                {t('legal.userAgreement.contentSafety.note')}
              </p>
            </ToggleBlock>
          </div>
        </div>
        {hasMoreBelow && (
          <div
            aria-hidden="true"
            data-testid="user-agreement-scroll-cue"
            className="pointer-events-none absolute inset-x-0 bottom-0 flex h-7 items-end justify-center bg-gradient-to-t from-background via-background/85 to-transparent pb-0.5 text-foreground/45"
          >
            <CaretRight size={13} weight="bold" className="rotate-90" />
          </div>
        )}
        </div>

        {/* 分隔线 */}
        <div className="mx-4 h-px bg-foreground/[0.06] sm:mx-6" />

        {/* 底部操作栏 */}
        <div className="max-h-[62%] flex-shrink-0 overflow-y-auto overscroll-contain px-4 py-2.5 sm:px-6 sm:py-3.5 [@media(max-height:480px)]:py-1.5">
          {preview ? (
            <DsButton
              variant="default"
              size="lg"
              className="w-full justify-center text-[13px] font-medium"
              onClick={onClose}
            >
              {t('common:close')}
            </DsButton>
          ) : (
            <div className="space-y-2 sm:space-y-3 [@media(max-height:480px)]:space-y-1.5">
              <label className="flex cursor-pointer items-start gap-2.5 select-none text-[12px] leading-relaxed text-foreground/80">
                <input
                  type="checkbox"
                  data-testid="user-agreement-consent-checkbox"
                  checked={consentChecked}
                  onChange={(e) => setConsentChecked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-border accent-primary cursor-pointer"
                />
                <span>{t('legal.userAgreement.explicitConsentLabel')}</span>
              </label>
              <DsButton
                variant="primary"
                size="lg"
                data-testid="user-agreement-agree-continue"
                disabled={!consentChecked}
                className="w-full justify-center !border-primary !bg-primary !text-primary-foreground hover:!bg-primary/90 hover:!text-primary-foreground disabled:!opacity-50 text-[13px] font-medium"
                onClick={() => {
                  if (!consentChecked) return;
                  persistLegalConsentRecord();
                  onAccept();
                }}
              >
                {t('legal.userAgreement.agreeAndContinueCta')}
              </DsButton>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
};

// ============================================================================
// 子组件：协议条目
// ============================================================================
const AgreementItem: React.FC<{ title: string; content: string }> = ({ title, content }) => (
  <div>
    <h4 className="text-[13px] font-medium text-foreground/85">{title}</h4>
    <p className="mt-0.5 text-foreground/55">{content}</p>
  </div>
);

// ============================================================================
// 子组件：隐私政策条目
// ============================================================================
const PolicyItem: React.FC<{
  title: string;
  content: string;
}> = ({ title, content }) => (
  <div className="min-w-0">
    <p className="text-xs font-medium text-foreground/80">{title}</p>
    <p className="text-xs text-muted-foreground leading-[1.5]">{content}</p>
  </div>
);

export default UserAgreementDialog;
