import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24, coarseHitClassFor28, coarseHitClassFor32 } from '@/components/ui/coarseHit';
import {
    AppMenu,
    AppMenuContent,
    AppMenuItem,
    AppMenuSeparator,
    AppMenuTrigger,
} from '../ui/app-menu';
import { Textarea } from '../ui/shad/Textarea';
import { Switch } from '../ui/shad/Switch';
import { Label } from '../ui/shad/Label';
import { CommonTooltip } from '../shared/CommonTooltip';
import {
    Translate,
    PencilSimple,
    SpeakerHigh,
    Copy,
    Check,
    Download,
    Star,
    Columns,
    CircleNotch,
    CardsThree,
    DotsThree,
    SlidersHorizontal,
    WarningCircle,
    ArrowClockwise,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { isIOS, isMacOS } from '@/utils/platform';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { TranslationStreamRenderer } from '../../translation/TranslationStreamRenderer';
import { isTranslationModelConfigError } from '../../translation/useTranslationStream';
import { alignTexts } from '@/translation/segmentation';
import { ComparisonView } from './ComparisonView';

interface TargetPanelProps {
    sourceText: string;
    srcLang: string;
    tgtLang: string;
    translatedText: string;
    isTranslating: boolean;
    isPartialResult?: boolean;
    isSyncScroll: boolean;
    setIsSyncScroll: (val: boolean) => void;
    isEditingTranslation: boolean;
    editedTranslation: string;
    setEditedTranslation: (text: string) => void;
    onCancelEdit: () => void;
    onSaveEditedTranslation: () => void;
    translationQuality: number | null;
    onRateTranslation: (rating: number) => void;
    targetCharCount: number;
    onEditTranslation: () => void;
    onSpeak: () => void;
    isSpeaking: boolean;
    onCopyResult: (text: string) => boolean | void | Promise<boolean | void>;
    onExportTranslation: () => void;
    onSaveAsFlashcard?: () => void | Promise<void>;
    isOutdated?: boolean;
    onRetranslate?: () => void;
    onSaveAsNewVersion?: () => void;
    onKeepCurrentTranslation?: () => void;
    /** 翻译错误信息（缺模型配置时展示直达模型设置入口） */
    error?: string | null;
    /** 跳转到模型设置页 */
    onOpenModelSettings?: () => void;
}

const COPY_FEEDBACK_MS = 1500;

interface SavedWord {
    front: string;
    back: string;
    srcLang: string;
    tgtLang: string;
    retry?: () => Promise<void>;
}

/** 同步滚动契约：把实际滚动元素标记为 data-translation-scroll="target" */
const SCROLL_ROLE_ATTR = 'data-translation-scroll';
const VIEWPORT_SELECTOR = '[data-overlayscrollbars-viewport], .scroll-area--native';

/**
 * 译文面板：流式渲染 / 段落对照 / 内联编辑三态切换。
 */
export const TargetPanel = React.forwardRef<HTMLDivElement, TargetPanelProps>(({
    sourceText,
    srcLang,
    tgtLang,
    translatedText,
    isTranslating,
    isPartialResult = false,
    isSyncScroll,
    setIsSyncScroll,
    isEditingTranslation,
    editedTranslation,
    setEditedTranslation,
    onCancelEdit,
    onSaveEditedTranslation,
    translationQuality,
    onRateTranslation,
    onEditTranslation,
    onSpeak,
    isSpeaking,
    onCopyResult,
    onExportTranslation,
    onSaveAsFlashcard,
    isOutdated = false,
    onRetranslate,
    onSaveAsNewVersion,
    onKeepCurrentTranslation,
    error,
    onOpenModelSettings,
}, ref) => {
    const { t } = useTranslation(['translation', 'common']);
    const [showComparison, setShowComparison] = useState(false);
    const editButtonRef = useRef<HTMLButtonElement>(null);
    const moreButtonRef = useRef<HTMLButtonElement>(null);
    const editOrigin = useRef<'edit' | 'more' | null>(null);
    useEffect(() => {
        if (isEditingTranslation || !editOrigin.current) return;
        // 退出编辑后工具栏重新挂载，键盘焦点回到打开编辑器的入口。
        const trigger = editOrigin.current === 'more' ? moreButtonRef : editButtonRef;
        editOrigin.current = null;
        if (document.activeElement === document.body) trigger.current?.focus();
    }, [isEditingTranslation]);

    // 译文统计：面板内部自行计算，不信任外部传入（历史上曾误传原文统计）
    const displayedText = isEditingTranslation ? editedTranslation : translatedText;
    const targetCharCount = React.useMemo(() => Array.from(displayedText).length, [displayedText]);

    // ===== 复制按钮成功态 =====
    const [copiedText, setCopiedText] = useState<{ source: string | null; target: string } | null>(null);
    const copySource = showComparison ? sourceText : null;
    const copyLabel = t(showComparison ? 'translation:comparison_ux.copy_all' : 'translation:target_section.copy');
    const justCopied = copiedText?.target === translatedText && copiedText?.source === copySource && !isTranslating;
    const copyTimerRef = useRef<number | null>(null);
    const markCopied = useCallback(() => {
        setCopiedText({ source: copySource, target: translatedText });
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
            setCopiedText(null);
            copyTimerRef.current = null;
        }, COPY_FEEDBACK_MS);
    }, [copySource, translatedText]);
    const handleCopy = useCallback(() => {
        const text = showComparison
            ? alignTexts(sourceText, translatedText).pairs
                .map(({ src, tgt }) => [src, tgt].filter(Boolean).join('\n'))
                .join('\n\n')
            : translatedText;
        const result = onCopyResult(text);
        if (result && typeof (result as Promise<unknown>).then === 'function') {
            void (result as Promise<boolean | void>).then((ok) => {
                if (ok !== false) markCopied();
            });
            return;
        }
        if (result !== false) {
            markCopied();
        }
    }, [markCopied, onCopyResult, showComparison, sourceText, translatedText]);

    // ===== 存为生词闪卡（打通查词 → 记忆闭环） =====
    const [savingFlashcard, setSavingFlashcard] = useState(false);
    const [customSaveFeedback, setCustomSaveFeedback] = useState(false);
    const flashcardTimerRef = useRef<number | null>(null);
    const [savedWord, setSavedWord] = useState<SavedWord | null>(null);
    const back = translatedText.trim();
    const front = sourceText.trim() || back;
    const currentWord = !onSaveAsFlashcard && savedWord?.front === front && savedWord.back === back
        && savedWord.srcLang === srcLang && savedWord.tgtLang === tgtLang ? savedWord : null;
    const queued = !!currentWord && !currentWord.retry;
    const justSavedFlashcard = queued || customSaveFeedback;
    const saveLabel = currentWord?.retry
        ? t('translation:target_section.retry_flashcard_queue')
        : justSavedFlashcard ? t('translation:target_section.saved_as_flashcard_short')
            : t('translation:target_section.save_as_flashcard');

    const handleSaveAsFlashcard = useCallback(async () => {
        if (savingFlashcard || isTranslating || isPartialResult || !back || queued) return;
        setSavingFlashcard(true);
        try {
            if (onSaveAsFlashcard) {
                await onSaveAsFlashcard();
            } else if (currentWord?.retry) {
                await currentWord.retry();
                return;
            } else {
                const [{ ankiApiAdapter }, { queueSavedFlashcard }] = await Promise.all([
                    import('@/services/ankiApiAdapter'),
                    import('@/components/anki/utils/queueSavedFlashcard'),
                ]);
                const deckName = t('translation:target_section.vocab_deck', { defaultValue: '翻译生词本' });
                const tags = ['生词', '翻译', `${srcLang}->${tgtLang}`];
                const response = await ankiApiAdapter.saveAnkiCards({
                    cards: [{ front, back, tags, images: [] }],
                    options: {
                        deck_name: deckName,
                        note_type: 'Basic',
                        enable_images: false,
                        max_cards_per_source: 1,
                        max_cards_per_mistake: 1,
                    },
                });
                const savedId =
                    response.savedIds?.[0] ??
                    response.cardIdMappings?.[0]?.persistedId ??
                    null;
                if (!savedId) {
                    const failure = response.failed?.[0]?.error;
                    throw new Error(
                        failure || t('translation:target_section.save_flashcard_failed', { defaultValue: '保存生词闪卡失败' }),
                    );
                }
                // 菜单和通知共用同一张已落库的卡。晚到的回复只能改变它自己的状态。
                let pending = false;
                let confirmed = false;
                const retry = async () => {
                    if (pending || confirmed) return;
                    pending = true;
                    try {
                        if (!await queueSavedFlashcard(savedId, retry)) return;
                        confirmed = true;
                        setSavedWord(word => word?.retry === retry ? { ...word, retry: undefined } : word);
                        showGlobalNotification('success', t('translation:target_section.saved_as_flashcard'),
                            undefined, { replaceKey: `flashcard-queue:${savedId}` });
                    } finally {
                        pending = false;
                    }
                };
                setSavedWord({ front, back, srcLang, tgtLang, retry });
                await retry();
                return;
            }
            setCustomSaveFeedback(true);
            if (flashcardTimerRef.current !== null) window.clearTimeout(flashcardTimerRef.current);
            flashcardTimerRef.current = window.setTimeout(() => {
                setCustomSaveFeedback(false);
                flashcardTimerRef.current = null;
            }, COPY_FEEDBACK_MS);
            showGlobalNotification(
                'success',
                t('translation:target_section.saved_as_flashcard', { defaultValue: '已存为生词闪卡，已加入记忆队列' }),
            );
        } catch (error: unknown) {
            showGlobalNotification(
                'error',
                getErrorMessage(error) || t('translation:target_section.save_flashcard_failed', { defaultValue: '保存生词闪卡失败' }),
            );
        } finally {
            setSavingFlashcard(false);
        }
    }, [savingFlashcard, isTranslating, isPartialResult, front, back, queued, currentWord, onSaveAsFlashcard, t, srcLang, tgtLang]);

    useEffect(() => () => {
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        if (flashcardTimerRef.current !== null) window.clearTimeout(flashcardTimerRef.current);
    }, []);

    // ===== 同步滚动契约：把内容区实际滚动元素打上 target 标记 =====
    // 流式渲染器的滚动 viewport 在其内部组件里，无法直接挂属性，
    // 这里在视图形态变化后查找并标记（编辑态 Textarea 直接内联该属性）。
    const contentWrapRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        if (isEditingTranslation) return;
        const wrap = contentWrapRef.current;
        if (!wrap) return;
        const viewport = wrap.querySelector<HTMLElement>(VIEWPORT_SELECTOR);
        if (viewport && viewport.getAttribute(SCROLL_ROLE_ATTR) !== 'target') {
            viewport.setAttribute(SCROLL_ROLE_ATTR, 'target');
        }
    }, [isEditingTranslation, showComparison, translatedText, isTranslating]);

    const setContentWrap = useCallback((node: HTMLDivElement | null) => {
        contentWrapRef.current = node;
        if (typeof ref === 'function') ref(node);
        else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = node;
    }, [ref]);

    const copyIcon = justCopied ? (
        <Check size={16} className="text-success" />
    ) : (
        <Copy size={16} />
    );

    const usesCommandKey = typeof navigator !== 'undefined' && (isMacOS() || isIOS());
    const translateShortcut = usesCommandKey ? '⌘ + Enter' : 'Ctrl + Enter';
    const hasSourceText = sourceText.trim().length > 0;

    return (
        <div className="@container/target-panel flex flex-col h-full min-h-0 flex-1 basis-1/2 min-w-0 max-w-full overflow-x-clip bg-foreground/[0.015] relative group/target">
            {/* 统一响应式译文顶栏：移动端 (<768px) 与窄分屏 (<420px) 直接外露「段落对照」与「复制」，其余收进「更多」；宽容器展开完整工具组 */}
            <div
                data-testid="translation-target-header"
                className="flex items-center justify-between gap-1.5 px-3 h-10 [@media(pointer:coarse)]:h-11 border-b border-border/35 bg-background/80 shrink-0 min-w-0 max-w-full"
            >
                {isTranslating ? (
                    <span
                        data-testid="translation-streaming-pill"
                        role="status"
                        aria-live="polite"
                        className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-primary/5 px-2 py-0.5 text-xs font-medium text-primary"
                    >
                        <CircleNotch size={13} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        <span className="truncate tabular-nums">
                            {targetCharCount === 0
                                ? t('translation:target_section.streaming_preparing')
                                : t('translation:target_section.streaming_live', { count: targetCharCount })}
                        </span>
                    </span>
                ) : (
                    <span className="text-xs text-muted-foreground flex items-center gap-1.5 min-w-0 truncate">
                        <Translate size={13} className="shrink-0" aria-hidden="true" />
                        <span className="truncate">{t('translation:target_section.title')}</span>
                        {translatedText && (
                            <span className="font-mono tabular-nums text-muted-foreground/60 shrink-0">
                                · {targetCharCount.toLocaleString()}
                            </span>
                        )}
                    </span>
                )}
                {isEditingTranslation ? (
                    <div className="flex items-center gap-1 shrink-0">
                        <DsButton variant="ghost" size="sm" title={t('common:cancel') + ' · Esc'} onClick={onCancelEdit}>
                            {t('common:cancel')}
                        </DsButton>
                        <DsButton variant="primary" size="sm" title={t('common:save') + ' · ' + translateShortcut} onClick={onSaveEditedTranslation}>
                            {t('common:save')}
                        </DsButton>
                    </div>
                ) : (
                <div className="flex items-center gap-0.5 shrink-0 min-w-0">
                    {/* 单一权威「段落对照」切换入口（移动端显式展示图标+文字，宽屏紧凑图标+提示） */}
                    <CommonTooltip content={`${t('translation:comparison.toggle')} · ${t('translation:tabs.comparison_description')}`}>
                        <DsButton
                            variant="ghost"
                            size="sm"
                            onClick={() => { setCopiedText(null); setShowComparison(!showComparison); }}
                            aria-pressed={showComparison}
                            aria-label={t('translation:comparison.toggle')}
                            data-testid="translation-comparison-toggle"
                            className={cn(
                                coarseHitClassFor32,
                                'h-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 px-2 @[420px]/target-panel:w-7 @[420px]/target-panel:px-0 gap-1 transition-colors text-xs shrink-0',
                                showComparison
                                    ? 'text-primary bg-primary/10'
                                    : 'text-muted-foreground hover:text-foreground'
                            )}
                        >
                            <Columns size={15} aria-hidden="true" />
                            <span className="hidden @[360px]/target-panel:inline @[420px]/target-panel:hidden whitespace-nowrap">
                                {t('translation:comparison.toggle')}
                            </span>
                        </DsButton>
                    </CommonTooltip>

                    {/* 同步滚动（仅中等宽度宽容器 460px+ 展示，避免 335px 分屏或 360px 窄屏撑破右边界；lg+ 由顶部工具栏承载） */}
                    <div className="hidden @[460px]/target-panel:flex lg:!hidden items-center gap-1.5 px-1.5 py-0.5 rounded-md hover:bg-[var(--interactive-hover)] transition-colors shrink-0">
                        <Switch
                            id="target-sync-scroll"
                            aria-label={t('translation:sync_scroll')}
                            checked={isSyncScroll}
                            onCheckedChange={setIsSyncScroll}
                            className="data-[state=checked]:bg-primary"
                        />
                        <Label htmlFor="target-sync-scroll" className="flex items-center text-xs font-medium text-muted-foreground cursor-pointer whitespace-nowrap">
                            {t('translation:sync_scroll')}
                        </Label>
                    </div>

                    {translatedText && (
                        <>
                            <div className="w-px h-3.5 bg-border/35 mx-0.5 shrink-0" />
                            <CommonTooltip content={t('translation:target_section.edit')}>
                                <DsButton
                                    variant="ghost"
                                    size="icon"
                                    ref={editButtonRef}
                                    onClick={() => { editOrigin.current = 'edit'; onEditTranslation(); }}
                                    disabled={isTranslating}
                                    aria-label={t('translation:target_section.edit')}
                                    className={cn(
                                        coarseHitClassFor28,
                                        'hidden @[420px]/target-panel:inline-flex w-7 h-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 text-muted-foreground hover:text-foreground',
                                    )}
                                >
                                    <PencilSimple size={15} />
                                </DsButton>
                            </CommonTooltip>
                            <CommonTooltip content={isSpeaking ? t('translation:target_section.stop_listen') : t('translation:target_section.listen')}>
                                <DsButton
                                    variant="ghost"
                                    size="icon"
                                    onClick={onSpeak}
                                    disabled={!translatedText || isTranslating}
                                    aria-label={isSpeaking ? t('translation:target_section.stop_listen') : t('translation:target_section.listen')}
                                    className={cn(
                                        coarseHitClassFor28,
                                        'hidden @[420px]/target-panel:inline-flex h-7 w-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 transition-colors',
                                        isSpeaking ? 'text-primary bg-primary/10' : 'text-muted-foreground hover:text-foreground'
                                    )}
                                >
                                    <SpeakerHigh size={15} />
                                </DsButton>
                            </CommonTooltip>
                            <CommonTooltip content={justCopied ? t('translation:target_section.copied') : copyLabel}>
                                <DsButton
                                    variant="ghost"
                                    size={justCopied ? 'sm' : 'icon'}
                                    onClick={handleCopy}
                                    disabled={isTranslating}
                                    aria-label={justCopied ? t('translation:target_section.copied') : copyLabel}
                                    data-testid="translation-copy-btn"
                                    className={cn(
                                        coarseHitClassFor32,
                                        'h-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 transition-all duration-150 motion-reduce:transition-none active:scale-95 motion-reduce:active:scale-100 shrink-0',
                                        justCopied
                                            ? 'w-auto px-2 gap-1 bg-success/10 text-success hover:bg-success/15 hover:text-success'
                                            : 'w-7 text-muted-foreground hover:text-foreground'
                                    )}
                                >
                                    {copyIcon}
                                    {justCopied && (
                                        <span className="text-2xs font-medium">{t('translation:target_section.copied_short')}</span>
                                    )}
                                </DsButton>
                            </CommonTooltip>
                            <CommonTooltip content={saveLabel}>
                                <DsButton
                                    variant="ghost"
                                    size={justSavedFlashcard ? 'sm' : 'icon'}
                                    onClick={() => void handleSaveAsFlashcard()}
                                    disabled={isTranslating || isPartialResult || savingFlashcard || queued}
                                    aria-label={saveLabel}
                                    data-testid="translation-save-flashcard-btn"
                                    className={cn(
                                        coarseHitClassFor28,
                                        'hidden @[420px]/target-panel:inline-flex h-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 transition-all duration-150 motion-reduce:transition-none active:scale-95 motion-reduce:active:scale-100',
                                        justSavedFlashcard
                                            ? 'w-auto px-2 gap-1 bg-success/10 text-success hover:bg-success/15 hover:text-success'
                                            : 'w-7 text-muted-foreground hover:text-foreground'
                                    )}
                                >
                                    {savingFlashcard ? (
                                        <CircleNotch size={15} className="animate-spin motion-reduce:animate-none" />
                                    ) : justSavedFlashcard ? (
                                        <Check size={15} className="text-success" />
                                    ) : currentWord?.retry ? (
                                        <ArrowClockwise size={15} />
                                    ) : (
                                        <CardsThree size={15} />
                                    )}
                                    {justSavedFlashcard && (
                                        <span className="text-2xs font-medium">{t('translation:target_section.saved_as_flashcard_short', { defaultValue: '已存闪卡' })}</span>
                                    )}
                                </DsButton>
                            </CommonTooltip>
                            <CommonTooltip content={t('translation:target_section.export')}>
                                <DsButton
                                    variant="ghost"
                                    size="icon"
                                    onClick={onExportTranslation}
                                    disabled={isTranslating || isPartialResult}
                                    aria-label={t('translation:target_section.export')}
                                    className={cn(
                                        coarseHitClassFor28,
                                        'hidden @[420px]/target-panel:inline-flex w-7 h-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 text-muted-foreground hover:text-foreground',
                                    )}
                                >
                                    <Download size={15} />
                                </DsButton>
                            </CommonTooltip>

                            {/* 窄容器 / 移动端 (<420px) 收纳次频动作（段落对照与复制已在顶栏直出，此处不重复） */}
                            {!isEditingTranslation && (
                                <div className="inline-flex @[420px]/target-panel:hidden shrink-0">
                                    <AppMenu>
                                        <AppMenuTrigger asChild>
                                            <DsButton
                                                variant="ghost"
                                                size="icon"
                                                data-testid="translation-target-more-btn"
                                                ref={moreButtonRef}
                                                className={cn(coarseHitClassFor32, 'h-7 w-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 text-muted-foreground')}
                                                aria-label={t('common:more', { defaultValue: '更多' })}
                                            >
                                                <DotsThree size={18} weight="bold" aria-hidden="true" />
                                            </DsButton>
                                        </AppMenuTrigger>
                                        <AppMenuContent align="end" width={200}>
                                            <AppMenuItem
                                                icon={<PencilSimple size={15} aria-hidden="true" />}
                                                disabled={isTranslating}
                                                onClick={() => { editOrigin.current = 'more'; onEditTranslation(); }}
                                            >
                                                {t('translation:target_section.edit')}
                                            </AppMenuItem>
                                            <AppMenuItem
                                                icon={<SpeakerHigh size={15} aria-hidden="true" />}
                                                disabled={isTranslating}
                                                onClick={onSpeak}
                                            >
                                                {isSpeaking ? t('translation:target_section.stop_listen') : t('translation:target_section.listen')}
                                            </AppMenuItem>
                                            <AppMenuSeparator />
                                            <AppMenuItem
                                                icon={
                                                    savingFlashcard ? (
                                                        <CircleNotch size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                                                    ) : justSavedFlashcard ? (
                                                        <Check size={15} className="text-success" aria-hidden="true" />
                                                    ) : currentWord?.retry ? (
                                                        <ArrowClockwise size={15} aria-hidden="true" />
                                                    ) : (
                                                        <CardsThree size={15} aria-hidden="true" />
                                                    )
                                                }
                                                disabled={isTranslating || isPartialResult || savingFlashcard || queued}
                                                data-testid="translation-save-flashcard-mobile-btn"
                                                onClick={() => void handleSaveAsFlashcard()}
                                            >
                                                {saveLabel}
                                            </AppMenuItem>
                                            <AppMenuItem
                                                icon={<Download size={15} aria-hidden="true" />}
                                                disabled={isTranslating || isPartialResult}
                                                onClick={onExportTranslation}
                                            >
                                                {t('translation:target_section.export')}
                                            </AppMenuItem>
                                        </AppMenuContent>
                                    </AppMenu>
                                </div>
                            )}
                        </>
                    )}
                </div>
                )}
            </div>

            {/* 内容区（编辑 / 对照 / 默认流式，三态互斥） */}
            <div className="flex-1 min-h-0 flex flex-col relative">
                {/* 模型未配置错误提示条：置于视图切换之上，确保默认译文与段落对照视图下均可见直达模型设置入口 */}
                {!isEditingTranslation && !isTranslating && error && isTranslationModelConfigError(error) && onOpenModelSettings && (
                    <div
                        data-testid="translation-model-config-banner"
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-destructive/10 border-b border-destructive/20 text-xs text-destructive shrink-0"
                    >
                        <div className="flex items-center gap-1.5 min-w-0">
                            <WarningCircle size={14} className="shrink-0" aria-hidden="true" />
                            <span className="truncate">{error}</span>
                        </div>
                        <DsButton
                            variant="default"
                            size="sm"
                            data-testid="translation-open-model-settings"
                            onClick={onOpenModelSettings}
                            className="gap-1.5 shrink-0 text-xs text-primary border border-primary/35 bg-primary/10 hover:bg-primary/15"
                        >
                            <SlidersHorizontal size={12} aria-hidden="true" />
                            {t('translation:actions.open_model_settings')}
                        </DsButton>
                    </div>
                )}
                {isEditingTranslation ? (
                    <Textarea
                        value={editedTranslation}
                        onChange={(e) => setEditedTranslation(e.target.value)}
                        aria-label={t('translation:target_section.edit')}
                        data-translation-scroll="target"
                        className="flex-1 !min-h-0 !resize-none !bg-transparent !border-0 !shadow-none !rounded-none px-4 py-4 !text-base [@media(pointer:coarse)]:!text-lg leading-relaxed focus-visible:!ring-0"
                        autoFocus
                    />
                ) : showComparison ? (
                    <div className="flex-1 min-h-0 flex flex-col ui-rise-in" ref={setContentWrap}>
                        <ComparisonView
                            sourceText={sourceText}
                            translatedText={translatedText}
                            srcLang={srcLang}
                            tgtLang={tgtLang}
                            isTranslating={isTranslating}
                        />
                    </div>
                ) : (
                    <div className="flex-1 min-h-0 flex flex-col relative" ref={setContentWrap}>
                        {/* 译文过期提示（原文/设置已修改）：提供非破坏性选择，避免单一 CTA 直接覆盖当前完成稿 */}
                        {isOutdated && !isTranslating && translatedText && (
                            <div
                                data-testid="translation-outdated-banner"
                                className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-warning/10 border-b border-warning/20 text-xs text-warning shrink-0"
                            >
                                <span className="truncate">{t('translation:workbench_ui.outdated_hint')}</span>
                                <div className="flex flex-wrap items-center gap-1 min-w-0 max-w-full">
                                    {onSaveAsNewVersion && (
                                        <DsButton
                                            variant="ghost"
                                            size="sm"
                                            data-testid="translation-outdated-save-new-version-btn"
                                            onClick={onSaveAsNewVersion}
                                            className={cn(coarseHitClassFor24, '!h-6 [@media(pointer:coarse)]:!min-h-0 px-2 text-xs font-medium text-warning hover:bg-warning/15 shrink-0')}
                                        >
                                            {t('translation:workbench_ui.save_as_new_version', { defaultValue: '另存新版本' })}
                                        </DsButton>
                                    )}
                                    {onRetranslate && (
                                        <DsButton
                                            variant="ghost"
                                            size="sm"
                                            data-testid="translation-outdated-retranslate-btn"
                                            onClick={onRetranslate}
                                            className={cn(coarseHitClassFor24, '!h-6 [@media(pointer:coarse)]:!min-h-0 px-2 text-xs text-warning hover:bg-warning/15 shrink-0')}
                                        >
                                            {t('translation:workbench_ui.retranslate_now')}
                                        </DsButton>
                                    )}
                                    {onKeepCurrentTranslation && (
                                        <DsButton
                                            variant="ghost"
                                            size="sm"
                                            data-testid="translation-outdated-keep-current-btn"
                                            onClick={onKeepCurrentTranslation}
                                            className={cn(coarseHitClassFor24, '!h-6 [@media(pointer:coarse)]:!min-h-0 px-2 text-xs text-muted-foreground hover:bg-warning/10 shrink-0')}
                                        >
                                            {t('translation:workbench_ui.keep_current_translation', { defaultValue: '保留当前译文' })}
                                        </DsButton>
                                    )}
                                </div>
                            </div>
                        )}
                        <div className="flex-1 min-h-0 overflow-hidden">
                            <TranslationStreamRenderer
                                content={translatedText}
                                isStreaming={isTranslating}
                                placeholder={t('translation:target_section.placeholder')}
                                showStats={false}
                            />
                        </div>

                        {/* 空态学习者引导副提示：区分尚未输入原文与原文已就绪可快捷键翻译 */}
                        {!translatedText && !isTranslating && (
                            <div
                                data-testid="translation-empty-hint"
                                className="pointer-events-none absolute inset-x-4 bottom-5 flex justify-center"
                            >
                                <span className="text-center text-xs text-muted-foreground/80">
                                    {hasSourceText
                                        ? t('translation:target_section.ready_to_translate', { shortcut: translateShortcut })
                                        : t('translation:target_section.empty_subhint')}
                                </span>
                            </div>
                        )}

                        {/* 评分与正文分开，长译文最后一行仍可读 */}
                        {translatedText && !isTranslating && !isPartialResult && (
                            <div className="shrink-0 flex items-center justify-end px-3 pb-1 opacity-80 group-hover/target:opacity-100 focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity duration-200">
                                <div className="flex items-center">
                                    {[1, 2, 3, 4, 5].map((rating) => {
                                        const isSelected = Boolean(translationQuality && rating <= translationQuality);
                                        return (
                                            <DsButton
                                                key={rating}
                                                variant="ghost"
                                                size="icon"
                                                onClick={() => onRateTranslation(rating)}
                                                aria-pressed={isSelected}
                                                aria-label={t('translation:panel_ux.rate_star', { count: rating })}
                                                className={cn(
                                                    coarseHitClassFor28,
                                                    'h-7 w-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 p-1.5 hover:bg-[var(--interactive-hover)] rounded-full',
                                                )}
                                            >
                                                <Star
                                                    weight={isSelected ? 'fill' : 'regular'}
                                                    className={cn(
                                                        'w-3.5 h-3.5 transition-colors',
                                                        isSelected
                                                            ? 'text-warning'
                                                            : 'text-muted-foreground hover:text-warning'
                                                    )}
                                                />
                                            </DsButton>
                                        );
                                    })}
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
});

TargetPanel.displayName = 'TargetPanel';
