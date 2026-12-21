/**
 * WelcomeOnboardingDialog - 首次启动欢迎引导
 *
 * 触发时机：用户协议同意之后（同一会话或后续启动），且尚未完成引导。
 * 目标：把"空白首屏"变成一个有方向的起点——
 *   1. 选择界面语言（中/英）
 *   2. 30 秒了解三大核心能力
 *   3. 一键跳转到"模型服务"设置页完成 AI 接入（支持 SiliconFlow 一键配置）
 *
 * 已有配置和学习记录的老用户会被静默跳过。新工作区可以先用本地功能。
 * 完成状态存 localStorage（onboarding_completed_flows，随备份同步）。
 *
 * 样式：纯简洁风格，与 UserAgreementDialog 保持一致。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Books, ChatCircleText, Cards, CaretDown, Check, CheckCircle } from '@phosphor-icons/react';

import { cn } from '@/utils/cn';
import { normalizeSupportedLanguage, type SupportedLanguage } from '@/types/i18n';
import { useInputViewport } from '@/hooks/useInputViewport';
import { isMobilePlatform } from '@/utils/platform';
import './startup-sheet.css';
import { DsButton } from '@/components/ui/DsButton';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Z_INDEX } from '@/config/zIndex';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import './WelcomeOnboardingDialog.css';
import { getTabbableElements } from '@/hooks/useFocusTrap';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import {
  readLegalConsentRecord,
  type LegalConsentRecord,
} from '@/components/legal/UserAgreementDialog';
import { OnboardingLegalDialog, type OnboardingLegalTab } from './OnboardingLegalDialog';
import { QuickByokProvisionerCard } from './byok';
import { readWelcomeModelStatus } from './welcomeModelStatus';

// ============================================================================
// 完成状态存取
// ============================================================================
const WELCOME_FLOW_ID = 'welcome-v1';
const FLOWS_KEY = 'onboarding_completed_flows';
const LEGACY_SKIP_KEY = 'onboarding_skipped';

function readCompletedFlows(): string[] {
  try {
    const raw = localStorage.getItem(FLOWS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function markWelcomeFlowDone(): void {
  try {
    const flows = readCompletedFlows();
    if (!flows.includes(WELCOME_FLOW_ID)) {
      flows.push(WELCOME_FLOW_ID);
    }
    localStorage.setItem(FLOWS_KEY, JSON.stringify(flows));
  } catch {
    // localStorage 不可用时静默失败：最坏情况是下次启动再展示一次
  }
}

// ============================================================================
// 预配置模型状态共享（供不透传新 props 的宿主壳自动展示 AI Ready 引导）
// ============================================================================
type WelcomeCheck =
  | { status: 'empty' }
  | { status: 'ready'; modelLabel: string }
  | { status: 'retrying' }
  | { status: 'error'; retry: () => void };

// AppShellChrome 只转交 dismiss。让检测结果与所属引导绑定，避免重挂载时读到另一轮的模型。
let welcomeChecks = new WeakMap<() => void, WelcomeCheck>();

export function resetWelcomeOnboardingRuntimeState(): void {
  welcomeChecks = new WeakMap();
}

function hasCompletedWelcome(): boolean {
  if (readCompletedFlows().includes(WELCOME_FLOW_ID)) return true;
  try {
    return localStorage.getItem(LEGACY_SKIP_KEY) === 'true';
  } catch {
    return false;
  }
}

/** @param agreementReady 用户协议已同意（needsAgreement === false） */
export function useWelcomeOnboarding(agreementReady: boolean) {
  const [check, setCheck] = useState<WelcomeCheck | null>(null);
  const request = useRef(0);

  const dismiss = useCallback(() => {
    request.current += 1;
    const ready = welcomeChecks.get(dismiss)?.status === 'ready';
    welcomeChecks.delete(dismiss);
    markWelcomeFlowDone();
    try {
      if (!localStorage.getItem(STARTER_FOCUS_KEY)) {
        localStorage.setItem(STARTER_FOCUS_KEY, ready ? 'chat' : 'hub');
      }
      window.dispatchEvent(new CustomEvent('deepstudent:onboarding-starter-updated'));
    } catch {
      // Ignore storage/event failures.
    }
    setCheck(null);
  }, []);

  useEffect(() => {
    if (!agreementReady || hasCompletedWelcome()) {
      setCheck(null);
      return;
    }

    const show = (next: WelcomeCheck) => {
      welcomeChecks.set(dismiss, next);
      setCheck(next);
    };

    const load = async () => {
      const id = ++request.current;
      try {
        const { chatLabel, hasConfiguration } = await readWelcomeModelStatus();
        if (id !== request.current) return;
        if (hasConfiguration) {
          const [sessionCount, notes] = await Promise.all([
            invoke<number>('chat_v2_count_sessions', {}).catch(() => null),
            invoke<unknown[]>('vfs_list_notes', { params: { limit: 1 } }).catch(() => null),
          ]);
          if (id !== request.current) return;
          if ((typeof sessionCount === 'number' && sessionCount > 0) || (Array.isArray(notes) && notes.length > 0)) {
            markWelcomeFlowDone();
            welcomeChecks.delete(dismiss);
            setCheck(null);
            return;
          }
          if (sessionCount !== 0 || !Array.isArray(notes)) throw new Error('Unknown workspace');
        }

        show(chatLabel ? { status: 'ready', modelLabel: chatLabel } : { status: 'empty' });
      } catch {
        if (id !== request.current) return;
        show({
          status: 'error',
          retry: () => {
            if (id !== request.current) return;
            show({ status: 'retrying' });
            void load();
          },
        });
      }
    };

    void load();
    return () => {
      request.current += 1;
      welcomeChecks.delete(dismiss);
    };
  }, [agreementReady, dismiss]);

  return {
    open: agreementReady && check !== null,
    dismiss,
    aiReady: check?.status === 'ready',
    preconfiguredModel: check?.status === 'ready' ? check.modelLabel : null,
  };
}

// ============================================================================
// 主组件
// ============================================================================
interface WelcomeOnboardingDialogProps {
  /** 点击"去配置 AI 服务"：调用方负责导航到设置页 apis 标签 */
  onConfigure: () => void;
  /** 点击"先随便看看" / "开始使用" */
  onSkip: () => void;
  /** 可选：显式指定预配置模型就绪态；缺省读取 useWelcomeOnboarding 检测结果 */
  preconfiguredAi?: boolean | { modelLabel?: string | null };
}

export type OnboardingStarterFocus = 'hub' | 'chat' | 'anki';
const STARTER_FOCUS_KEY = 'onboarding_starter_focus';

/**
 * 完成欢迎引导后真正打开/聚焦用户选中的工作台应用，避免落回空白桌面壁纸。
 * - chat: 打开/激活 Chat 窗口（focusInput）并展示底部起步提问胶囊
 * - hub: 打开/激活 Notes 资料与笔记工作区（经典壳回退 learning-hub）
 * - anki: 打开/激活 Flashcards 闪卡复习工作区（经典壳回退 flashcards）
 */
export function launchOnboardingStarterApp(focus: OnboardingStarterFocus): void {
  try {
    localStorage.setItem(STARTER_FOCUS_KEY, focus);
    localStorage.removeItem('onboarding_starter_cue_dismissed');
    window.dispatchEvent(new CustomEvent('deepstudent:onboarding-starter-updated'));
  } catch {
    // Ignore storage errors.
  }

  if (focus === 'chat') {
    if (workbenchBus.isEnabled()) {
      void workbenchBus.activate({
        typeId: 'chat',
        instanceKey: '',
        action: 'focusInput',
        fallbackLaunch: { typeId: 'chat', reason: 'api' },
      });
    } else {
      dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'chat-v2' });
    }
    return;
  }

  if (focus === 'hub') {
    if (workbenchBus.isEnabled()) {
      void workbenchBus.activate({
        typeId: 'files',
        instanceKey: '',
        action: 'openWorkspace',
        fallbackLaunch: { typeId: 'files', reason: 'api' },
      });
    } else {
      dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'learning-hub' });
    }
    return;
  }

  if (workbenchBus.isEnabled()) {
    void workbenchBus.activate({
      typeId: 'flashcards',
      instanceKey: '',
      action: 'open',
      fallbackLaunch: { typeId: 'flashcards', reason: 'api' },
    });
  } else {
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'flashcards' });
  }
}

interface FeatureRow {
  id: OnboardingStarterFocus;
  stepNumber: 1 | 2 | 3;
  icon: React.ReactNode;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
}

export const WelcomeOnboardingDialog: React.FC<WelcomeOnboardingDialogProps> = ({
  onConfigure,
  onSkip,
  preconfiguredAi,
}) => {
  const { t, i18n } = useTranslation(['common', 'settings']);

  const check = preconfiguredAi === undefined ? welcomeChecks.get(onSkip) : undefined;
  const isAiReady = check?.status === 'ready' || Boolean(preconfiguredAi);
  const readyModelLabel = check?.status === 'ready'
    ? check.modelLabel
    : typeof preconfiguredAi === 'object' ? preconfiguredAi.modelLabel : null;

  const [activeLegalDoc, setActiveLegalDoc] = useState<OnboardingLegalTab | null>(null);
  const [byokReady, setByokReady] = useState(false);
  const effectiveAiReady = isAiReady || byokReady;
  const [legalConsent, setLegalConsent] = useState<LegalConsentRecord | null>(() =>
    readLegalConsentRecord(),
  );
  const [starter, setStarter] = useState<OnboardingStarterFocus | null>(() => {
    try {
      const saved = localStorage.getItem(STARTER_FOCUS_KEY);
      if (saved === 'hub' || saved === 'chat' || saved === 'anki') return saved;
    } catch {
      // Ignore storage failures.
    }
    return null;
  });
  const selectedFeature = starter ?? (effectiveAiReady ? 'chat' : 'hub');
  const activeLegalDocRef = useRef<OnboardingLegalTab | null>(null);
  activeLegalDocRef.current = activeLegalDoc;

  // 入场动画
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setMounted(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  // 锁定 body 滚动
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  // 模态焦点管理：打开时把焦点移入面板，关闭时还原到触发前的元素
  const panelRef = useRef<HTMLDivElement>(null);
  const mobile = isMobilePlatform();
  const bodyScrollRef = useInputViewport(mobile);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);

  const updateScrollCue = useCallback(() => {
    const el = bodyScrollRef.current;
    if (!el) return;
    setHasMoreBelow(el.scrollHeight - el.clientHeight - el.scrollTop > 4);
  }, [bodyScrollRef]);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    return () => {
      if (document.activeElement === document.body && previouslyFocused?.isConnected) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    updateScrollCue();
    const el = bodyScrollRef.current;
    const ro =
      typeof ResizeObserver !== 'undefined' && el
        ? new ResizeObserver(() => updateScrollCue())
        : null;
    if (ro && el) {
      ro.observe(el);
      for (const child of el.children) ro.observe(child);
    }
    return () => {
      ro?.disconnect();
    };
  }, [bodyScrollRef, check, updateScrollCue]);

  // ★ 2026-07-08（移动端审计 D-9）：自绘弹窗无 Radix data-state，
  // androidBackCoordinator 的 Escape 兜底覆盖不到 —— Android 返回键
  // 等价于「先随便看看」（与 Esc 同语义），避免返回键穿透到底层导航。
  const onSkipRef = useRef(onSkip);
  onSkipRef.current = onSkip;
  useEffect(() => {
    return registerBackHandler(() => {
      if (activeLegalDocRef.current !== null) {
        setActiveLegalDoc(null);
        return true;
      }
      onSkipRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, []);

  // Esc 关闭（等价于"先随便看看"）+ Tab 焦点圈定在面板内（挂载在 document 上，避免点击遮罩或焦点外泄后失效）
  useEventRegistry(
    activeLegalDoc === null
      ? [
          {
            target: 'document',
            type: 'keydown',
            options: true,
            listener: (rawEvent) => {
              const event = rawEvent as KeyboardEvent;
              if (activeLegalDocRef.current !== null) return;
              if (event.key === 'Escape' && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                onSkipRef.current();
                return;
              }
              if (event.key !== 'Tab' || !panelRef.current) return;

              const focusables = getTabbableElements(panelRef.current);
              if (focusables.length === 0) {
                event.preventDefault();
                return;
              }

              const first = focusables[0];
              const last = focusables[focusables.length - 1];
              const active = document.activeElement;
              const activeInside = active !== null && panelRef.current.contains(active);
              if (!activeInside) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
                return;
              }
              if (event.shiftKey) {
                if (active === first || active === panelRef.current) {
                  event.preventDefault();
                  last.focus();
                }
              } else if (active === last) {
                event.preventDefault();
                first.focus();
              }
            },
          },
        ]
      : [],
    [activeLegalDoc],
  );

  const currentLanguage = normalizeSupportedLanguage(i18n.language || i18n.resolvedLanguage || 'zh-CN');
  const isZh = currentLanguage === 'zh-CN';
  const [pendingLanguage, setPendingLanguage] = useState<SupportedLanguage | null>(null);
  const [languageError, setLanguageError] = useState(false);
  const languageRevision = useRef(0);
  const languageSave = useRef(Promise.resolve());

  // 冷启动语言包可能还没加载完。选择器立即响应，持久化只跟随尚未被替代的选择。
  const selectLanguage = async (next: SupportedLanguage) => {
    const revision = ++languageRevision.current;
    setPendingLanguage(next);
    setLanguageError(false);
    try {
      await i18n.changeLanguage(next);
      if (revision !== languageRevision.current) return;
      languageSave.current = languageSave.current.then(async () => {
        if (revision === languageRevision.current) {
          await invoke('save_setting', { key: 'language', value: next });
        }
      }).catch(() => {
        if (revision === languageRevision.current) setLanguageError(true);
      });
    } catch {
      if (revision === languageRevision.current) setLanguageError(true);
    } finally {
      if (revision === languageRevision.current) setPendingLanguage(null);
    }
  };

  const legalLink = (tab: OnboardingLegalTab, label: string) => (
    <DsButton
      type="button"
      variant="ghost"
      size="sm"
      data-testid={`onboarding-${tab}-link`}
      onClick={() => setActiveLegalDoc(tab)}
      className="!h-auto [@media(pointer:fine)]:min-h-[24px] max-w-full !whitespace-normal border-0 bg-transparent !px-[2px] !text-xs font-normal text-foreground/75 underline underline-offset-2 hover:bg-transparent hover:text-foreground"
    >
      {isZh ? `《${label}》` : label}
    </DsButton>
  );

  const features: FeatureRow[] = [
    {
      id: 'hub',
      stepNumber: 1,
      icon: <Books size={18} weight="duotone" className="text-foreground/75" />,
      titleZh: '1. 导入学习资料',
      titleEn: '1. Import your study materials',
      descZh: mobile ? '打开资料库，从手机选择 PDF 或课堂笔记。' : '拖入 PDF、教材或课堂笔记，整理到你本地私密的学习空间。',
      descEn: mobile ? 'Choose a PDF or notes from your phone in Library.' : 'Add PDFs, textbooks, or class notes to your private local workspace.',
    },
    {
      id: 'chat',
      stepNumber: 2,
      icon: <ChatCircleText size={18} weight="duotone" className="text-foreground/75" />,
      titleZh: '2. 向 AI 提问与记笔记',
      titleEn: '2. Ask AI & take notes',
      descZh: '结合你的资料向 AI 提问、拆解难题，并随时沉淀学习笔记。',
      descEn: 'Ask AI questions grounded in your materials, solve problems, and capture notes.',
    },
    {
      id: 'anki',
      stepNumber: 3,
      icon: <Cards size={18} weight="duotone" className="text-foreground/75" />,
      titleZh: '3. 制作闪卡与复习',
      titleEn: '3. Make flashcards & review',
      descZh: '把重点与错题一键生成记忆闪卡，按遗忘规律自动安排复习。',
      descEn: 'Turn key points and mistakes into flashcards with automatic spaced review.',
    },
  ];

  const [userPickedStarter, setUserPickedStarter] = useState(false);

  const handleSelectFeature = useCallback((id: OnboardingStarterFocus) => {
    setStarter(id);
    setUserPickedStarter(true);
    try {
      localStorage.setItem(STARTER_FOCUS_KEY, id);
      localStorage.removeItem('onboarding_starter_cue_dismissed');
      window.dispatchEvent(new CustomEvent('deepstudent:onboarding-starter-updated'));
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const handleCompleteOnboarding = useCallback(() => {
    launchOnboardingStarterApp(selectedFeature);
    onSkip();
  }, [onSkip, selectedFeature]);

  const modelSetup = check?.status === 'error' || check?.status === 'retrying' ? (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/35 px-3.5 py-2.5">
      <p
        className="min-w-0 flex-1 basis-48 text-xs leading-relaxed"
        role={check.status === 'error' ? 'alert' : 'status'}
      >
        {check.status === 'retrying'
          ? (isZh ? '正在读取模型和学习记录…' : 'Checking models and study history…')
          : (isZh
            ? '无法读取模型或学习记录。可以重试，或先在本地学习。'
            : 'Could not load your models or study history. Retry or start studying locally.')}
      </p>
      <DsButton
        size="sm"
        variant="ghost"
        aria-disabled={check.status === 'retrying'}
        onClick={check.status === 'error' ? check.retry : undefined}
      >
        {t('actions.retry')}
      </DsButton>
    </div>
  ) : isAiReady ? (
    <div
      data-testid="welcome-ai-ready-card"
      className="flex items-start gap-3 rounded-lg border border-success/25 bg-success/[0.06] px-3.5 py-2.5"
    >
      <CheckCircle size={18} weight="duotone" className="mt-0.5 flex-shrink-0 text-success" />
      <div className="min-w-0">
        <p className="text-ui font-medium text-foreground/90 leading-snug">
          {t('settings:vendor_panel.welcome_ai_ready_title', {
            defaultValue: 'AI service is ready',
          })}
        </p>
        <p className="mt-0.5 text-xs text-foreground/60 leading-relaxed [overflow-wrap:anywhere]">
          {readyModelLabel
            ? t('settings:vendor_panel.welcome_ai_ready_desc', {
                model: readyModelLabel,
                defaultValue: `A configured model (${readyModelLabel}) is ready to use. You can start right away or manage providers anytime in Settings.`,
              })
            : t('settings:vendor_panel.welcome_ai_ready_desc_generic', {
                defaultValue:
                  'A configured AI service is ready to use. You can start right away or manage providers anytime in Settings.',
              })}
        </p>
      </div>
    </div>
  ) : (
    <QuickByokProvisionerCard
      mode="onboarding"
      hideFooterNavigationActions
      onReadyStateChange={setByokReady}
      onCompleted={handleCompleteOnboarding}
    />
  );

  // Keep the same scroll owner as the keyboard opens and closes. On phones
  // the heading scrolls with the setup form, leaving room for the footer.
  const header = (
    <div className="flex-shrink-0 border-b border-border/35 px-4 pt-3.5 pb-2.5 sm:px-5 sm:pt-4 sm:pb-3">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="min-w-0 flex-1">
          <h1 id="welcome-onboarding-title" className="text-lg font-semibold text-foreground leading-tight tracking-[-0.01em]">
            {t('welcome_onboarding.title')}
          </h1>
          <p
            id="welcome-onboarding-subtitle"
            className="mt-1 text-ui text-foreground/55 leading-relaxed"
          >
            {t('welcome_onboarding.subtitle')}
          </p>
        </div>

        {/* 语言切换（即时生效，i18next 自动持久化） */}
        <div className="shrink-0">
          <SegmentedControl
            ariaLabel={t('welcome_onboarding.language_label')}
            value={pendingLanguage ?? currentLanguage}
            onValueChange={selectLanguage}
            size="compact"
            itemClassName="min-h-[var(--touch-target-size)] lg:min-h-7"
            options={[
              { value: 'zh-CN', label: t('welcome_onboarding.lang_zh') },
              { value: 'en-US', label: t('welcome_onboarding.lang_en') },
            ]}
          />
        </div>
      </div>
      {languageError && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {isZh ? '未能更新语言偏好，可稍后在设置中重试。' : 'Could not update your language preference. You can retry in Settings.'}
        </p>
      )}
    </div>
  );

  const dialog = (
    <div
      aria-hidden={activeLegalDoc !== null ? 'true' : undefined}
      className={cn(
        'fixed inset-0 flex items-center justify-center p-3 sm:p-4',
        'transition-opacity duration-200 ease-out',
        mounted ? 'opacity-100' : 'opacity-0',
        activeLegalDoc !== null && 'pointer-events-none',
      )}
      style={{
        zIndex: activeLegalDoc !== null ? Z_INDEX.modal - 10 : Z_INDEX.modal,
        paddingTop: 'calc(0.5rem + var(--mobile-safe-area-top, 0px))',
        paddingBottom: 'calc(0.5rem + max(var(--mobile-safe-area-bottom, 0px), var(--keyboard-inset, 0px)))',
        paddingLeft: 'calc(0.75rem + var(--mobile-safe-area-left, 0px))',
        paddingRight: 'calc(0.75rem + var(--mobile-safe-area-right, 0px))',
      }}
    >
      {/* 遮罩层：阻止 mousedown 默认失焦行为，保持键盘焦点留在弹窗内 */}
      <div
        className="absolute inset-0 bg-[color:var(--overlay)]"
        onMouseDown={(event) => event.preventDefault()}
      />

      {/* 面板 */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="welcome-onboarding-title"
        aria-describedby="welcome-onboarding-subtitle"
        tabIndex={-1}
        className={cn(
          'outline-none',
          !mobile && 'startup-sheet',
          'relative flex flex-col overflow-hidden',
          'w-full max-w-[520px] shrink min-h-0',
          'max-h-[calc(100dvh_-_1rem_-_var(--mobile-safe-area-top,0px)_-_max(var(--mobile-safe-area-bottom,0px),var(--keyboard-inset,0px)))]',
          'sm:max-h-[min(85dvh,calc(100dvh_-_1.5rem_-_var(--mobile-safe-area-top,0px)_-_max(var(--mobile-safe-area-bottom,0px),var(--keyboard-inset,0px))))]',
          'rounded-dialog border border-[color:var(--dialog-shell-border)] bg-[color:var(--dialog-shell-surface)] shadow-floating',
          'transition-[opacity,transform] duration-200 ease-out',
          mounted
            ? 'opacity-100 scale-100 translate-y-0'
            : 'opacity-0 scale-[0.97] translate-y-2',
        )}
      >
        {!mobile && header}

        {/* 内容区 */}
        <div className="startup-sheet-content relative flex min-h-0 flex-1 flex-col">
        <div
          ref={bodyScrollRef}
          onScroll={updateScrollCue}
          data-testid="welcome-onboarding-scroll-body"
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pt-3 pb-4 scroll-pb-4 scroll-area--native sm:px-5 sm:py-3.5 space-y-3"
        >
          {mobile && <div className="-mx-4 -mt-3 sm:-mx-5">{header}</div>}
          {!mobile && modelSetup}
          {/* 三步学习指引（桌面端紧凑 3 列选择条，实现首屏零滚动） */}
          <div className={cn('space-y-2', !mobile && 'border-t border-border/35 pt-3')}>
            <p
              id="welcome-steps-heading"
              data-testid="welcome-steps-heading"
              className="px-0.5 text-xs font-medium text-foreground/65"
            >
              {effectiveAiReady
                ? (isZh ? '选择学习起点' : 'Choose where to start')
                : (isZh ? '可先在本地学习，稍后再配置 AI 模型' : 'Start studying locally. You can set up AI later.')}
            </p>
            <div
              role="group"
              aria-labelledby="welcome-steps-heading"
              className="welcome-steps grid grid-cols-1 gap-1.5 sm:[@media(min-height:30rem)]:grid-cols-3 sm:[@media(min-height:30rem)]:gap-2"
            >
              {features.map((f) => {
                const isSelected = selectedFeature === f.id;
                return (
                  <DsButton
                    key={f.id}
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`welcome-feature-card-${f.id}`}
                    aria-pressed={isSelected}
                    onClick={() => handleSelectFeature(f.id)}
                    className={cn(
                      'welcome-step !h-auto lg:!h-auto w-full min-w-0 overflow-hidden items-start justify-start gap-2.5 rounded-lg border px-2.5 py-2 text-left !whitespace-normal transition-colors sm:[@media(min-height:30rem)]:flex-col sm:[@media(min-height:30rem)]:gap-1.5 sm:[@media(min-height:30rem)]:p-2.5',
                      '[&_span[data-step-check]_svg]:!h-[11px] [&_span[data-step-check]_svg]:!w-[11px]',
                      isSelected
                        ? 'border-primary/40 bg-primary/[0.06] ring-1 ring-primary/20 hover:bg-primary/[0.08]'
                        : 'border-border/35 bg-transparent hover:border-border/65 hover:bg-foreground/[0.03]',
                    )}
                  >
                    <div className="welcome-step-icons flex shrink-0 items-center justify-between gap-1.5 sm:[@media(min-height:30rem)]:w-full">
                      <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-foreground/[0.05]">
                        {f.icon}
                      </span>
                      {isSelected && (
                        <span
                          aria-hidden="true"
                          data-step-check="true"
                          className="hidden h-4 w-4 flex-shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary sm:[@media(min-height:30rem)]:flex"
                        >
                          <Check size={11} weight="bold" className="!h-[11px] !w-[11px]" />
                        </span>
                      )}
                    </div>
                    <div className="min-w-0 w-full flex-1">
                      <p className="break-words !whitespace-normal text-xs font-medium leading-snug text-foreground/90">
                        {isZh ? f.titleZh : f.titleEn}
                      </p>
                      <p className="mt-0.5 break-words !whitespace-normal text-2xs leading-snug text-foreground/55">
                        {isZh ? f.descZh : f.descEn}
                      </p>
                    </div>
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        data-step-check="true"
                        className="mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary sm:[@media(min-height:30rem)]:hidden"
                      >
                        <Check size={11} weight="bold" className="!h-[11px] !w-[11px]" />
                      </span>
                    )}
                  </DsButton>
                );
              })}
            </div>
          </div>
          {mobile && modelSetup}
        </div>
        {hasMoreBelow && (
          <div
            aria-hidden="true"
            data-testid="welcome-onboarding-scroll-cue"
            className="pointer-events-none absolute inset-x-0 bottom-0 flex h-7 items-end justify-center bg-gradient-to-t from-background via-background/85 to-transparent pb-0.5 text-foreground/45"
          >
            <CaretDown size={13} weight="bold" />
          </div>
        )}
        </div>

        {/* 底部操作栏 + 非阻塞条款声明 */}
        <div className="flex-shrink-0 border-t border-border/35 px-[min(1rem,16px)] py-[min(0.625rem,10px)] sm:px-5 sm:py-3">
          <div className="grid grid-cols-2 items-stretch gap-1 sm:flex sm:items-center sm:justify-between sm:gap-2">
            <DsButton
              variant="ghost"
              size="md"
              className="text-ui max-sm:min-w-0 max-sm:!h-auto max-sm:!whitespace-normal max-sm:!px-1 max-sm:py-2 max-sm:!leading-snug lg:h-9"
              onClick={onConfigure}
            >
              {effectiveAiReady
                ? (isZh ? '管理 AI 模型' : 'Manage AI Models')
                : (isZh ? '前往完整模型设置' : 'Open AI Settings')}
            </DsButton>
            <DsButton
              variant="ghost"
              size="md"
              className={cn(
                'text-ui max-sm:min-w-0 max-sm:!h-auto max-sm:!whitespace-normal max-sm:!px-1 max-sm:py-2 max-sm:!leading-snug lg:h-9',
                (effectiveAiReady || userPickedStarter)
                  && 'border-[color:var(--button-primary-border)] bg-[color:var(--button-primary-surface)] font-medium text-[color:var(--button-primary-foreground)] hover:bg-[color:var(--button-primary-hover)]',
              )}
              aria-describedby={effectiveAiReady || userPickedStarter ? undefined : 'welcome-steps-heading'}
              onClick={handleCompleteOnboarding}
            >
              {effectiveAiReady || userPickedStarter
                ? t('settings:vendor_panel.welcome_ai_ready_cta_start', {
                    defaultValue: isZh ? '开始使用' : 'Get started',
                  })
                : t('welcome_onboarding.cta_skip')}
            </DsButton>
          </div>
          <p
            data-testid="onboarding-legal-notice"
            data-agreed={legalConsent ? 'true' : 'false'}
            className={cn(
              'mt-1.5 sm:mt-2 text-balance text-center text-2xs leading-relaxed text-foreground/65',
              legalConsent && 'flex flex-wrap items-center justify-center gap-x-[6px]',
            )}
          >
            {legalConsent ? (
              <span
                data-testid="onboarding-legal-agreed-badge"
                className="inline-flex items-center gap-0.5 font-medium text-success"
              >
                <Check size={11} weight="bold" aria-hidden="true" />
                <span>{t('legal.userAgreement.agreedBadge')}</span>
              </span>
            ) : isZh ? '继续使用即表示同意' : 'By continuing, you agree to the '}
            {legalLink('terms', t('legal.userAgreement.agreementTitle', {
              defaultValue: isZh ? '用户协议' : 'User Agreement',
            }))}
            {!legalConsent && (isZh ? '与' : ' and ')}
            {legalLink('privacy', t('legal.privacyPolicy.title', {
              defaultValue: isZh ? '隐私政策' : 'Privacy Policy',
            }))}
            {legalConsent
              ? legalLink('safety', t('legal.userAgreement.contentSafetyTitle', {
                  defaultValue: isZh ? '内容使用规范' : 'Content Usage Guidelines',
                }))
              : !isZh && '.'}
          </p>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {createPortal(dialog, document.body)}
      {activeLegalDoc !== null && (
        <OnboardingLegalDialog
          open
          initialTab={activeLegalDoc}
          onClose={() => setActiveLegalDoc(null)}
          onAccept={(record) => setLegalConsent(record)}
        />
      )}
    </>
  );
};

export default WelcomeOnboardingDialog;
