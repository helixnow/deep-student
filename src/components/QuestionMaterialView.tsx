/**
 * 共享材料视图 / 编辑器（issue 491）
 *
 * 一篇阅读文章、一组共用条件或共用图片只存一份材料。材料必须在题目之前
 * 独立展示：单题随机练习、题组连续练习、浏览和列表都复用本组件。
 *
 * - 展示：默认展开（材料是解题必要条件，不默认隐藏），可折叠。
 * - 编辑：独立版本号 OCC；冲突时不覆盖，提示重新载入。
 * - 不使用「卡片套卡片」：材料区块用左侧强调线 + 轻背景区分。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import { invoke } from '@tauri-apps/api/core';
import { matchesPracticeSource } from '@/services/practice/practiceSource';
import type { Question as StoredQuestion } from '@/stores/questionBankStore';
import { QuestionSourceImages } from '@/components/question-bank/QuestionImages';
import { LatexText } from '@/components/LatexText';
import { DsButton } from '@/components/ui/DsButton';
import { Textarea } from '@/components/ui/shad/Textarea';
import {
  ArrowClockwise,
  BookOpen,
  CaretDown,
  CaretRight,
  CircleNotch,
  FloppyDisk,
  Image as ImageIcon,
  PencilSimple,
  WarningCircle,
} from '@phosphor-icons/react';
import {
  normalizeQuestionImageRole,
  reloadQuestionMaterial,
  updateQuestionMaterial,
  type Question,
  type QuestionMaterial,
} from '@/api/questionBankApi';
import {
  loadQuestionImageUrls,
  QUESTION_IMAGE_LOAD_ERROR,
} from '@/components/questionImageLoader';
import {
  ProgressCommandCoalescer,
  prepareFaithfulHtmlMaterial,
} from '@/utils/faithfulHtmlMaterialAndCoalescer';
import { getErrorMessage } from '@/utils/errorUtils';

const HTML_MATERIAL_BLOCK_RE = /<(?:table|div|section|article|p|ul|ol|h[1-6]|blockquote|pre|style)\b/i;

const materialProgressCoalescer = new ProgressCommandCoalescer<number>({
  debounceMs: 400,
  maxDelayMs: 1000,
  send: () => Promise.resolve(),
});

export interface QuestionMaterialViewProps {
  materials: QuestionMaterial[];
  /** edit：显示材料编辑入口（题目集可写时） */
  mode?: 'view' | 'edit';
  question?: Question;
  disabled?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onReloaded?: (material: QuestionMaterial) => void;
  /** 是否允许展示共享材料中的 answer 配图（浏览模式或交卷/揭示答案后开启） */
  canRevealAnswer?: boolean;
  /** 材料更新成功（version 已递增）；宿主据此刷新受影响题目 */
  onUpdated?: (material: QuestionMaterial) => void | Promise<void>;
  /** 列表内嵌时使用更紧凑的间距 */
  compact?: boolean;
  className?: string;
}

/**
 * 列表分组：连续同组题目只在第一题前渲染一次材料。
 *
 * 独立题（groupId 为空）各自展示自己的材料；同一 groupId 的连续题目共用
 * 一次材料区块。返回 true 表示当前题应渲染材料头部。
 */
export function shouldRenderMaterialHeader(
  current: Pick<Question, 'id' | 'groupId' | 'materials'>,
  previous: Pick<Question, 'id' | 'groupId' | 'materials'> | null | undefined,
): boolean {
  if (!current.materials || current.materials.length === 0) return false;
  if (!current.groupId) return true;
  return previous?.groupId !== current.groupId;
}

/** 列表展示分组：连续同组题目合并，独立题各自成组（groupId=null） */
export interface QuestionDisplayGroup {
  /** 稳定键：真实 groupId，或独立题的 question id */
  key: string;
  groupId: string | null;
  label: string | null;
  materials: QuestionMaterial[];
  questionIds: string[];
  /** 该组第一题在传入数组中的下标 */
  startIndex: number;
}

/**
 * 按展示顺序把题目折叠为连续分组。
 *
 * 只做确定性合并：相同且非空的 groupId 必须相邻才合并；独立题不猜组。
 * 材料按 id 去重，取组内首个题目携带的完整材料定义。
 */
export function buildDisplayGroups(
  questions: Array<Pick<Question, 'id' | 'groupId' | 'groupLabel' | 'materials'>>,
): QuestionDisplayGroup[] {
  const groups: QuestionDisplayGroup[] = [];
  const materialIds = new Map<string, Set<string>>();

  questions.forEach((question, index) => {
    const groupId = question.groupId ?? null;
    const last = groups[groups.length - 1];
    const canAppend = groupId !== null && last?.groupId === groupId;

    if (canAppend) {
      last.questionIds.push(question.id);
      const seen = materialIds.get(last.key)!;
      for (const material of question.materials ?? []) {
        if (material?.id && !seen.has(material.id)) {
          seen.add(material.id);
          last.materials.push(material);
        }
      }
      return;
    }

    const key = groupId ?? `question:${question.id}`;
    const seen = new Set<string>();
    const materials: QuestionMaterial[] = [];
    for (const material of question.materials ?? []) {
      if (material?.id && !seen.has(material.id)) {
        seen.add(material.id);
        materials.push(material);
      }
    }
    materialIds.set(key, seen);
    groups.push({
      key,
      groupId,
      label: question.groupLabel ?? null,
      materials,
      questionIds: [question.id],
      startIndex: index,
    });
  });

  return groups;
}

interface MaterialImageGridProps {
  images: QuestionMaterial['images'];
  urls: Record<string, string>;
}

const MaterialImageGrid: React.FC<MaterialImageGridProps> = ({ images, urls }) => {
  const { t } = useTranslation('exam_sheet');
  if (images.length === 0) return null;
  return (
    <div className="mt-2 grid gap-2 sm:grid-cols-2">
      {images.map((image) => {
        const url = urls[image.id];
        const failed = url === QUESTION_IMAGE_LOAD_ERROR;
        return (
          <div
            key={image.id}
            className="overflow-hidden rounded-md border border-border/35 bg-muted/20"
          >
            {!url ? (
              <div className="flex h-24 items-center justify-center text-muted-foreground">
                <CircleNotch size={16} className="animate-spin" />
              </div>
            ) : failed ? (
              <div className="flex h-24 items-center justify-center gap-1.5 px-2 text-xs text-muted-foreground">
                <ImageIcon size={14} />
                <span className="truncate">
                  {t('materials.imageUnavailable', { defaultValue: '材料图片暂不可用：{{name}}', name: image.name })}
                </span>
              </div>
            ) : (
              <img
                src={url}
                alt={image.name}
                className="max-h-56 w-full object-contain"
                loading="lazy"
              />
            )}
          </div>
        );
      })}
    </div>
  );
};

// Old snapshots have no row revision. Verify all editable fields before
// using a live timestamp, then let the transaction check that timestamp.
export async function readLegacyMaterialQuestion(question: Question, examId?: string | null) {
  const live = await invoke<StoredQuestion | null>('qbank_get_question', { questionId: question.id });
  if (!live?.updated_at || !matchesPracticeSource(question, examId ?? live.exam_id, live)
      || (live.explanation ?? '') !== (question.explanation ?? '')
      || (live.user_note ?? '') !== (question.userNote ?? '')
      || (live.difficulty ?? '') !== (question.difficulty ?? '')
      || JSON.stringify(live.tags ?? []) !== JSON.stringify(question.tags ?? [])) {
    throw new Error('QBANK_CONFLICT');
  }
  return live;
}

interface MaterialEditorProps {
  material: QuestionMaterial;
  question?: Question;
  disabled?: boolean;
  onDraftChange: (id: string, dirty: boolean) => void;
  onCancel: () => void;
  onSaved: (material: QuestionMaterial) => void;
  onReloaded: (material: QuestionMaterial) => void;
}

const MaterialEditor: React.FC<MaterialEditorProps> = ({
  material, question, disabled, onDraftChange, onCancel, onSaved, onReloaded,
}) => {
  const { t } = useTranslation('exam_sheet');
  const [base, setBase] = useState({ material, question });
  const [draft, setDraft] = useState(material.content);
  const [pending, setPending] = useState<'save' | 'reload' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const errorId = React.useId();
  const versionId = React.useId();
  const busy = disabled || !!pending;
  const dirty = draft !== base.material.content;
  const conflict = t('materials.versionConflict', {
    defaultValue: '材料已被其他修改更新，请重新载入后再保存（你的草稿仍在）。',
  });

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    onDraftChange(material.id, dirty || !!pending);
  }, [dirty, pending, material.id, onDraftChange]);
  useEffect(() => () => onDraftChange(material.id, false), [material.id, onDraftChange]);

  // A draft belongs to both revisions it started from. A props refresh may
  // advance a pristine editor, but must never rebase an unconfirmed edit.
  useEffect(() => {
    if (dirty || pending) return;
    setBase({ material, question });
    setDraft(material.content);
  }, [dirty, pending, material, question]);

  const handleReload = async () => {
    if (busy) return;
    setPending('reload');
    try {
      if (!question && error === conflict && material.version === base.material.version) {
        window.dispatchEvent(new CustomEvent('qbank:refresh'));
        return;
      }
      const latest = question ? await reloadQuestionMaterial(question, material.id) : material;
      if (!input.current) return;
      setBase({ material: latest, question });
      setDraft(latest.content);
      setError(null);
      onReloaded(latest);
      if (input.current.parentElement?.contains(document.activeElement)) input.current.focus();
    } catch (err) {
      setError(getErrorMessage(err).includes('CONFLICT') ? conflict : t('learningHub:error.loadFailedRetry'));
    } finally {
      setPending(null);
    }
  };

  const handleSave = async () => {
    if (busy) return;
    const content = draft.trim();
    if (!content) {
      setError(t('materials.emptyContent', { defaultValue: '材料内容不能为空' }));
      input.current?.focus();
      return;
    }
    setPending('save');
    setError(null);
    try {
      let original = base.material;
      let source = base.question;
      if (source && !source.updatedAt) {
        const row = await readLegacyMaterialQuestion(source);
        source = { ...source, updatedAt: row.updated_at };
      }
      if (!Number.isSafeInteger(original.version) && source) {
        // Historical snapshots can lack a revision. Never borrow a version
        // from a different passage just to make an old edit go through.
        const live = await reloadQuestionMaterial(source, original.id);
        if (live.content !== original.content || JSON.stringify(live.images) !== JSON.stringify(original.images)) {
          throw new Error('QBANK_CONFLICT');
        }
        original = live;
      }
      if (!input.current) return;
      const updated = await updateQuestionMaterial(original.id, content, original.version, source);
      if (input.current) onSaved(updated);
    } catch (err: unknown) {
      const message = getErrorMessage(err);
      const changed = /version|conflict|stale|concurrent/i.test(message);
      if (changed && !question) window.dispatchEvent(new CustomEvent('qbank:refresh'));
      setError(changed ? conflict : message);
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="mt-2 space-y-2">
      <Textarea
        ref={input}
        readOnly={busy}
        aria-busy={!!pending}
        aria-invalid={!!error}
        aria-describedby={error ? `${versionId} ${errorId}` : versionId}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        rows={Math.min(12, Math.max(3, draft.split('\n').length + 1))}
        className="min-h-24 text-sm"
        aria-label={t('materials.editLabel', { defaultValue: '编辑共享材料' })}
      />
      {error && (
        <div role="alert" id={errorId} className="flex items-start gap-1.5 text-xs text-destructive [overflow-wrap:anywhere]">
          <WarningCircle size={14} className="mt-0.5 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <DsButton
          size="sm"
          onClick={() => void handleSave()}
          aria-disabled={busy}
          aria-busy={pending === 'save'}
          className="aria-disabled:opacity-50"
        >
          {pending === 'save' ? <CircleNotch size={14} className="mr-1.5 animate-spin" /> : <FloppyDisk size={14} className="mr-1.5" />}
          {t('common:save', { defaultValue: '保存' })}
        </DsButton>
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => void handleReload()}
          aria-disabled={busy}
          aria-busy={pending === 'reload'}
        >
          {pending === 'reload' ? <CircleNotch size={14} className="mr-1.5 animate-spin" /> : <ArrowClockwise size={14} className="mr-1.5" aria-hidden="true" />}
          {t('materials.reload', { defaultValue: '重新载入' })}
        </DsButton>
        <DsButton
          variant="ghost"
          size="sm"
          onClick={onCancel}
          disabled={busy}
        >
          {t('common:cancel', { defaultValue: '取消' })}
        </DsButton>
        <span id={versionId} className="ml-auto text-xs font-mono tabular-nums text-muted-foreground">
          {Number.isSafeInteger(base.material.version) && t('materials.version', {
            defaultValue: '版本 {{version}}', version: base.material.version,
          })}
        </span>
      </div>
    </div>
  );
};

function newerMaterial(previous: QuestionMaterial, incoming: QuestionMaterial) {
  return Number.isSafeInteger(previous.version)
    && (!Number.isSafeInteger(incoming.version) || previous.version > incoming.version)
    ? previous : incoming;
}

const MaterialBlock: React.FC<Omit<QuestionMaterialViewProps, 'materials'> & {
  material: QuestionMaterial;
  onDraftChange: MaterialEditorProps['onDraftChange'];
}> = ({ material, question, mode, disabled, onDraftChange, canRevealAnswer = false, compact, onUpdated, onReloaded }) => {
  const { t } = useTranslation('exam_sheet');
  const [expanded, setExpanded] = useState(true);
  const [editing, setEditing] = useState(false);
  const [faithfulHtmlOpen, setFaithfulHtmlOpen] = useState(false);
  const [editedMaterial, setLocalMaterial] = useState(material);
  // History and saved practice papers own their exact snapshots.
  const localMaterial = mode === 'view' ? material : editedMaterial;
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const bodyId = React.useId();
  const returnFocus = useRef(false);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const loadTokenRef = useRef(0);

  const hasStructuredHtml = useMemo(
    () => HTML_MATERIAL_BLOCK_RE.test(localMaterial.content || ''),
    [localMaterial.content],
  );

  const preparedFaithfulHtml = useMemo(() => {
    if (!hasStructuredHtml) return null;
    try {
      return prepareFaithfulHtmlMaterial(localMaterial.content, { allowRemoteResources: false });
    } catch {
      return null;
    }
  }, [hasStructuredHtml, localMaterial.content]);

  useEffect(() => {
    setLocalMaterial(previous => newerMaterial(previous, material));
    setFaithfulHtmlOpen(false);
  }, [material]);

  const visibleMaterialImages = useMemo(
    () =>
      (localMaterial.images ?? []).filter((image) => {
        const role = normalizeQuestionImageRole((image as { role?: string | null }).role);
        if (role === 'source') return false;
        if (role === 'answer') return Boolean(canRevealAnswer);
        return true;
      }),
    [canRevealAnswer, localMaterial.images],
  );

  useEffect(() => {
    if (!expanded || visibleMaterialImages.length === 0) return;
    const token = ++loadTokenRef.current;
    void loadQuestionImageUrls(visibleMaterialImages).then((urls) => {
      if (loadTokenRef.current === token) setImageUrls(urls);
    });
  }, [expanded, visibleMaterialImages]);

  const closeEditor = () => {
    returnFocus.current = !!body.current?.contains(document.activeElement);
    setEditing(false);
  };
  useEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false;
      editButton.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  const refresh = async (updated: QuestionMaterial) => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onUpdated?.(updated);
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section
      className={cn(
        'min-w-0 [overflow-wrap:anywhere] rounded-r-xl border-l-2 border-primary/35 bg-foreground/[0.025] pl-3.5 pr-3 text-sm',
        compact ? 'py-2' : 'py-2.5',
      )}
      aria-label={t('materials.sectionLabel', { defaultValue: '共享材料' })}
      data-question-material-id={localMaterial.id}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <DsButton
          size="sm"
          variant="ghost"
          onClick={() => setExpanded((value) => !value)}
          className="min-w-0 max-w-full gap-1.5 !px-0 text-foreground/80 hover:text-foreground"
          aria-expanded={expanded}
          aria-controls={expanded || editing ? bodyId : undefined}
        >
          {expanded ? <CaretDown size={12} className="text-muted-foreground" /> : <CaretRight size={12} className="text-muted-foreground" />}
          <BookOpen size={13} className="text-primary/80" aria-hidden="true" />
          <span className="truncate">{t('materials.title', { defaultValue: '共享材料' })}</span>
        </DsButton>
        {preparedFaithfulHtml && !editing && (
          <DsButton
            variant="ghost"
            size="sm"
            aria-pressed={faithfulHtmlOpen}
            data-testid="toggle-faithful-html-material"
            onClick={() => {
              const next = !faithfulHtmlOpen;
              setExpanded(true);
              setFaithfulHtmlOpen(next);
              materialProgressCoalescer.enqueue({
                scopeId: 'qbank-materials',
                resourceId: localMaterial.id,
                field: 'unitCount',
                value: preparedFaithfulHtml.materialBlocks.length,
              });
            }}
            className="ml-auto !px-1.5 text-caption text-muted-foreground hover:text-foreground"
          >
            {faithfulHtmlOpen
              ? t('materials.plainView', { defaultValue: '标准视图' })
              : t('materials.faithfulHtmlView', { defaultValue: '保真 HTML' })}
          </DsButton>
        )}
        {mode === 'edit' && !editing && (
          <DsButton
            variant="ghost"
            size="sm"
            ref={editButton}
            disabled={disabled}
            onClick={() => {
              setExpanded(true);
              setEditing(true);
            }}
            className={cn(
              '!px-1.5 text-caption text-muted-foreground hover:text-foreground',
              !preparedFaithfulHtml && 'ml-auto',
            )}
          >
            <PencilSimple size={12} className="mr-1" />
            {t('materials.edit', { defaultValue: '编辑材料' })}
          </DsButton>
        )}
      </div>

      {refreshFailed && (
        <div role="alert" className="flex flex-wrap items-center gap-1.5 text-xs text-destructive">
          <span>{t('common:messages.success.saved')} · {t('learningHub:error.refreshFailedRetry')}</span>
          <DsButton size="sm" variant="ghost" disabled={refreshing} onClick={() => void refresh(localMaterial)}>
            {t('common:retry')}
          </DsButton>
        </div>
      )}
      {(expanded || editing) && (
        <div ref={body} id={bodyId} hidden={!expanded} className={cn('mt-1.5', compact && 'text-ui')}>
          {editing ? (
            <MaterialEditor
              material={localMaterial}
              question={question}
              disabled={disabled || refreshing}
              onDraftChange={onDraftChange}
              onCancel={closeEditor}
              onReloaded={(updated) => {
                setLocalMaterial(previous => newerMaterial(previous, updated));
                onReloaded?.(updated);
              }}
              onSaved={(updated) => {
                setLocalMaterial(previous => newerMaterial(previous, updated));
                closeEditor();
                void refresh(updated);
              }}
            />
          ) : (
            <>
              {faithfulHtmlOpen && preparedFaithfulHtml ? (
                <iframe
                  data-testid="faithful-html-material-iframe"
                  data-material-units={preparedFaithfulHtml.materialBlocks.length}
                  sandbox={preparedFaithfulHtml.sandboxAttribute}
                  srcDoc={preparedFaithfulHtml.html}
                  title={t('materials.title', { defaultValue: '共享材料' })}
                  className="min-h-32 w-full rounded border border-border/35 bg-background"
                />
              ) : (
                <LatexText
                  content={localMaterial.content}
                  className="prose prose-sm dark:prose-invert max-w-none whitespace-pre-wrap leading-relaxed"
                />
              )}
              <MaterialImageGrid images={visibleMaterialImages} urls={imageUrls} />
              <QuestionSourceImages key={localMaterial.id} images={localMaterial.images} />
              {localMaterial.source_refs && localMaterial.source_refs.length > 0 && (
                <div className="mt-1 text-caption text-muted-foreground">
                  {t('materials.source', { defaultValue: '来源：' })}
                  {localMaterial.source_refs.map((ref, index) => (
                    <span key={`${ref.source_id}-${ref.page ?? 'x'}-${index}`} className="mr-1.5 font-mono tabular-nums">
                      {ref.source_id}
                      {ref.page != null ? ` · p.${ref.page}` : ''}
                    </span>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
};

/** 渲染一道题/一个题组的共享材料（列表内按分组只渲染一次） */
export const QuestionMaterialView: React.FC<QuestionMaterialViewProps> = ({
  materials,
  mode = 'view',
  question,
  disabled,
  onDirtyChange,
  onReloaded,
  canRevealAnswer = false,
  onUpdated,
  compact = false,
  className,
}) => {
  const dirtyIds = useRef(new Set<string>());
  const onDraftChange = useCallback((id: string, dirty: boolean) => {
    if (dirty) dirtyIds.current.add(id);
    else dirtyIds.current.delete(id);
    onDirtyChange?.(dirtyIds.current.size > 0);
  }, [onDirtyChange]);

  const visible = useMemo(
    () => materials.filter((material) => material && material.id),
    [materials],
  );
  if (visible.length === 0) return null;
  return (
    <div className={cn('space-y-1.5', className)} data-question-materials="true">
      {visible.map((material) => (
        <MaterialBlock
          key={JSON.stringify([question?.id, material.id, mode])}
          material={material}
          question={question}
          disabled={disabled}
          onDraftChange={onDraftChange}
          onReloaded={onReloaded}
          mode={mode}
          canRevealAnswer={canRevealAnswer}
          compact={compact}
          onUpdated={onUpdated}
        />
      ))}
    </div>
  );
};

export default QuestionMaterialView;
