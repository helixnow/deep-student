import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SourcePanel } from './SourcePanel';
import { TargetPanel } from './TargetPanel';
import { PromptPanel } from './PromptPanel';
import { LanguageSelect } from './LanguageSelect';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { HorizontalResizable, VerticalResizable } from '../shared/Resizable';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { TRANSLATION_LANGUAGES } from '@/translation/languages';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor28, coarseHitClassFor32 } from '@/components/ui/coarseHit';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Switch } from '../ui/shad/Switch';
import { Label } from '../ui/shad/Label';
import { CommonTooltip } from '../shared/CommonTooltip';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuLabel,
  AppMenuSeparator,
  AppMenuTrigger,
} from '../ui/app-menu';
import {
  ArrowsLeftRight,
  BookBookmark,
  CircleNotch,
  Columns,
  Copy,
  DotsThree,
  DownloadSimple,
  Eraser,
  GearSix,
  PencilSimple,
  Rows,
  SpeakerHigh,
} from '@phosphor-icons/react';
import { useMobileSubviewChrome } from '@/components/layout/MobileSubviewChromeContext';
import { useMobileHeader, useMobileHeaderContextSafe } from '@/components/layout/MobileHeaderContext';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { cn } from '@/utils/cn';

interface TranslationMainProps {
  srcLang: string;
  setSrcLang: (lang: string) => void;
  tgtLang: string;
  setTgtLang: (lang: string) => void;
  sourceText: string;
  setSourceText: (text: string) => void;
  sourceMaxChars?: number;
  isSourceOverLimit?: boolean;
  translatedText: string;
  isTranslating: boolean;
  customPrompt: string;
  setCustomPrompt: (prompt: string) => void;
  showPromptEditor: boolean;
  setShowPromptEditor: (show: boolean) => void;
  formality: 'formal' | 'casual' | 'auto';
  setFormality: (formality: 'formal' | 'casual' | 'auto') => void;
  domain: string;
  setDomain: (domain: string) => void;
  glossary: Array<[string, string]>;
  setGlossary: (glossary: Array<[string, string]>) => void;
  isEditingTranslation: boolean;
  editedTranslation: string;
  setEditedTranslation: (text: string) => void;
  translationQuality: number | null;
  isSpeaking: boolean;
  /** auto 模式下的检测语言（代码），用于选择器回显与交换按钮解锁 */
  detectedLang?: string | null;
  /** 是否自动聚焦原文输入框（非活跃标签页实例应传 false） */
  autoFocusSource?: boolean;

  // 常用开关
  isAutoTranslate: boolean;
  setIsAutoTranslate: (val: boolean) => void;
  isSyncScroll: boolean;
  setIsSyncScroll: (val: boolean) => void;
  /** OS 宿主提供外部设置标签时，设置替换完整主区且隐藏内部齿轮入口 */
  settingsAsPage?: boolean;
  /** ★ 标签页保活：当前是否为活跃标签页；非活跃（display:none 驻留）实例不注册返回键。未传视为活跃 */
  isActive?: boolean;

  // Actions
  onSwapLanguages: () => void;
  onFilesDropped: (files: File[]) => void;
  onSavePrompt: () => void;
  onRestoreDefaultPrompt: () => void;
  onTranslate: () => void;
  onCancelTranslation: () => void;
  onClear: () => void;
  onEditTranslation: () => void;
  onSaveEditedTranslation: () => void;
  onCancelEdit: () => void;
  onSpeak: () => void;
  onCopyResult: () => void;
  onExportTranslation: () => void;
  onRateTranslation: (rating: number) => void;
  isOutdated?: boolean;
  onSaveAsNewVersion?: () => void;
  onKeepCurrentTranslation?: () => void;
  /** 翻译错误信息（可选；显式传入且属于模型配置错误时在译文区展示直达模型设置入口） */
  error?: string | null;
  /** 跳转到模型设置页（可选；未传时走全局设置导航） */
  onOpenModelSettings?: () => void;
}

type LayoutMode = 'split' | 'stacked';

/** localStorage key：布局方式偏好（左右 / 上下） */
const LAYOUT_STORAGE_KEY = 'translation.workbench.layout';

function loadLayoutMode(): LayoutMode {
  try {
    return window.localStorage.getItem(LAYOUT_STORAGE_KEY) === 'stacked' ? 'stacked' : 'split';
  } catch {
    return 'split';
  }
}

/** 主区窄于该宽度时强制上下布局（520px 保证 1440px 展开侧栏时仍可自由切换左右/上下分栏，同时让 460px 窄分屏自动堆叠） */
const NARROW_LAYOUT_THRESHOLD = 520;
/** 工具条放不下「自动翻译 / 同步滚动」两个开关的容器宽度（开关仍在设置面板里） */
const TOOLBAR_COMPACT_THRESHOLD = 860;

export const TranslationMain: React.FC<TranslationMainProps> = ({
  srcLang,
  setSrcLang,
  tgtLang,
  setTgtLang,
  sourceText,
  setSourceText,
  sourceMaxChars,
  isSourceOverLimit,
  translatedText,
  isTranslating,
  customPrompt,
  setCustomPrompt,
  showPromptEditor,
  setShowPromptEditor,
  formality,
  setFormality,
  domain,
  setDomain,
  glossary,
  setGlossary,
  isEditingTranslation,
  editedTranslation,
  setEditedTranslation,
  translationQuality,
  isSpeaking,
  detectedLang = null,
  autoFocusSource = true,
  isAutoTranslate,
  setIsAutoTranslate,
  isSyncScroll,
  setIsSyncScroll,
  settingsAsPage = false,
  isActive,
  onSwapLanguages,
  onFilesDropped,
  onSavePrompt,
  onRestoreDefaultPrompt,
  onTranslate,
  onCancelTranslation,
  onClear,
  onEditTranslation,
  onSaveEditedTranslation,
  onCancelEdit,
  onSpeak,
  onCopyResult,
  onExportTranslation,
  onRateTranslation,
  isOutdated,
  onSaveAsNewVersion,
  onKeepCurrentTranslation,
  error,
  onOpenModelSettings,
}) => {
  const { t } = useTranslation(['translation', 'common']);
  const { isSmallScreen } = useBreakpoint();
  const useSettingsPage = settingsAsPage || !isSmallScreen;
  const effectiveError = error ?? null;

  const handleOpenModelSettings = useCallback(() => {
    if (onOpenModelSettings) {
      onOpenModelSettings();
      return;
    }
    setPendingSettingsRoute({ tab: 'models' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'models' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
  }, [onOpenModelSettings]);

  const sourceCharCount = sourceText.length;
  const targetCharCount = translatedText.length;

  const rootRef = useRef<HTMLDivElement>(null);

  // ========== 布局模式（左右 / 上下，SegmentedControl 切换，持久化） ==========
  const [layoutMode, setLayoutModeState] = useState<LayoutMode>(() => loadLayoutMode());
  const setLayoutMode = useCallback((mode: LayoutMode) => {
    setLayoutModeState(mode);
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, mode);
    } catch {
      // localStorage 不可用时静默降级（仅失去布局记忆）
    }
  }, []);

  // 主区宽度检测：窄于阈值时强制上下布局
  const mainAreaRef = useRef<HTMLDivElement>(null);
  const [mainAreaWidth, setMainAreaWidth] = useState(0);

  useEffect(() => {
    const el = mainAreaRef.current;
    if (!el || isSmallScreen) return;

    const updateWidth = () => setMainAreaWidth(el.clientWidth);
    updateWidth();

    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isSmallScreen]);

  const isDesktopNarrow = !isSmallScreen && mainAreaWidth > 0 && mainAreaWidth < NARROW_LAYOUT_THRESHOLD;
  const isToolbarCompact = !isSmallScreen && (mainAreaWidth === 0 || mainAreaWidth < TOOLBAR_COMPACT_THRESHOLD);
  const effectiveStacked = isSmallScreen || isDesktopNarrow || layoutMode === 'stacked';
  const layoutControlValue: LayoutMode = isDesktopNarrow ? 'stacked' : layoutMode;

  // ========== 移动端：设置区展开时注册 Android 返回键（返回 = 收起设置） ==========
  // ★ 标签页保活：TabPanelContainer 用 display:none 驻留非活跃实例，
  //   其设置区若曾展开会持续注册返回键并吞掉活跃标签页的返回操作，故 isActive gate。
  useEffect(() => {
    if (isActive === false || useSettingsPage || !showPromptEditor) return;
    return registerBackHandler(() => {
      setShowPromptEditor(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isActive, useSettingsPage, showPromptEditor, setShowPromptEditor]);

  // ========== 移动端统一顶栏（< 768px）：通过非受控 AppMenu 暴露真实可见的「更多」菜单项 ==========
  const mobileHeaderCtx = useMobileHeaderContextSafe();
  const hostTitleRef = useRef<string>('');
  const settingsTitle = t('translation:prompt_editor.title');
  const fallbackPageTitle = t('translation:page_title');
  const liveCtxTitle = mobileHeaderCtx?.config?.title?.trim() ?? '';
  if (liveCtxTitle && liveCtxTitle !== settingsTitle && liveCtxTitle !== fallbackPageTitle) {
    hostTitleRef.current = liveCtxTitle;
  }
  const resolvedMobileTitle = !useSettingsPage && showPromptEditor
    ? settingsTitle
    : (hostTitleRef.current || fallbackPageTitle);

  const handleMobileHeaderBack = useCallback(() => {
    if (!useSettingsPage && showPromptEditor) {
      setShowPromptEditor(false);
      return;
    }
    window.dispatchEvent(new CustomEvent('learning-hub:mobile-reset'));
  }, [useSettingsPage, showPromptEditor, setShowPromptEditor]);

  const hasTranslatedContent = Boolean(translatedText.trim());
  const hasSourceContent = Boolean(sourceText.trim());

  const mobileHeaderRightActions = useMemo(
    () => (
      <AppMenu>
        <AppMenuTrigger asChild>
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            data-testid="translation-mobile-header-more"
            aria-label={t('common:more')}
            title={t('common:more')}
          >
            <DotsThree size={22} weight="bold" />
          </DsButton>
        </AppMenuTrigger>
        <AppMenuContent align="end" width={216}>
          <AppMenuItem
            data-testid="translation-mobile-menu-settings"
            icon={<GearSix size={16} />}
            checked={showPromptEditor}
            onClick={() => setShowPromptEditor(!showPromptEditor)}
          >
            {settingsTitle}
          </AppMenuItem>

          <AppMenuSeparator />
          <AppMenuLabel>{t('translation:prompt_editor.formality')}</AppMenuLabel>
          <AppMenuItem
            checked={formality === 'auto'}
            onClick={() => setFormality('auto')}
          >
            {t('translation:prompt_editor.formality_auto')}
          </AppMenuItem>
          <AppMenuItem
            checked={formality === 'formal'}
            onClick={() => setFormality('formal')}
          >
            {t('translation:prompt_editor.formality_formal')}
          </AppMenuItem>
          <AppMenuItem
            checked={formality === 'casual'}
            onClick={() => setFormality('casual')}
          >
            {t('translation:prompt_editor.formality_casual')}
          </AppMenuItem>

          <AppMenuSeparator />
          <AppMenuItem
            checked={isAutoTranslate}
            onClick={() => setIsAutoTranslate(!isAutoTranslate)}
          >
            {t('translation:workbench.toolbar.auto_translate')}
          </AppMenuItem>
          <AppMenuItem
            checked={isSyncScroll}
            onClick={() => setIsSyncScroll(!isSyncScroll)}
          >
            {t('translation:sync_scroll')}
          </AppMenuItem>

          {(hasTranslatedContent || (hasSourceContent && !isTranslating)) && (
            <>
              <AppMenuSeparator />
              {hasTranslatedContent && (
                <>
                  <AppMenuItem icon={<Copy size={16} />} onClick={onCopyResult}>
                    {t('translation:target_section.copy')}
                  </AppMenuItem>
                  <AppMenuItem icon={<SpeakerHigh size={16} />} onClick={onSpeak}>
                    {isSpeaking
                      ? t('translation:target_section.stop_listen')
                      : t('translation:target_section.listen')}
                  </AppMenuItem>
                  {!isTranslating && !isEditingTranslation && (
                    <AppMenuItem icon={<PencilSimple size={16} />} onClick={onEditTranslation}>
                      {t('translation:target_section.edit')}
                    </AppMenuItem>
                  )}
                  <AppMenuItem icon={<DownloadSimple size={16} />} onClick={onExportTranslation}>
                    {t('translation:target_section.export')}
                  </AppMenuItem>
                </>
              )}
              {hasSourceContent && !isTranslating && (
                <AppMenuItem
                  icon={<Eraser size={16} />}
                  destructive
                  onClick={onClear}
                >
                  {t('translation:actions.clear')}
                </AppMenuItem>
              )}
            </>
          )}
        </AppMenuContent>
      </AppMenu>
    ),
    [
      formality,
      hasSourceContent,
      hasTranslatedContent,
      isAutoTranslate,
      isEditingTranslation,
      isSpeaking,
      isSyncScroll,
      isTranslating,
      onClear,
      onCopyResult,
      onEditTranslation,
      onExportTranslation,
      onSpeak,
      setFormality,
      setIsAutoTranslate,
      setIsSyncScroll,
      setShowPromptEditor,
      settingsTitle,
      showPromptEditor,
      t,
    ],
  );

  const mobileChromeEnabled = isSmallScreen && isActive !== false;
  const hasMobileSubviewHost = useMobileSubviewChrome(
    {
      title: resolvedMobileTitle,
      onBack: handleMobileHeaderBack,
      rightActions: mobileHeaderRightActions,
    },
    mobileChromeEnabled,
  );
  useMobileHeader(
    'learning-hub',
    {
      title: resolvedMobileTitle,
      showBackArrow: !useSettingsPage && showPromptEditor,
      onMenuClick: !useSettingsPage && showPromptEditor ? () => setShowPromptEditor(false) : undefined,
      rightActions: mobileHeaderRightActions,
    },
    [resolvedMobileTitle, useSettingsPage, showPromptEditor, mobileHeaderRightActions],
    mobileChromeEnabled && !hasMobileSubviewHost,
  );

  // ========== 同步滚动 ==========
  // 通过根容器捕获阶段监听 scroll，按 [data-translation-scroll="source"|"target"]
  // 识别滚动容器（由 SourcePanel / TargetPanel 保证挂载该属性）。
  // 捕获监听不依赖具体 DOM 节点，面板内部切换（编辑/对照/流式）重挂载后依然生效。
  const syncLockRef = useRef<{ owner: 'source' | 'target' | null; timer: number | null }>({
    owner: null,
    timer: null,
  });

  useEffect(() => {
    if (!isSyncScroll) return;
    const root = rootRef.current;
    if (!root) return;
    const lock = syncLockRef.current;

    const handleScroll = (event: Event) => {
      const el = event.target;
      if (!(el instanceof HTMLElement)) return;
      const role = el.getAttribute('data-translation-scroll');
      if (role !== 'source' && role !== 'target') return;

      // 防循环：对侧因程序滚动触发的 scroll 事件在锁定窗口内直接忽略
      if (lock.owner && lock.owner !== role) return;

      const counterpartRole = role === 'source' ? 'target' : 'source';
      const counterpart = root.querySelector<HTMLElement>(
        `[data-translation-scroll="${counterpartRole}"]`
      );
      if (!counterpart) return;

      lock.owner = role;

      const fromScrollable = el.scrollHeight - el.clientHeight;
      const toScrollable = counterpart.scrollHeight - counterpart.clientHeight;
      if (fromScrollable > 0 && toScrollable > 0) {
        const next = (el.scrollTop / fromScrollable) * toScrollable;
        if (Math.abs(counterpart.scrollTop - next) > 1) {
          counterpart.scrollTop = next;
        }
      }

      if (lock.timer !== null) window.clearTimeout(lock.timer);
      lock.timer = window.setTimeout(() => {
        lock.owner = null;
        lock.timer = null;
      }, 80);
    };

    root.addEventListener('scroll', handleScroll, true);
    return () => {
      root.removeEventListener('scroll', handleScroll, true);
      if (lock.timer !== null) window.clearTimeout(lock.timer);
      lock.owner = null;
      lock.timer = null;
    };
  }, [isSyncScroll]);

  // ========== 顶部工具栏 ==========
  const languageOptions = useMemo(
    () =>
      TRANSLATION_LANGUAGES.map((lang) => ({
        code: lang.code,
        label: t(lang.labelKey),
      })),
    [t]
  );

  // 互换按钮 180° 旋转动画：累计角度，方向感连续
  const [swapSpin, setSwapSpin] = useState(0);
  const handleSwapClick = useCallback(() => {
    setSwapSpin((count) => count + 1);
    onSwapLanguages();
  }, [onSwapLanguages]);

  // auto 模式下已有检测结果时允许交换（对齐 DeepL：用检测语言交换）
  // 编辑译文时禁止：交换会改写译文，踩踏未保存的编辑内容
  const canSwap = !isTranslating && !isEditingTranslation && (srcLang !== 'auto' || !!detectedLang);

  const toolbar = (
    // 移动端仅保留单行语向切换（语气/术语/高级开关统一收在设置面板）；桌面按容器宽度自适应折行且永不超出右边界
    <div className="w-full min-w-0 max-w-full overflow-x-clip min-h-12 h-auto py-1.5 shrink-0 flex flex-nowrap md:flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-3 sm:px-4 border-b border-border/35 bg-background z-20">
      {/* 左：布局切换（仅桌面；窄容器时强制上下布局并禁用）。 */}
      <div className="hidden md:flex items-center justify-start shrink-0">
        <SegmentedControl<LayoutMode>
          ariaLabel={t('translation:workbench.layout.label')}
          value={layoutControlValue}
          onValueChange={setLayoutMode}
          size="compact"
          itemClassName={coarseHitClassFor28}
          options={[
            {
              value: 'split',
              label: <Columns size={14} />,
              ariaLabel: t('translation:workbench.layout.split'),
              title: t('translation:workbench.layout.split'),
              disabled: isDesktopNarrow,
            },
            {
              value: 'stacked',
              label: <Rows size={14} />,
              ariaLabel: t('translation:workbench.layout.stacked'),
              title: t('translation:workbench.layout.stacked'),
              disabled: isDesktopNarrow,
            },
          ]}
        />
      </div>

      {/* 中：语向选择 + 互换（保证 768×1024 / 1440px 与分屏下均不溢出右边界，且「简体中文」完整显示不截断） */}
      <div className="relative z-10 flex w-full md:w-auto shrink-0 items-center justify-center gap-1 sm:gap-2 min-w-0 max-w-full">
        <LanguageSelect
          value={srcLang}
          onChange={setSrcLang}
          languages={languageOptions}
          includeAuto
          detectedLanguage={detectedLang}
          disabled={isTranslating}
          ariaLabel={t('translation:languages.source_lang')}
          dataTestId="translation-source-lang-select"
          className={cn('min-w-[6.75rem] flex-1 max-w-[11rem] md:flex-none', !isToolbarCompact && 'sm:max-w-[13rem]')}
        />
        <CommonTooltip
          content={`${t('translation:actions.swap_languages')} · ${t('translation:shortcuts.swap')}`}
        >
          <DsButton
            variant="ghost"
            size="icon"
            onClick={handleSwapClick}
            disabled={!canSwap}
            className={cn(coarseHitClassFor32, 'h-8 w-8 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 shrink-0 text-muted-foreground hover:text-foreground')}
            aria-label={t('translation:actions.swap_languages')}
          >
            <span
              className="inline-flex transition-transform duration-[var(--dropdown-open-dur)] ease-[var(--ease-standard)] motion-reduce:transition-none"
              style={{ transform: `rotate(${swapSpin * 180}deg)` }}
            >
              <ArrowsLeftRight size={16} />
            </span>
          </DsButton>
        </CommonTooltip>
        <LanguageSelect
          value={tgtLang}
          onChange={setTgtLang}
          languages={languageOptions}
          disabled={isTranslating}
          ariaLabel={t('translation:languages.target_lang')}
          dataTestId="translation-target-lang-select"
          className={cn('min-w-[6.75rem] flex-1 max-w-[11rem] md:flex-none', !isToolbarCompact && 'sm:max-w-[13rem]')}
        />
      </div>

      {/* 右：仅桌面展示翻译中指示 + 语气 + 常用开关 + 单一设置/术语入口（<768px 统一收进 PromptPanel 设置页） */}
      <div className="hidden md:flex w-auto flex-wrap items-center justify-end gap-1 sm:gap-2 min-w-0 max-w-full">
        {isTranslating && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap">
            <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" />
            {t('translation:actions.translating')}
          </span>
        )}

        {/* 语气（正式度）快捷切换（仅桌面；移动端收进 PromptPanel 设置面板避免顶部多层工具条叠压） */}
        <div
          data-testid="translation-formality-bar"
          className="flex items-center justify-start gap-2 min-w-0 max-w-full"
        >
          <SegmentedControl
            ariaLabel={t('translation:prompt_editor.formality')}
            value={formality}
            onValueChange={setFormality}
            size="compact"
            className="min-w-0 max-w-full"
            itemClassName={cn(coarseHitClassFor28, 'justify-center min-w-0 truncate px-2 sm:px-2.5')}
            options={[
              { value: 'auto', label: t('translation:prompt_editor.formality_auto') },
              { value: 'formal', label: t('translation:prompt_editor.formality_formal') },
              { value: 'casual', label: t('translation:prompt_editor.formality_casual') },
            ]}
          />
        </div>

        {/* 窄容器（如学习资源页约 500px 的预览栏）里两个开关会挤进中间的语言组、文字叠在一起：
            断点按窗口宽度判定管不到容器，按容器宽度收起（设置面板里仍可切换） */}
        <div className={cn('hidden items-center gap-2 px-2 py-1 rounded-md hover:bg-[var(--interactive-hover)] transition-colors', !isToolbarCompact && 'lg:flex')}>
          <Switch
            id="toolbar-auto-translate"
            aria-label={t('translation:workbench.toolbar.auto_translate')}
            checked={isAutoTranslate}
            onCheckedChange={setIsAutoTranslate}
          />
          <Label
            htmlFor="toolbar-auto-translate"
            className="flex items-center text-xs font-medium text-muted-foreground cursor-pointer whitespace-nowrap"
          >
            {t('translation:workbench.toolbar.auto_translate')}
          </Label>
        </div>

        <div className={cn('hidden items-center gap-2 px-2 py-1 rounded-md hover:bg-[var(--interactive-hover)] transition-colors', !isToolbarCompact && 'lg:flex')}>
          <Switch
            id="toolbar-sync-scroll"
            aria-label={t('translation:sync_scroll')}
            checked={isSyncScroll}
            onCheckedChange={setIsSyncScroll}
          />
          <Label
            htmlFor="toolbar-sync-scroll"
            className="flex items-center text-xs font-medium text-muted-foreground cursor-pointer whitespace-nowrap"
          >
            {t('translation:sync_scroll')}
          </Label>
        </div>

        <div className={cn('hidden w-px h-4 bg-border/35', !isToolbarCompact && 'lg:block')} />

        {/* 单一权威翻译设置 / 术语表入口（合并原重复的术语表与齿轮两个同动作按钮） */}
        {!isSmallScreen && (
          <CommonTooltip
            content={
              settingsAsPage
                ? t('translation:prompt_editor.glossary_title')
                : t('translation:prompt_editor.title')
            }
          >
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => setShowPromptEditor(!showPromptEditor)}
              aria-label={
                settingsAsPage
                  ? t('translation:prompt_editor.glossary_title')
                  : t('translation:prompt_editor.title')
              }
              aria-expanded={showPromptEditor}
              className={cn(
                coarseHitClassFor32,
                'h-8 [@media(pointer:coarse)]:!min-h-0 px-2 gap-1.5 shrink-0 text-xs font-medium',
                showPromptEditor || glossary.length > 0
                  ? 'text-primary bg-primary/10 hover:bg-primary/15'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {settingsAsPage ? (
                <>
                  <BookBookmark size={14} aria-hidden="true" />
                  <span className="whitespace-nowrap">{t('translation:prompt_editor.glossary_title')}</span>
                </>
              ) : (
                <>
                  <GearSix size={15} aria-hidden="true" />
                  <span className="whitespace-nowrap">{t('translation:prompt_editor.title')}</span>
                </>
              )}
              {glossary.length > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-2xs leading-none font-mono tabular-nums text-primary">
                  {glossary.length}
                </span>
              )}
            </DsButton>
          </CommonTooltip>
        )}
      </div>
    </div>
  );

  // ========== 双栏面板 ==========
  const sourcePanelNode = (
    <SourcePanel
      sourceText={sourceText}
      setSourceText={setSourceText}
      sourceMaxChars={sourceMaxChars}
      isSourceOverLimit={isSourceOverLimit}
      isTranslating={isTranslating}
      onFilesDropped={onFilesDropped}
      onClear={onClear}
      onTranslate={onTranslate}
      onCancelTranslation={onCancelTranslation}
      sourceCharCount={sourceCharCount}
      autoFocus={autoFocusSource}
    />
  );

  const targetPanelNode = (
    <TargetPanel
      sourceText={sourceText}
      srcLang={srcLang}
      tgtLang={tgtLang}
      translatedText={translatedText}
      isTranslating={isTranslating}
      isSyncScroll={isSyncScroll}
      setIsSyncScroll={setIsSyncScroll}
      isEditingTranslation={isEditingTranslation}
      editedTranslation={editedTranslation}
      setEditedTranslation={setEditedTranslation}
      onCancelEdit={onCancelEdit}
      onSaveEditedTranslation={onSaveEditedTranslation}
      translationQuality={translationQuality}
      onRateTranslation={onRateTranslation}
      targetCharCount={targetCharCount}
      onEditTranslation={onEditTranslation}
      onSpeak={onSpeak}
      isSpeaking={isSpeaking}
      onCopyResult={onCopyResult}
      onExportTranslation={onExportTranslation}
      isOutdated={isOutdated}
      onRetranslate={onTranslate}
      onSaveAsNewVersion={onSaveAsNewVersion}
      onKeepCurrentTranslation={onKeepCurrentTranslation}
      error={effectiveError}
      onOpenModelSettings={handleOpenModelSettings}
    />
  );

  // ========== 设置区 ==========
  // 移动端：工具栏下方高度过渡展开的内联区块；桌面端：独立整页视图。
  // 关闭态经 visibility 过渡转为 hidden，退出焦点链与无障碍树。
  const mobileSettingsSection = (
    <div
      className={cn(
        'shrink-0 overflow-hidden bg-background',
        'transition-[height,visibility] duration-[var(--panel-open-dur)] ease-[var(--panel-ease)] motion-reduce:transition-none',
        showPromptEditor ? 'visible h-[min(60dvh,420px)] border-b' : 'invisible h-0'
      )}
      aria-hidden={!showPromptEditor}
    >
      <div className="h-[min(60dvh,420px)]">
        <PromptPanel
          customPrompt={customPrompt}
          setCustomPrompt={setCustomPrompt}
          onSavePrompt={onSavePrompt}
          onRestoreDefaultPrompt={onRestoreDefaultPrompt}
          isOpen={showPromptEditor}
          setIsOpen={setShowPromptEditor}
          formality={formality}
          setFormality={setFormality}
          domain={domain}
          setDomain={setDomain}
          glossary={glossary}
          setGlossary={setGlossary}
          mobileFullscreen={true}
          isAutoTranslate={isAutoTranslate}
          setIsAutoTranslate={setIsAutoTranslate}
          isSyncScroll={isSyncScroll}
          setIsSyncScroll={setIsSyncScroll}
        />
      </div>
    </div>
  );

  // 桌面端：设置以独立整页视图占满主区（由侧边栏"翻译设置"标签或齿轮按钮进入），
  // 不再使用右侧滑入列；翻译主界面保持挂载（display:none），保留分栏比例与滚动位置。
  const desktopSettingsPage = (
    <div
      className={cn(
        'flex-1 min-h-0 overflow-hidden bg-background',
        showPromptEditor ? 'ui-rise-in' : 'hidden'
      )}
      aria-hidden={!showPromptEditor}
    >
      <div className="mx-auto h-full min-h-0 w-full max-w-3xl">
        <PromptPanel
          customPrompt={customPrompt}
          setCustomPrompt={setCustomPrompt}
          onSavePrompt={onSavePrompt}
          onRestoreDefaultPrompt={onRestoreDefaultPrompt}
          isOpen={showPromptEditor}
          setIsOpen={setShowPromptEditor}
          formality={formality}
          setFormality={setFormality}
          domain={domain}
          setDomain={setDomain}
          glossary={glossary}
          setGlossary={setGlossary}
          isAutoTranslate={isAutoTranslate}
          setIsAutoTranslate={setIsAutoTranslate}
          isSyncScroll={isSyncScroll}
          setIsSyncScroll={setIsSyncScroll}
        />
      </div>
    </div>
  );

  return (
    <div ref={rootRef} className="flex h-full flex-col overflow-hidden bg-background">
      {/* OS/桌面设置标签：替换整个工作台内容，正常工具栏与双栏保持挂载但不可见 */}
      {useSettingsPage && desktopSettingsPage}

      <div className={cn(
        'flex flex-1 min-h-0 flex-col',
        useSettingsPage && showPromptEditor && 'hidden',
      )}>
        {toolbar}

        {/* 移动端独立使用时，设置区仍以内联方式推挤内容 */}
        {!useSettingsPage && mobileSettingsSection}

        <div className="flex-1 min-h-0 flex">
          <div ref={mainAreaRef} className="flex-1 min-w-0 h-full">
            {effectiveStacked ? (
              /* 小屏固定 40/60 上下堆叠不可拖（fixed 模式无手柄）；桌面窄容器/上下布局仍可拖 */
              <VerticalResizable
                fixed={isSmallScreen}
                initial={0.4}
                minTop={0.2}
                minBottom={0.3}
                storageKey="translation.workbench.stackedRatio"
                className="bg-background"
                top={sourcePanelNode}
                bottom={targetPanelNode}
              />
            ) : (
              <HorizontalResizable
                initial={0.5}
                minLeft={0.3}
                minRight={0.3}
                storageKey="translation.workbench.splitRatio"
                className="bg-background"
                left={sourcePanelNode}
                right={targetPanelNode}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
