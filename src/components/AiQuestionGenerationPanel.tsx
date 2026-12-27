/**
 * AI 出题面板（MVP）
 *
 * 流程：参数面板（题量/题型分布/难度/知识点/变式开关）→ 流式生成（展示原始输出）
 * → 预览草稿（逐题勾选/剔除）→ 确认入库（qbank_batch_create_questions，
 * source_type=ai_generated）。
 *
 * 设计依据：docs/dev/ai-question-generation-feasibility-2026-09-07.md §四 MVP。
 */

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog, DsDialogHeader, DsDialogTitle, DsDialogBody, DsDialogFooter } from '@/components/ui/DsDialog';
import { AppSelect, AppMenu, AppMenuTrigger, AppMenuContent, AppMenuItem } from '@/components/ui/app-menu';
import {
  CircleNotch,
  Sparkle,
  WarningCircle,
  CheckCircle,
  FileText,
  Notebook,
  GearSix,
  X,
  Plus,
  CaretDown,
} from '@phosphor-icons/react';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { LatexText } from '@/components/LatexText';
import {
  useQbankAiGeneration,
  formatQbankGenerationError,
  isUnconfiguredModelError,
  type GeneratedQuestionDraft,
} from '@/hooks/useQbankAiGeneration';
import { extractAuthoringDraftAttribution } from '@/types/qbankGeneration';
import { formatAuthoringDraftSource } from '@/utils/qbankAttribution';
import { useQbankGenerationStore } from '@/stores/qbankGenerationStore';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { getErrorMessage } from '@/utils/errorUtils';
import SmilesText from '@/components/SmilesText';
import {
  UnifiedModelSelector,
  type UnifiedModelInfo,
} from '@/components/shared/UnifiedModelSelector';
import { OverlayLayerProvider } from '@/components/shared/OverlayLayer';
import { Z_INDEX } from '@/config/zIndex';
import { TauriAPI } from '@/utils/tauriApi';
import type { ApiConfig } from '@/types';
import type { QuestionType, Difficulty, Question } from '@/api/questionBankApi';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { buildCreateParams } from '@/utils/qbankDraftToParams';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { buildFileAccept } from '@/utils/fileAccept';

// ============================================================================
// 题型选项
// ============================================================================

/** MVP 支持的题型（matching/ordering/numeric 结构复杂，后端校验明确拒绝） */
const QUESTION_TYPE_OPTIONS: QuestionType[] = [
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
  'essay',
  'calculation',
  'proof',
];

/** 参考文件上限（与后端 REFERENCE_FILES_MAX_COUNT 一致） */
const MAX_REFERENCE_FILES = 3;
/** 本地上传单文件上限（字节） */
const MAX_UPLOAD_FILE_BYTES = 20 * 1024 * 1024;
/** 本地上传接受的扩展名（文本类，DocumentParser 可解析） */
const UPLOAD_ACCEPT_EXTENSIONS = ['pdf', 'docx', 'doc', 'txt', 'md', 'csv'];
// MIME 在前：wry Android 会把首个扩展名替换成已识别 MIME、丢弃不认识的扩展名（旧系统的 .md）；
// Android 放宽到 octet-stream，选完按 UPLOAD_ACCEPT_EXTENSIONS 校验
const REFERENCE_FILE_ACCEPT = buildFileAccept(
  [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
    'text/plain',
    'text/markdown',
    'text/csv',
  ],
  UPLOAD_ACCEPT_EXTENSIONS,
  { androidExtraMimeTypes: ['application/octet-stream'] },
);

/** 已选参考文件（来源：资源库 file_id / 用户笔记 md / 本地上传 base64） */
interface SelectedReference {
  id: string;
  name: string;
  /** 展示名（笔记去掉 .md 后缀） */
  displayName?: string;
  source: 'library' | 'note' | 'local';
  /** 本地上传与笔记转 Markdown 时有值 */
  base64?: string;
}

/** 资源库文件/笔记列表项 */
interface LibraryReferenceItem {
  id: string;
  fileName: string;
  size: number;
  fileType: string;
  kind: 'file' | 'note';
}

interface NoteListRow {
  id: string;
  title?: string;
  content_md?: string;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/** 将常见 LaTeX 定界符 \(...\) / \[...\] 归一为 $...$ / $$...$$ 供 LatexText 渲染 */
function normalizeLatexForPreview(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body: string) => `$$${body.trim()}$$`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, body: string) => `$${body.trim()}$`);
}

interface AiQuestionGenerationPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  examId: string;
  examName?: string;
  /** 入库成功后的回调（刷新题目列表） */
  onImportComplete?: () => void;
  /** 当前题目集现有题目的知识点（去重后），供点选注入 */
  availableTags?: string[];
  /** 指定要审阅的任务 ID（如从通知/待确认草稿入口打开） */
  initialTaskId?: string | null;
  /** 指定要审阅的 authoring draft job_id（即使重启后任务缓存不在内存也可直读草稿） */
  initialDraftJobId?: string | null;
}

interface SpecRow {
  id: string;
  questionType: QuestionType;
  count: string;
}

const normalizeSpecCount = (raw: string): number => {
  const trimmed = raw.trim();
  if (!trimmed) return 1;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return 1;
  return Math.max(1, Math.min(100, Math.round(parsed)));
};

let specRowSeq = 0;
const newSpecRow = (questionType: QuestionType = 'single_choice', count = 3): SpecRow => ({
  id: `spec_${Date.now()}_${specRowSeq++}`,
  questionType,
  count: String(count),
});

// ============================================================================
// 面板组件
// ============================================================================

export const AiQuestionGenerationPanel: React.FC<AiQuestionGenerationPanelProps> = ({
  open,
  onOpenChange,
  examId,
  examName,
  onImportComplete,
  availableTags = [],
  initialTaskId = null,
  initialDraftJobId = null,
}) => {
  const { t, i18n } = useTranslation(['exam_sheet', 'common']);
  // 2026-09-09 后台任务化：hook 只负责提交/取消，任务状态由全局 store 跟踪
  const {
    task,
    submitting,
    submitError,
    startGeneration,
    cancelGeneration,
    selectTask,
  } = useQbankAiGeneration(examId, { initialTaskId, initialDraftJobId });

  // 直接按 jobId 加载的待确认草稿（重启/刷新后也能审阅并确认入库）
  const [loadedDraft, setLoadedDraft] = useState<{
    job_id: string;
    version: number;
    metadata: unknown;
    materials: Array<{ local_id?: string; id?: string; content: string }>;
    drafts: GeneratedQuestionDraft[];
  } | null>(null);
  const dismissedInitialDraftIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      dismissedInitialDraftIdRef.current = null;
      setLoadedDraft(null);
      return;
    }
    if (!initialDraftJobId || dismissedInitialDraftIdRef.current === initialDraftJobId) {
      setLoadedDraft(null);
      return;
    }
    // 已有对应任务时直接走任务视图，无需重复加载
    if (task?.authoringResult?.job_id === initialDraftJobId && task.drafts.length > 0) {
      setLoadedDraft(null);
      return;
    }
    let cancelled = false;
    void invoke<{
      job_id: string;
      version: number;
      metadata: unknown;
      document: {
        materials?: Array<{ local_id?: string; id?: string; content: string }>;
        questions?: Array<{
          local_id: string;
          group_id?: string | null;
          original_label?: string | null;
          structured_data?: GeneratedQuestionDraft['structured_data'];
          question_type: QuestionType;
          content: string;
          options?: GeneratedQuestionDraft['options'] | null;
          answer?: string | null;
          explanation?: string | null;
          difficulty?: Difficulty | null;
          tags?: string[];
          smiles?: string | null;
          smiles_caption?: string | null;
          source_ref?: string | null;
        }>;
      };
    }>('qbank_get_authoring_draft', { jobId: initialDraftJobId })
      .then((res) => {
        if (cancelled || !res?.document?.questions) return;
        const mappedDrafts: GeneratedQuestionDraft[] = res.document.questions.map((q) => ({
          local_id: q.local_id,
          group_id: q.group_id ?? null,
          original_label: q.original_label ?? undefined,
          structured_data: q.structured_data ?? null,
          question_type: q.question_type,
          content: q.content,
          options: q.options ?? undefined,
          answer: q.answer ?? undefined,
          explanation: q.explanation ?? undefined,
          difficulty: q.difficulty ?? undefined,
          tags: q.tags ?? [],
          smiles: q.smiles ?? undefined,
          smiles_caption: q.smiles_caption ?? undefined,
          source_ref: q.source_ref ?? undefined,
        }));
        setLoadedDraft({
          job_id: res.job_id,
          version: res.version,
          metadata: res.metadata,
          materials: res.document.materials ?? [],
          drafts: mappedDrafts,
        });
      })
      .catch((error) => {
        if (!cancelled) {
          debugLog.warn('[AiQuestionGenerationPanel] load authoring draft failed:', error);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, initialDraftJobId, task?.authoringResult?.job_id, task?.drafts.length]);

  // 参数面板状态
  const [specs, setSpecs] = useState<SpecRow[]>([newSpecRow()]);
  const [difficulty, setDifficulty] = useState<string>('');
  const [topicHint, setTopicHint] = useState('');
  const [basedOnExisting, setBasedOnExisting] = useState(false);
  // 预览阶段每题的选中状态（key = 草稿在 drafts 中的下标）
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [importing, setImporting] = useState(false);
  // 2026-09-09（B3）：本次出题使用的模型（空 = 跟随设置里的「AI 出题模型」槽位）
  const [modelId, setModelId] = useState<string>('');

  const isGenerating = task?.status === 'queued' || task?.status === 'running';
  const usingLoadedDraft = Boolean(!isGenerating && (!task || task.drafts.length === 0) && loadedDraft && loadedDraft.drafts.length > 0);
  const drafts = usingLoadedDraft ? loadedDraft!.drafts : (task?.drafts ?? []);
  const activeJobId = usingLoadedDraft ? loadedDraft!.job_id : (task?.authoringResult?.job_id ?? null);
  const activeVersion = usingLoadedDraft ? loadedDraft!.version : (task?.authoringResult?.version ?? null);
  const activeMaterials = usingLoadedDraft
    ? loadedDraft!.materials
    : (task?.authoringResult?.document.materials ?? []);
  const activeAttribution = useMemo(
    () =>
      extractAuthoringDraftAttribution(
        usingLoadedDraft ? loadedDraft?.metadata : task?.authoringResult?.model_route,
        { defaultOrigin: 'ai_generation' },
      ),
    [usingLoadedDraft, loadedDraft?.metadata, task?.authoringResult?.model_route],
  );
  const hasDrafts = drafts.length > 0;
  const taskFailed = task?.status === 'failed';
  const maxQuestions = useMemo(
    () => specs.reduce((sum, spec) => {
      const trimmed = spec.count.trim();
      if (!trimmed) return sum;
      const parsed = Number(trimmed);
      return sum + (Number.isFinite(parsed) && parsed > 0 ? Math.min(100, Math.round(parsed)) : 0);
    }, 0),
    [specs],
  );

  const selectedInitKeyRef = useRef<string | null>(null);

  // 面板打开时重置预览选择；关闭时**不再取消任务**（后台继续），仅复位表单
  useEffect(() => {
    selectedInitKeyRef.current = null;
    if (open) {
      setSelected(new Set());
    } else {
      selectTask(null);
      setLoadedDraft(null);
      setSpecs([newSpecRow()]);
      setTopicHint('');
      setDifficulty('');
      setBasedOnExisting(false);
      setReferences([]);
      setLibraryFiles([]);
      setLibraryLoaded(false);
      setSelectedKnowledgePoints([]);
      setKnowledgeInput('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 任务完成或直读待确认草稿就绪时默认全选草稿；
  // 每个任务/草稿只初始化一次，避免后续 store 刷新覆盖用户勾选
  const draftInitKey = usingLoadedDraft
    ? `draft:${loadedDraft?.job_id}:${loadedDraft?.drafts.length}`
    : task?.status === 'completed' && task.drafts.length > 0
      ? `task:${task.id}:${task.drafts.length}`
      : null;
  useEffect(() => {
    if (!open || !draftInitKey || drafts.length === 0) return;
    if (selectedInitKeyRef.current !== draftInitKey) {
      selectedInitKeyRef.current = draftInitKey;
      setSelected(new Set(drafts.map((_, index) => index)));
    }
  }, [open, draftInitKey, drafts]);

  // 检测当前题目集是否已有存量题（空题目集禁止仅靠勾选「基于现有题目生成」绕过上下文门禁）
  const [existingQuestionCount, setExistingQuestionCount] = useState<number>(0);
  useEffect(() => {
    if (!open || !examId) return;
    let cancelled = false;
    void invoke<{ total_count?: number } | null>('qbank_get_stats', { examId })
      .then((stats) => {
        if (!cancelled) setExistingQuestionCount(Number(stats?.total_count ?? 0));
      })
      .catch(() => {
        if (!cancelled) setExistingQuestionCount(availableTags.length > 0 ? 1 : 0);
      });
    return () => {
      cancelled = true;
    };
  }, [open, examId, availableTags.length]);

  // ===== 参考资料（C2）=====
  const [references, setReferences] = useState<SelectedReference[]>([]);
  const [libraryFiles, setLibraryFiles] = useState<LibraryReferenceItem[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryLoaded, setLibraryLoaded] = useState(false);
  const [libraryMenuOpen, setLibraryMenuOpen] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  const openModelSettings = useCallback(() => {
    onOpenChange(false);
    setPendingSettingsRoute({ tab: 'apis' });
    useSettingsShellStore.getState().applySettingsRoute({ tab: 'apis' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'apis' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
  }, [onOpenChange]);

  // ===== 知识点（C2）=====
  const [selectedKnowledgePoints, setSelectedKnowledgePoints] = useState<string[]>([]);
  const [knowledgeInput, setKnowledgeInput] = useState('');

  // ===== 出题模型（B3，2026-09-09）=====
  const [availableModels, setAvailableModels] = useState<UnifiedModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);

  const loadModels = useCallback(async () => {
    if (modelsLoading || availableModels.length > 0) return;
    setModelsLoading(true);
    try {
      const configs = await TauriAPI.getApiConfigurations();
      setAvailableModels(
        (configs || [])
          .filter(
            (cfg: ApiConfig) =>
              cfg.enabled !== false && !cfg.isEmbedding && !cfg.isReranker,
          )
          .map((cfg: ApiConfig) => ({
            id: cfg.id,
            name: cfg.name,
            model: cfg.model,
            isMultimodal: cfg.isMultimodal,
            isReasoning: cfg.isReasoning,
          })),
      );
    } catch (error) {
      debugLog.error('[AiQuestionGenerationPanel] load models failed:', error);
      setAvailableModels([]);
    } finally {
      setModelsLoading(false);
    }
  }, [availableModels.length, modelsLoading]);

  useEffect(() => {
    if (open) void loadModels();
  }, [open, loadModels]);

  // 打开资源库菜单时同时拉取文档类文件与用户笔记
  const loadLibraryFiles = useCallback(async () => {
    if (libraryLoading || libraryLoaded) return;
    setLibraryLoading(true);
    try {
      const [docsResult, notesResult] = await Promise.allSettled([
        invoke<Array<{ id: string; fileName: string; size: number; fileType: string }>>('vfs_list_files', {
          fileType: 'document',
          limit: 100,
          offset: 0,
        }),
        invoke<NoteListRow[]>('notes_list', {
          limit: 100,
          offset: 0,
        }),
      ]);
      const docs: LibraryReferenceItem[] =
        docsResult.status === 'fulfilled' && Array.isArray(docsResult.value)
          ? docsResult.value.map((f) => ({
              id: f.id,
              fileName: f.fileName,
              size: f.size,
              fileType: f.fileType,
              kind: 'file' as const,
            }))
          : [];
      const notes: LibraryReferenceItem[] =
        notesResult.status === 'fulfilled' && Array.isArray(notesResult.value)
          ? notesResult.value
              .filter((n) => n && typeof n.id === 'string')
              .map((n) => ({
                id: n.id,
                fileName: (n.title ?? '').trim() || t('common:untitled', { defaultValue: '未命名笔记' }),
                size: 0,
                fileType: 'note',
                kind: 'note' as const,
              }))
          : [];
      if (docsResult.status === 'rejected' && notesResult.status === 'rejected') {
        throw docsResult.reason;
      }
      setLibraryFiles([...notes, ...docs]);
      setLibraryLoaded(true);
    } catch (error) {
      debugLog.error('[AiQuestionGenerationPanel] load library files failed:', error);
      showGlobalNotification('error', t('exam_sheet:aiGeneration.referenceLoadFailed'));
    } finally {
      setLibraryLoading(false);
    }
  }, [libraryLoaded, libraryLoading, t]);

  const handleLibraryMenuOpenChange = useCallback(
    (nextOpen: boolean) => {
      setLibraryMenuOpen(nextOpen);
      if (nextOpen) void loadLibraryFiles();
    },
    [loadLibraryFiles],
  );

  const addLibraryReference = useCallback(
    async (file: LibraryReferenceItem) => {
      if (references.length >= MAX_REFERENCE_FILES) {
        showGlobalNotification('warning', t('exam_sheet:aiGeneration.referenceTooMany'));
        return;
      }
      if (references.some((ref) => ref.id === file.id && (ref.source === 'library' || ref.source === 'note'))) {
        return;
      }
      if (file.kind === 'note') {
        try {
          const note = await invoke<NoteListRow | null>('notes_get', { id: file.id });
          const title = (note?.title ?? file.fileName).trim() || file.fileName;
          const body = (note?.content_md ?? '').trim();
          const markdown = body ? `# ${title}\n\n${body}` : `# ${title}`;
          const safeFileName = title.toLowerCase().endsWith('.md') ? title : `${title}.md`;
          const base64 = utf8ToBase64(markdown);
          setReferences((prev) => {
            if (prev.length >= MAX_REFERENCE_FILES) {
              showGlobalNotification('warning', t('exam_sheet:aiGeneration.referenceTooMany'));
              return prev;
            }
            if (prev.some((ref) => ref.id === file.id && ref.source === 'note')) return prev;
            return [
              ...prev,
              {
                id: file.id,
                name: safeFileName,
                displayName: title,
                source: 'note' as const,
                base64,
              },
            ];
          });
        } catch (error) {
          debugLog.error('[AiQuestionGenerationPanel] load note content failed:', error);
          showGlobalNotification('error', getErrorMessage(error));
        }
        return;
      }
      setReferences((prev) => {
        if (prev.length >= MAX_REFERENCE_FILES) {
          showGlobalNotification('warning', t('exam_sheet:aiGeneration.referenceTooMany'));
          return prev;
        }
        if (prev.some((ref) => ref.id === file.id && ref.source === 'library')) {
          return prev;
        }
        return [...prev, { id: file.id, name: file.fileName, source: 'library' as const }];
      });
    },
    [references, t],
  );

  const handleUploadClick = useCallback(() => {
    uploadInputRef.current?.click();
  }, []);

  const handleUploadChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = ''; // 允许重复选择同一文件
      if (files.length === 0) return;

      let count = references.length;
      for (const file of files) {
        if (count >= MAX_REFERENCE_FILES) {
          showGlobalNotification('warning', t('exam_sheet:aiGeneration.referenceTooMany'));
          break;
        }
        const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
        if (!UPLOAD_ACCEPT_EXTENSIONS.includes(ext)) {
          showGlobalNotification('warning', t('exam_sheet:aiGeneration.referenceUnsupported'));
          continue;
        }
        if (file.size > MAX_UPLOAD_FILE_BYTES) {
          showGlobalNotification('warning', t('exam_sheet:aiGeneration.referenceTooLarge'));
          continue;
        }
        try {
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
              const result = String(reader.result ?? '');
              // 去掉 Data URL 头（后端 DocumentParser 兼容两种，直接传纯 base64 更省体积）
              const commaIndex = result.indexOf(',');
              resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
            };
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
          });
          count += 1;
          setReferences((prev) => [
            ...prev,
            { id: `local_${Date.now()}_${file.name}`, name: file.name, source: 'local' as const, base64 },
          ]);
        } catch (error) {
          debugLog.error('[AiQuestionGenerationPanel] read local file failed:', error);
          showGlobalNotification('error', t('exam_sheet:aiGeneration.referenceReadFailed'));
        }
      }
    },
    [references.length, t],
  );

  const removeReference = useCallback((id: string) => {
    setReferences((prev) => prev.filter((ref) => ref.id !== id));
  }, []);

  // ===== 知识点选择（C2）=====
  const toggleKnowledgePoint = useCallback((point: string) => {
    setSelectedKnowledgePoints((prev) =>
      prev.includes(point) ? prev.filter((p) => p !== point) : [...prev, point],
    );
  }, []);

  const addManualKnowledgePoint = useCallback(() => {
    const point = knowledgeInput.trim();
    if (!point) return;
    setSelectedKnowledgePoints((prev) => (prev.includes(point) ? prev : [...prev, point]));
    setKnowledgeInput('');
  }, [knowledgeInput]);

  const handleKnowledgeInputKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (isComposingKeyEvent(event)) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        addManualKnowledgePoint();
      }
    },
    [addManualKnowledgePoint],
  );

  const updateSpec = (id: string, patch: Partial<SpecRow>) => {
    setSpecs((prev) => prev.map((spec) => (spec.id === id ? { ...spec, ...patch } : spec)));
  };

  const canUseExistingQuestions = existingQuestionCount > 0;
  const hasGenerationContext =
    selectedKnowledgePoints.length > 0 ||
    topicHint.trim().length > 0 ||
    references.length > 0 ||
    (basedOnExisting && canUseExistingQuestions);

  const handleStart = async () => {
    if (submitting) return;
    const normalizedSpecs = specs.map((spec) => ({
      ...spec,
      normalizedCount: normalizeSpecCount(spec.count),
    }));
    const committedMaxQuestions = normalizedSpecs.reduce(
      (sum, spec) => sum + spec.normalizedCount,
      0,
    );
    setSpecs(normalizedSpecs.map(({ id, questionType, normalizedCount }) => ({
      id,
      questionType,
      count: String(normalizedCount),
    })));
    if (committedMaxQuestions <= 0 || committedMaxQuestions > 100) return;
    if (!hasGenerationContext) {
      showGlobalNotification(
        'warning',
        t('exam_sheet:aiGeneration.contextRequired'),
      );
      return;
    }
    try {
      await startGeneration({
        exam_id: examId,
        model_config_id: modelId || null,
        max_questions: committedMaxQuestions,
        specs: normalizedSpecs.map((spec) => ({
          question_type: spec.questionType,
          count: spec.normalizedCount,
          difficulty: (difficulty || null) as Difficulty | null,
        })),
        difficulty: (difficulty || null) as Difficulty | null,
        topic_hint: topicHint.trim() || null,
        based_on_existing: basedOnExisting,
        language: i18n.resolvedLanguage || i18n.language || null,
        reference_file_ids: references
          .filter((ref) => ref.source === 'library')
          .map((ref) => ref.id),
        reference_files_base64: references
          .filter((ref) => (ref.source === 'local' || ref.source === 'note') && ref.base64)
          .map((ref) => ({ name: ref.name, base64: ref.base64 as string })),
        knowledge_points: selectedKnowledgePoints,
      });
      // 后台任务化：提交成功即可关闭面板，任务在后台继续执行
      showGlobalNotification(
        'info',
        t('exam_sheet:aiGeneration.taskSubmitted'),
      );
    } catch (error) {
      // 提交失败已由 submitError 呈现在面板内；吞掉 rejection 避免 unhandled
      debugLog.warn('[AiQuestionGenerationPanel] generation failed:', getErrorMessage(error));
    }
  };

  const toggleDraft = (index: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  const handleConfirmImport = async () => {
    if (selected.size === 0 || importing) return;
    setImporting(true);
    try {
      if (!activeJobId || activeVersion == null) throw new Error(t('exam_sheet:aiGeneration.regenerateLegacy'));
      const selectedLocalIds = drafts
        .filter((_, index) => selected.has(index))
        .map((draft) => draft.local_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      const created = await invoke<{ committed: boolean; imported_count: number }>('qbank_commit_authoring_draft', {
        jobId: activeJobId,
        expectedVersion: activeVersion,
        selectedLocalIds,
      });
      if (!created.committed) throw new Error(t('exam_sheet:uploader.commit_not_confirmed'));
      if (task?.id) {
        useQbankGenerationStore.getState().removeTask(task.id);
      }
      setLoadedDraft(null);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qbank:refresh', { detail: { examId } }));
      }
      showGlobalNotification(
        'success',
        t('exam_sheet:aiGeneration.importSuccess', { count: created.imported_count }),
      );
      onImportComplete?.();
      onOpenChange(false);
    } catch (error) {
      debugLog.error('[AiQuestionGenerationPanel] import failed:', error);
      showGlobalNotification(
        'error',
        getErrorMessage(error) || t('exam_sheet:aiGeneration.importFailed'),
      );
    } finally {
      setImporting(false);
    }
  };

  const difficultyOptions = useMemo(
    () => [
      { value: '', label: t('exam_sheet:aiGeneration.difficultyAuto') },
      { value: 'easy', label: t('exam_sheet:questionBank.difficulty.easy') },
      { value: 'medium', label: t('exam_sheet:questionBank.difficulty.medium') },
      { value: 'hard', label: t('exam_sheet:questionBank.difficulty.hard') },
      { value: 'very_hard', label: t('exam_sheet:questionBank.difficulty.very_hard') },
    ],
    [t],
  );

  return (
    <DsDialog
      open={open}
      onOpenChange={(next) => {
        // 后台任务化：生成中允许关闭，任务继续在后台执行（结果可在下次打开时取回）
        onOpenChange(next);
      }}
      maxWidth="max-w-2xl"
    >
      <DsDialogHeader>
        <DsDialogTitle>{t('exam_sheet:aiGeneration.title')}</DsDialogTitle>
      </DsDialogHeader>

      <DsDialogBody>
        {/* AppSelect 的下拉菜单经 portal 挂到 DsDialog 根（z-modal=3000），
            默认 z-index 110 会被对话框面板（modal+1=3001）盖住——题型/难度下拉
            表现为"点击无反应"。包一层 OverlayLayerProvider 让菜单抬到 3050。 */}
        <OverlayLayerProvider baseZ={Z_INDEX.modal}>
        {/* 提交/后台任务失败提示：submitError 优先于旧失败任务，避免重复红条或新错误被旧任务掩盖 */}
        {(() => {
          const activeRawError = submitError
            ?? (taskFailed && !hasDrafts ? (task?.error || t('exam_sheet:aiGeneration.taskFailed', { error: '' })) : null);
          if (!activeRawError) return null;
          const isUnconfigured = isUnconfiguredModelError(activeRawError);
          const displayError = isUnconfigured
            ? t('exam_sheet:aiGeneration.modelNotConfigured', {
                defaultValue: formatQbankGenerationError(activeRawError),
              })
            : formatQbankGenerationError(activeRawError);
          const needsModelSetup = isUnconfigured || isUnconfiguredModelError(displayError);
          const openSettingsLabel = t('translation:actions.open_model_settings', {
            defaultValue: (i18n.resolvedLanguage || i18n.language || '').toLowerCase().startsWith('en')
              ? 'Open Model Settings'
              : '前往模型设置',
          });
          return (
            <div
              role="alert"
              data-testid="ai-generation-error-banner"
              className="mb-3 flex items-start gap-2 rounded-md bg-destructive/10 border border-destructive/30 p-2.5 text-xs text-destructive"
            >
              <WarningCircle size={16} className="mt-0.5 flex-shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="break-words">{displayError}</div>
                {needsModelSetup && (
                  <DsButton
                    variant="outline"
                    size="sm"
                    data-testid="ai-generation-open-model-settings"
                    onClick={openModelSettings}
                    className="gap-1.5 text-xs"
                  >
                    <GearSix size={13} aria-hidden="true" />
                    {openSettingsLabel}
                  </DsButton>
                )}
              </div>
            </div>
          );
        })()}
        {/* 阶段一：参数面板 */}
        {!hasDrafts && !isGenerating && (
          <div className="space-y-4">
            <div>
              <div className="text-sm font-medium mb-2">
                {t('exam_sheet:aiGeneration.specsLabel')}
              </div>
              <div className="space-y-2">
                {specs.map((spec) => (
                  <div key={spec.id} className="flex items-center gap-2">
                    <div className="flex-1">
                      <AppSelect
                        value={spec.questionType}
                        onValueChange={(value) => updateSpec(spec.id, { questionType: value as QuestionType })}
                        options={QUESTION_TYPE_OPTIONS.map((type) => ({
                          value: type,
                          label: t(`exam_sheet:questionTypes.${type}`),
                        }))}
                      />
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={spec.count}
                      onChange={(e) => updateSpec(spec.id, { count: e.target.value })}
                      onBlur={(e) => updateSpec(spec.id, { count: String(normalizeSpecCount(e.target.value)) })}
                      className="w-16 h-8 rounded-md border border-border bg-transparent px-2 text-sm"
                      aria-label={t('exam_sheet:aiGeneration.countLabel')}
                    />
                    {specs.length > 1 && (
                      <DsButton
                        variant="ghost"
                        size="sm"
                        onClick={() => setSpecs((prev) => prev.filter((s) => s.id !== spec.id))}
                      >
                        {t('common:delete')}
                      </DsButton>
                    )}
                  </div>
                ))}
              </div>
              <DsButton
                variant="ghost"
                size="sm"
                className="mt-2"
                onClick={() => setSpecs((prev) => [...prev, newSpecRow('true_false', 2)])}
              >
                + {t('exam_sheet:aiGeneration.addSpec')}
              </DsButton>
            </div>

            <div>
              <div className="text-sm font-medium mb-2">
                {t('exam_sheet:aiGeneration.difficultyLabel')}
              </div>
              <AppSelect value={difficulty} onValueChange={setDifficulty} options={difficultyOptions} />
            </div>

            {/* 2026-09-09（B3）：本次出题模型；留空则跟随设置里的「AI 出题模型」槽位 */}
            <div>
              <div className="text-sm font-medium mb-2">
                {t('exam_sheet:aiGeneration.modelLabel')}
              </div>
              <UnifiedModelSelector
                models={availableModels}
                value={modelId}
                onChange={setModelId}
                allowEmpty
                emptyLabel={t('exam_sheet:aiGeneration.modelFollowSettings')}
                placeholder={t('exam_sheet:aiGeneration.modelFollowSettings')}
                variant="full"
                side="top"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                {t('exam_sheet:aiGeneration.modelHint')}
              </p>
            </div>

            <div className="space-y-4 rounded-lg border border-border/50 bg-muted/15 p-3">
              <div className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <WarningCircle
                  size={14}
                  className={hasGenerationContext ? 'mt-0.5 shrink-0 text-primary' : 'mt-0.5 shrink-0 text-warning'}
                />
                <span className={hasGenerationContext ? 'text-muted-foreground' : 'font-medium text-warning'}>
                  {t('exam_sheet:aiGeneration.contextRequired')}
                </span>
              </div>

            <div>
              <div className="text-sm font-medium mb-2">
                {t('exam_sheet:aiGeneration.topicHintLabel')}
              </div>
              <textarea
                value={topicHint}
                onChange={(e) => setTopicHint(e.target.value)}
                rows={3}
                maxLength={2000}
                placeholder={t('exam_sheet:aiGeneration.topicHintPlaceholder')}
                className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm resize-y"
              />
            </div>

            {/* 参考资料（C2）：资源库文件 + 用户笔记 + 本地上传，上限 3 份 */}
            <div>
              <div className="text-sm font-medium mb-2">
                {t('exam_sheet:aiGeneration.referencesLabel')}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <AppMenu open={libraryMenuOpen} onOpenChange={handleLibraryMenuOpenChange}>
                  <AppMenuTrigger asChild>
                    <DsButton variant="outline" size="sm" disabled={references.length >= MAX_REFERENCE_FILES}>
                      <FileText size={14} className="mr-1" />
                      {t('exam_sheet:aiGeneration.referenceFromLibrary')}
                      <CaretDown size={12} className="ml-1 opacity-60" />
                    </DsButton>
                  </AppMenuTrigger>
                  <AppMenuContent align="start" width={280} maxHeight={280}>
                    {libraryLoading ? (
                      <div className="flex items-center justify-center gap-2 px-3 py-4 text-xs text-muted-foreground">
                        <CircleNotch size={14} className="animate-spin" />
                        {t('exam_sheet:aiGeneration.referenceCollecting')}
                      </div>
                    ) : libraryFiles.length === 0 ? (
                      <div className="px-3 py-4 text-xs text-muted-foreground text-center">
                        {t('exam_sheet:aiGeneration.referenceEmpty')}
                      </div>
                    ) : (
                      libraryFiles.map((file) => {
                        const selected = references.some(
                          (ref) => (ref.source === 'library' || ref.source === 'note') && ref.id === file.id,
                        );
                        return (
                          <AppMenuItem
                            key={`${file.kind}:${file.id}`}
                            icon={file.kind === 'note' ? <Notebook size={16} /> : <FileText size={16} />}
                            checked={selected}
                            disabled={selected}
                            onClick={() => void addLibraryReference(file)}
                          >
                            <span className="flex-1 truncate">{file.fileName}</span>
                          </AppMenuItem>
                        );
                      })
                    )}
                  </AppMenuContent>
                </AppMenu>
                <DsButton
                  variant="outline"
                  size="sm"
                  onClick={handleUploadClick}
                  disabled={references.length >= MAX_REFERENCE_FILES}
                >
                  <Plus size={14} className="mr-1" />
                  {t('exam_sheet:aiGeneration.referenceUpload')}
                </DsButton>
                <input
                  ref={uploadInputRef}
                  type="file"
                  multiple
                  accept={REFERENCE_FILE_ACCEPT}
                  className="hidden"
                  onChange={(e) => void handleUploadChange(e)}
                />
              </div>
              {references.length === 0 ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  {t('exam_sheet:aiGeneration.referenceEmpty')}
                </p>
              ) : (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {references.map((ref) => (
                    <span
                      key={ref.id}
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 py-0.5 pl-2 pr-1 text-xs"
                    >
                      <span className="rounded bg-primary/10 px-1.5 text-2xs text-primary">
                        {ref.source === 'local'
                          ? t('exam_sheet:aiGeneration.referenceSourceLocal')
                          : t('exam_sheet:aiGeneration.referenceSourceLibrary')}
                      </span>
                      <span className="max-w-[160px] truncate">{ref.displayName || ref.name}</span>
                      <button
                        type="button"
                        aria-label={`${t('common:delete')} ${ref.displayName || ref.name}`}
                        className="rounded-full p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => removeReference(ref.id)}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* 知识点选择（C2）：现有题目 tags 点选 + 手动输入 */}
            <div>
              <div className="text-sm font-medium mb-2">
                {t('exam_sheet:aiGeneration.knowledgePointsLabel')}
              </div>
              {availableTags.length === 0 && selectedKnowledgePoints.length === 0 && (
                <p className="mb-2 text-xs text-muted-foreground">
                  {t('exam_sheet:aiGeneration.knowledgePointsEmpty')}
                </p>
              )}
              {(availableTags.length > 0 || selectedKnowledgePoints.length > 0) && (
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {availableTags.map((tag) => {
                    const active = selectedKnowledgePoints.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => toggleKnowledgePoint(tag)}
                        className={
                          active
                            ? 'rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-xs text-primary'
                            : 'rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:border-primary/30 hover:text-foreground'
                        }
                      >
                        {tag}
                      </button>
                    );
                  })}
                  {/* 手动输入的知识点（可能不在 availableTags 里）也展示为可移除 chip */}
                  {selectedKnowledgePoints
                    .filter((point) => !availableTags.includes(point))
                    .map((point) => (
                      <span
                        key={point}
                        className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-xs text-primary"
                      >
                        {point}
                        <button
                          type="button"
                          aria-label={`${t('common:delete')} ${point}`}
                          className="rounded-full p-0.5 hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => toggleKnowledgePoint(point)}
                        >
                          <X size={10} />
                        </button>
                      </span>
                    ))}
                </div>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={knowledgeInput}
                  onChange={(e) => setKnowledgeInput(e.target.value)}
                  onKeyDown={handleKnowledgeInputKeyDown}
                  maxLength={50}
                  placeholder={t('exam_sheet:aiGeneration.knowledgePointInputPlaceholder')}
                  className="h-8 flex-1 rounded-md border border-border bg-transparent px-2 text-sm"
                />
                <DsButton variant="ghost" size="sm" onClick={addManualKnowledgePoint} disabled={!knowledgeInput.trim()}>
                  {t('common:actions.add')}
                </DsButton>
              </div>
            </div>

            <label
              className={`flex items-center gap-2 text-sm ${
                canUseExistingQuestions ? 'cursor-pointer' : 'cursor-not-allowed opacity-55'
              }`}
            >
              <input
                type="checkbox"
                checked={basedOnExisting && canUseExistingQuestions}
                disabled={!canUseExistingQuestions}
                onChange={(e) => setBasedOnExisting(e.target.checked)}
                className="h-4 w-4 accent-primary"
              />
              <span>
                {t('exam_sheet:aiGeneration.basedOnExisting')}
                {!canUseExistingQuestions && (
                  <span className="ml-1.5 text-xs text-muted-foreground">
                    {t('exam_sheet:aiGeneration.basedOnExistingEmptyHint', {
                      defaultValue: '(No existing questions in this set to reference)',
                    })}
                  </span>
                )}
              </span>
            </label>
            </div>

            {maxQuestions > 100 && (
              <div className="flex items-center gap-2 text-sm text-destructive">
                <WarningCircle size={16} />
                {t('exam_sheet:aiGeneration.tooManyQuestions')}
              </div>
            )}
          </div>
        )}

        {/* 阶段二：任务进行中（后台执行，可关闭面板） */}
        {isGenerating && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm">
              <CircleNotch size={16} className="animate-spin text-primary" />
              {t('exam_sheet:aiGeneration.generating')}
            </div>
            <p className="text-xs text-muted-foreground">
              {t('exam_sheet:aiGeneration.backgroundHint')}
            </p>
            <div className="flex justify-end gap-2">
              <DsButton variant="ghost" size="sm" onClick={() => void cancelGeneration()}>
                {t('common:cancel')}
              </DsButton>
              <DsButton variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                {t('exam_sheet:aiGeneration.closeKeepRunning')}
              </DsButton>
            </div>
          </div>
        )}

        {/* 阶段三：预览确认 */}
        {hasDrafts && !isGenerating && (
          <div className="space-y-3">
            <div
              data-testid="ai-generation-draft-attribution"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary/[0.06] px-3 py-2 text-xs"
            >
              <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                <Sparkle size={14} className="shrink-0 text-primary" />
                <span className="truncate">
                  {t('exam_sheet:aiGeneration.draftReadyAttribution', {
                    count: drafts.length,
                    source: formatAuthoringDraftSource(t, activeAttribution),
                    defaultValue: 'Generated {{count}} draft question(s) ready to review (Source: {{source}})',
                  })}
                </span>
              </span>
            </div>
            {task && task.rejectedCount > 0 && (
              <div className="flex items-start gap-2 rounded-md bg-warning/10 border border-warning/30 p-2.5 text-xs text-warning">
                <WarningCircle size={16} className="mt-0.5 flex-shrink-0" />
                <div>
                  {t('exam_sheet:aiGeneration.rejectedSummary', { count: task.rejectedCount })}
                  <ul className="mt-1 space-y-0.5 list-disc list-inside">
                    {task.rejectionReasons.slice(0, 3).map((reason, index) => (
                      <li key={index}>{reason}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
            {/* C2（2026-09-09）：参考资料未能送入时的显式提示（此前静默跳过） */}
            {task && task.skippedReferences.length > 0 && (
              <div className="flex items-start gap-2 rounded-md bg-warning/10 border border-warning/30 p-2.5 text-xs text-warning">
                <WarningCircle size={16} className="mt-0.5 flex-shrink-0" />
                <div>
                  {t('exam_sheet:aiGeneration.skippedReferences', {
                    count: task.skippedReferences.length,
                  })}
                  <ul className="mt-1 space-y-0.5 list-disc list-inside">
                    {task.skippedReferences.map((ref, index) => {
                      const reasonLabel = t(`exam_sheet:aiGeneration.skipReason.${ref.reason}`, ref.reason);
                      return (
                        <li key={index}>
                          {ref.detail
                            ? t('exam_sheet:aiGeneration.skippedReferenceItemWithDetail', {
                                name: ref.name,
                                reason: reasonLabel,
                                detail: ref.detail,
                                defaultValue: '{{name}}: {{reason}} ({{detail}})',
                              })
                            : t('exam_sheet:aiGeneration.skippedReferenceItem', {
                                name: ref.name,
                                reason: reasonLabel,
                                defaultValue: '{{name}}: {{reason}}',
                              })}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
            )}
            {task && task.usedReferenceCount > 0 && (
              <div className="text-xs text-muted-foreground">
                {t('exam_sheet:aiGeneration.usedReferences', { count: task.usedReferenceCount })}
              </div>
            )}
            <div className="max-h-80 space-y-2 overflow-auto pr-1">
              {activeMaterials.map((material) => (
                <section key={material.local_id || material.id} className="rounded-r-xl border-l-2 border-primary/35 bg-foreground/[0.025] pl-3.5 pr-3 py-2 text-sm whitespace-pre-wrap">
                  <LatexText content={normalizeLatexForPreview(material.content)} />
                </section>
              ))}
              {drafts.map((draft, index) => (
                <label
                  key={index}
                  className="flex items-start gap-3 rounded-xl border border-border/45 bg-card/40 p-3 cursor-pointer transition-colors hover:border-border/70 hover:bg-foreground/[0.03]"
                >
                  <input
                    type="checkbox"
                    checked={selected.has(index)}
                    onChange={() => toggleDraft(index)}
                    className="mt-1 h-4 w-4 accent-primary flex-shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="rounded-md bg-foreground/[0.04] px-1.5 py-0.5 text-2xs text-muted-foreground">
                        {t(`exam_sheet:questionTypes.${draft.question_type}`, draft.question_type)}
                      </span>
                      {draft.difficulty && (
                        <span className="rounded-md bg-foreground/[0.04] px-1.5 py-0.5 text-2xs text-muted-foreground">
                          {t(`exam_sheet:questionBank.difficulty.${draft.difficulty}`, draft.difficulty)}
                        </span>
                      )}
                      {draft.tags?.slice(0, 3).map((tag) => (
                        <span key={tag} className="rounded-md bg-foreground/[0.04] px-1.5 py-0.5 text-2xs text-muted-foreground">
                          {tag}
                        </span>
                      ))}
                    </div>
                    <div className="mt-1 text-sm text-foreground break-words">
                      <LatexText content={normalizeLatexForPreview(draft.content)} />
                    </div>
                    {draft.smiles && (
                      <div className="mt-1.5 flex justify-center">
                        <SmilesText
                          smiles={draft.smiles}
                          caption={draft.smiles_caption ?? undefined}
                          width={220}
                          height={150}
                        />
                      </div>
                    )}
                    {draft.options && draft.options.length > 0 && (
                      <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                        {draft.options.map((opt) => (
                          <div key={opt.key} className="flex items-baseline gap-1">
                            <span className="shrink-0">{opt.key}.</span>
                            <LatexText content={normalizeLatexForPreview(opt.content)} className="min-w-0 flex-1" />
                          </div>
                        ))}
                      </div>
                    )}
                    {draft.answer && (
                      <div className="mt-1 flex items-baseline gap-1 text-xs text-muted-foreground">
                        <span className="shrink-0 font-medium">{t('exam_sheet:aiGeneration.answerLabel')}</span>
                        <LatexText content={normalizeLatexForPreview(draft.answer)} className="min-w-0 flex-1" />
                      </div>
                    )}
                  </div>
                  {selected.has(index) && (
                    <CheckCircle size={16} className="mt-1 flex-shrink-0 text-primary" />
                  )}
                </label>
              ))}
            </div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {t('exam_sheet:aiGeneration.selectedCount', {
                  selected: selected.size,
                  total: drafts.length,
                })}
              </span>
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => {
                  if (initialDraftJobId) {
                    dismissedInitialDraftIdRef.current = initialDraftJobId;
                  }
                  selectTask(null);
                  setLoadedDraft(null);
                  setSpecs([newSpecRow()]);
                }}
              >
                {t('exam_sheet:aiGeneration.regenerate')}
              </button>
            </div>
          </div>
        )}
        </OverlayLayerProvider>
      </DsDialogBody>

      <DsDialogFooter>
        <div className="flex flex-col gap-2 w-full">
          {!hasDrafts && !isGenerating && !hasGenerationContext && (
            <p className="text-xs text-warning text-right" role="status">
              {t('exam_sheet:aiGeneration.contextRequired')}
            </p>
          )}
          <div className="flex items-center justify-end gap-2">
            {!hasDrafts && !isGenerating && (
              <>
                <DsButton variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                  {t('common:cancel')}
                </DsButton>
                <DsButton
                  variant="default"
                  size="sm"
                  disabled={submitting || maxQuestions <= 0 || maxQuestions > 100 || !hasGenerationContext}
                  onClick={() => void handleStart()}
                >
                  <Sparkle size={14} className="mr-1" />
                  {t('exam_sheet:aiGeneration.start')}
                </DsButton>
              </>
            )}
            {hasDrafts && !isGenerating && (
              <>
                <DsButton variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                  {t('common:cancel')}
                </DsButton>
                <DsButton
                  variant="default"
                  size="sm"
                  data-testid="ai-generation-confirm-import"
                  disabled={selected.size === 0 || importing}
                  onClick={() => void handleConfirmImport()}
                >
                  {importing && <CircleNotch size={14} className="mr-1 animate-spin" />}
                  {t('exam_sheet:aiGeneration.confirmImport', { count: selected.size })}
                </DsButton>
              </>
            )}
          </div>
        </div>
      </DsDialogFooter>
    </DsDialog>
  );
};

export default AiQuestionGenerationPanel;
