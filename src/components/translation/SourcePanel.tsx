import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24, coarseHitClassFor28, coarseHitClassFor32 } from '@/components/ui/coarseHit';
import { Textarea } from '../ui/shad/Textarea';
import { CommonTooltip } from '../shared/CommonTooltip';
import { CircleNotch, FileArrowUp, Lightning, TextAa, Trash, X } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import UnifiedDragDropZone, { FILE_TYPES } from '../shared/UnifiedDragDropZone';

interface SourcePanelProps {
    split?: boolean;
    sourceText: string;
    setSourceText: (text: string) => void;
    onCompositionChange?: (composing: boolean) => void;
    sourceMaxChars?: number;
    isSourceOverLimit?: boolean;
    editingTarget?: boolean;
    hasTranslation?: boolean;
    isTranslating: boolean;
    isImporting?: boolean;
    onFilesDropped: (files: File[]) => void;
    onClear: () => void;
    onTranslate: () => void;
    onCancelTranslation: () => void;
    sourceCharCount: number;
    /** 挂载时是否自动聚焦输入框（触屏设备自动跳过，避免弹出键盘） */
    autoFocus?: boolean;
}

const isMacLike = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);
const TRANSLATE_SHORTCUT = isMacLike ? '⌘ + Enter' : 'Ctrl + Enter';

const PASTE_HINT_DURATION_MS = 4000;
const CLEAR_CONFIRM_TIMEOUT_MS = 8000;

const isCoarsePointer = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;

/**
 * 原文输入面板
 *
 * 语向选择/互换已上移到 TranslationMain 顶部工具栏（DeepL 式居中布局），
 * 本面板专注输入体验：拖拽上传、字数统计、内联清空确认、粘贴即翻提示。
 * 滚动契约：textarea 挂 data-translation-scroll="source"，供同步滚动识别。
 */
export const SourcePanel = React.forwardRef<HTMLTextAreaElement, SourcePanelProps>(({
    split = false,
    sourceText,
    setSourceText,
    onCompositionChange,
    sourceMaxChars,
    isSourceOverLimit,
    editingTarget = false,
    hasTranslation = false,
    isTranslating,
    isImporting = false,
    onFilesDropped,
    onClear,
    onTranslate,
    onCancelTranslation,
    sourceCharCount,
    autoFocus = false,
}, ref) => {
    const { t } = useTranslation(['translation', 'common']);

    const isNearLimit = Boolean(
        sourceMaxChars && !isSourceOverLimit && sourceCharCount > sourceMaxChars * 0.9
    );

    // ===== 自动聚焦（合并转发 ref，触屏跳过避免键盘弹出） =====
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const setTextareaRef = useCallback((node: HTMLTextAreaElement | null) => {
        textareaRef.current = node;
        if (typeof ref === 'function') ref(node);
        else if (ref) (ref as React.MutableRefObject<HTMLTextAreaElement | null>).current = node;
    }, [ref]);

    useEffect(() => {
        if (!autoFocus || isCoarsePointer()) return;
        const el = textareaRef.current;
        if (!el || document.activeElement === el) return;
        el.focus({ preventScroll: true });
        const end = el.value.length;
        try {
            el.setSelectionRange(end, end);
        } catch {
            // 某些 webview 对 setSelectionRange 抛错，忽略即可
        }
    }, [autoFocus]);

    // ===== 内联清空确认（替代模态确认框） =====
    const [confirmingClear, setConfirmingClear] = useState(false);
    const confirmTimerRef = useRef<number | null>(null);
    const mobileClearRef = useRef<HTMLButtonElement>(null);
    const desktopClearRef = useRef<HTMLButtonElement>(null);
    const clearOrigin = useRef<typeof mobileClearRef | null>(null);

    useEffect(() => {
        const origin = clearOrigin.current;
        if (!origin) return;
        // Focus the safe action in the same toolbar, without stealing focus back after a timeout.
        if (confirmingClear || document.activeElement === document.body) origin.current?.focus();
        if (!confirmingClear) clearOrigin.current = null;
    }, [confirmingClear]);

    const dismissClearConfirm = useCallback(() => {
        setConfirmingClear(false);
        if (confirmTimerRef.current !== null) {
            window.clearTimeout(confirmTimerRef.current);
            confirmTimerRef.current = null;
        }
    }, []);

    const requestClear = useCallback((origin: typeof mobileClearRef) => {
        clearOrigin.current = origin;
        setConfirmingClear(true);
        if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = window.setTimeout(() => {
            setConfirmingClear(false);
            confirmTimerRef.current = null;
        }, CLEAR_CONFIRM_TIMEOUT_MS);
    }, []);

    const confirmClear = useCallback(() => {
        dismissClearConfirm();
        onClear();
    }, [dismissClearConfirm, onClear]);

    // ===== 粘贴即翻提示 =====
    const [showPasteHint, setShowPasteHint] = useState(false);
    const pasteTimerRef = useRef<number | null>(null);

    const handlePaste = useCallback(() => {
        setShowPasteHint(true);
        if (pasteTimerRef.current !== null) window.clearTimeout(pasteTimerRef.current);
        pasteTimerRef.current = window.setTimeout(() => {
            setShowPasteHint(false);
            pasteTimerRef.current = null;
        }, PASTE_HINT_DURATION_MS);
    }, []);

    useEffect(() => {
        if (isTranslating || editingTarget) {
            setShowPasteHint(false);
            dismissClearConfirm();
        }
    }, [isTranslating, editingTarget, dismissClearConfirm]);

    useEffect(() => () => {
        if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
        if (pasteTimerRef.current !== null) window.clearTimeout(pasteTimerRef.current);
    }, []);

    // ===== 空状态：示例快捷入口 =====
    const sampleTexts = [
        { text: t('translation:workbench_core.sample_en'), language: t('translation:languages.en') },
        { text: t('translation:workbench_core.sample_zh'), language: t('translation:languages.zh-CN') },
    ];

    const handleSampleClick = useCallback((sample: string) => {
        setSourceText(sample);
        const el = textareaRef.current;
        if (el && !isCoarsePointer()) {
            el.focus({ preventScroll: true });
        }
    }, [setSourceText]);

    const charCounter = (
        <span
            className={cn(
                'text-xs font-mono tabular-nums whitespace-nowrap transition-colors',
                isSourceOverLimit
                    ? 'text-destructive font-medium'
                    : isNearLimit
                        ? 'text-warning'
                        : 'text-muted-foreground/75'
            )}
            title={isNearLimit || isSourceOverLimit ? t('translation:panel_ux.near_limit') : undefined}
        >
            {sourceCharCount.toLocaleString()}
            {sourceMaxChars ? ` / ${sourceMaxChars.toLocaleString()}` : ''}
        </span>
    );

    const clearControl = (buttonRef: typeof mobileClearRef) => editingTarget ? null : confirmingClear ? (
        <div
            className="flex items-center gap-1 rounded-md bg-destructive/10 pl-2 pr-0.5 py-0.5 text-xs text-destructive"
            role="alertdialog"
            aria-label={t('translation:panel_ux.clear_confirm')}
            onKeyDown={event => {
                if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                dismissClearConfirm();
            }}
        >
            <span className="whitespace-nowrap">{t('translation:panel_ux.clear_confirm')}</span>
            <DsButton
                variant="ghost"
                size="sm"
                onClick={confirmClear}
                className={cn(coarseHitClassFor24, 'h-6 px-1.5 text-destructive hover:bg-destructive/15 font-medium [@media(pointer:coarse)]:!min-h-0')}
            >
                {t('translation:actions.clear')}
            </DsButton>
            <DsButton
                variant="ghost"
                size="icon"
                ref={buttonRef}
                onClick={dismissClearConfirm}
                className={cn(coarseHitClassFor24, 'h-6 w-6 text-destructive/70 hover:text-destructive [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0')}
                aria-label={t('common:cancel')}
            >
                <X size={12} />
            </DsButton>
        </div>
    ) : (
        <CommonTooltip content={t('translation:actions.clear')}>
            <DsButton
                variant="ghost"
                size="icon"
                ref={buttonRef}
                onClick={() => requestClear(buttonRef)}
                disabled={isTranslating || (!sourceText && !hasTranslation)}
                className={cn(coarseHitClassFor28, 'h-7 w-7 [@media(pointer:coarse)]:!min-h-0 [@media(pointer:coarse)]:!min-w-0 text-muted-foreground/60 hover:text-destructive')}
                aria-label={t('translation:actions.clear')}
            >
                <Trash size={14} />
            </DsButton>
        </CommonTooltip>
    );

    return (
        <div className={cn(
            '@container/source-panel flex flex-col h-full min-h-0 flex-1 basis-1/2 min-w-0 border-border/35 bg-background relative group/source',
            split ? 'border-r' : 'border-b'
        )}>
            {/* 移动端紧凑操作行（桌面端不设独立面板小顶栏，与底部操作栏合一） */}
            <div className="md:hidden flex items-center justify-between px-3 min-h-11 border-b border-border/25 bg-background/60 shrink-0">
                <span className={cn('text-xs text-muted-foreground items-center gap-1 min-w-0 truncate', confirmingClear ? 'hidden' : 'flex')}>
                    <TextAa size={13} className="shrink-0" />
                    {charCounter}
                </span>
                <div className="flex flex-1 items-center justify-end gap-0.5 shrink-0">
                    {(sourceText || hasTranslation) && !isTranslating && clearControl(mobileClearRef)}
                    {confirmingClear ? null : isTranslating ? (
                        <DsButton
                            variant="ghost"
                            size="sm"
                            title={t('common:cancel') + ' · Esc'}
                            onClick={onCancelTranslation}
                            className={cn(coarseHitClassFor32, 'h-8 [@media(pointer:coarse)]:!min-h-0 px-2 text-muted-foreground')}
                        >
                            <X size={14} className="mr-1" />
                            {t('common:cancel')}
                        </DsButton>
                    ) : (
                        <DsButton
                            variant="ghost"
                            size="sm"
                            onClick={onTranslate}
                            disabled={isImporting || editingTarget || !sourceText.trim()}
                            className={cn(coarseHitClassFor32, 'h-8 [@media(pointer:coarse)]:!min-h-0 px-2 text-primary font-medium')}
                        >
                            {t('translation:actions.translate')}
                        </DsButton>
                    )}
                </div>
            </div>

            {/* 输入区 */}
            <div className="flex-1 min-h-0 flex flex-col relative overflow-hidden" aria-busy={isImporting}>
                <input
                    ref={fileInputRef}
                    type="file"
                    hidden
                    accept=".pdf,.docx,.txt,.md,.png,.jpg,.jpeg,.webp"
                    onChange={event => {
                        const file = event.currentTarget.files?.[0];
                        event.currentTarget.value = '';
                        if (!file) return;
                        // The empty-state trigger disappears when parsing succeeds.
                        if (!isCoarsePointer()) textareaRef.current?.focus({ preventScroll: true });
                        onFilesDropped([file]);
                    }}
                />
                <UnifiedDragDropZone
                    zoneId="translate-upload"
                    onFilesDropped={onFilesDropped}
                    acceptedFileTypes={[FILE_TYPES.IMAGE, FILE_TYPES.DOCUMENT]}
                    maxFiles={1}
                    maxFileSize={50 * 1024 * 1024}
                    className="flex-1 min-h-0 flex flex-col"
                >
                    <Textarea
                        ref={setTextareaRef}
                        value={sourceText}
                        onChange={(e) => setSourceText(e.target.value)}
                        onCompositionStart={() => onCompositionChange?.(true)}
                        onCompositionEnd={() => onCompositionChange?.(false)}
                        onBlur={() => onCompositionChange?.(false)}
                        onPaste={handlePaste}
                        placeholder={t('translation:source_section.placeholder')}
                        data-translation-scroll="source"
                        aria-label={t('translation:source_section.title')}
                        className="flex-1 !min-h-0 !resize-none px-4 pt-4 pb-2 !text-base [@media(pointer:coarse)]:!text-lg leading-relaxed !border-0 !shadow-none !rounded-none !bg-transparent focus:!ring-0 focus:!ring-offset-0 focus-visible:!ring-0 focus-visible:!ring-offset-0 focus:!outline-none focus-visible:!outline-none selection:bg-primary/20"
                    />
                </UnifiedDragDropZone>

                {/* 空状态引导：示例快捷入口 + 拖拽提示（不拦截输入区点击） */}
                {!sourceText && !isTranslating && (
                    <div className="mx-4 mb-2 flex max-h-[58%] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 overflow-y-auto ui-fade-in">
                        <DsButton
                            variant="ghost"
                            size="sm"
                            type="button"
                            onClick={() => fileInputRef.current?.click()}
                            disabled={editingTarget}
                            className="max-w-full gap-1.5 px-1 text-xs text-primary [@media(pointer:coarse)]:!min-h-11"
                        >
                            {isImporting
                                ? <CircleNotch size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                                : <FileArrowUp size={15} aria-hidden="true" />}
                            {t('translation:source_section.upload_file')}
                        </DsButton>
                        <span className="flex items-center gap-1.5 text-xs text-muted-foreground/70 select-none">
                            <Lightning size={12} className="shrink-0" />
                            {t('translation:workbench_core.samples_label')}
                        </span>
                        <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-0.5">
                            {sampleTexts.map(({ text, language }) => (
                                <DsButton
                                    variant="ghost"
                                    size="sm"
                                    key={text}
                                    title={text}
                                    type="button"
                                    onClick={() => handleSampleClick(text)}
                                    className={cn(
                                        coarseHitClassFor28,
                                        'max-w-full !justify-start !px-0 text-xs text-muted-foreground hover:text-foreground',
                                    )}
                                >
                                    <span className="md:hidden">{language}</span>
                                    <span className="hidden md:block truncate">{text}</span>
                                </DsButton>
                            ))}
                        </div>
                        <span className="hidden md:flex basis-full items-center gap-1.5 text-xs text-muted-foreground/50 select-none">
                            {t('translation:workbench_core.drop_hint_inline')}
                        </span>
                    </div>
                )}

                {/* 粘贴即翻提示 */}
                {showPasteHint && !isTranslating && sourceText.trim() && (
                    <div className="pointer-events-none absolute bottom-6 left-1/2 -translate-x-1/2 rounded-full border border-border/35 bg-card px-3 py-1 text-xs text-muted-foreground shadow-sm whitespace-nowrap ui-fade-in">
                        {t('translation:panel_ux.paste_hint', { shortcut: TRANSLATE_SHORTCUT })}
                    </div>
                )}
            </div>

            {/* 左右对照时将桌面操作行与译文顶栏对齐，上下布局仍保留底栏。 */}
            <div className={cn(
                'hidden md:flex items-center justify-between shrink-0',
                split
                    ? 'order-first h-10 [@media(pointer:coarse)]:h-11 gap-1.5 px-3 border-b border-border/35'
                    : 'flex-wrap px-4 py-2 gap-3 border-t border-border/25'
            )}>
                <div className="flex items-center gap-2 min-w-0">
                    {(!split || !confirmingClear) && (
                        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                            {split && (
                                <span className="hidden @[390px]/source-panel:flex items-center gap-1.5 shrink-0">
                                    <TextAa size={13} aria-hidden="true" />
                                    {t('translation:source_section.title')} ·
                                </span>
                            )}
                            <span className="truncate">{charCounter}</span>
                        </span>
                    )}
                    {clearControl(desktopClearRef)}
                </div>
                {isTranslating ? (
                    <DsButton
                        variant="default"
                        size="sm"
                        onClick={onCancelTranslation}
                        title={t('common:cancel') + ' · Esc'}
                        className={split ? 'shrink-0 !h-7 px-2' : 'min-w-[108px]'}
                    >
                        <X size={14} className="mr-1.5" />
                        {t('common:cancel')}
                    </DsButton>
                ) : (
                    <DsButton
                        variant="primary"
                        size="sm"
                        onClick={onTranslate}
                        disabled={isImporting || editingTarget || !sourceText.trim()}
                        className={split ? cn('shrink-0 !h-7 px-2', confirmingClear && 'hidden') : 'min-w-[108px]'}
                        title={`${t('translation:actions.translate')} · ${TRANSLATE_SHORTCUT}`}
                    >
                        {t('translation:actions.translate')}
                        <kbd className={cn('ml-2 hidden text-2xs font-mono opacity-60 tracking-tight', split ? '@[330px]/source-panel:inline' : 'md:inline')}>
                            {isMacLike ? '⌘↵' : 'Ctrl↵'}
                        </kbd>
                    </DsButton>
                )}
            </div>
        </div>
    );
});

SourcePanel.displayName = 'SourcePanel';
