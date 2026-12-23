import React, { useState, useCallback, useEffect, useMemo, useRef, useDeferredValue } from 'react';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useTranslation } from 'react-i18next';
import {
  EssayGradingAPI,
  ESSAY_SELECTED_MODE_STORAGE_KEY,
  canonicalizeEssayModeId,
  classifyGradingError,
  isLocalCustomModeId,
  mergeModesWithLocalCustom,
  readLocalCustomModes,
  recommendedGradeLevelForMode,
  resolveBackendGradingPayload,
  shouldSuppressHighSchoolPollution,
  type GradingSession,
  type GradingRound,
  type GradingMode,
  type ModelInfo,
} from '../essay-grading/essayGradingApi';
import {
  essayDstuAdapter,
  type EssayDstuModeConfig,
} from '@/dstu/adapters/essayDstuAdapter';
import { useEssayGradingStream } from '../essay-grading/useEssayGradingStream';
import { toGradingResponseLanguage } from '../essay-grading/responseLanguage';
import {
  applySuggestionToDraft,
  type SuggestionChange,
} from '../essay-grading/suggestionAnchors';
import {
  essayDirtySnapshot,
  essayGradedSnapshot,
  essaySessionContextKey,
  essaySessionModeKey,
  evaluateRoundSwitch,
  fromPersistedImages,
  parseSessionContext,
  serializeSessionContext,
  type EssayContentState,
  type EssayGradingConfig,
} from '../essay-grading/essayContentState';
import { appendOcrPlaceholders, fillOcrPlaceholder } from '../essay-grading/ocrPlaceholders';
import { ocrExtractText, TauriAPI } from '../utils/tauriApi';
import { getSettingStrict } from '../utils/settingsApi';
import { ensurePublicSettingKey } from '../../host/platform/settings/public-key-policy.ts';
import { getErrorMessage } from '../utils/errorUtils';
import { fileManager } from '../utils/fileManager';
import { showGlobalNotification } from './UnifiedNotification';
import { describeHeicConversionError, isHeicFile, prepareHeicFiles } from '../utils/heicConversion';
import { useSaveAsNoteFlow, SaveAsNoteFolderPicker } from '@/shared/notes';
import { MacTopSafeDragZone } from './layout/MacTopSafeDragZone';

import { useEventRegistry } from '@/hooks/useEventRegistry';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { debugLog } from '../debug-panel/debugMasterSwitch';
import { calculateEssayTextStats } from '@/essay-grading/textStats';
import { getModeDisplayName } from '@/essay-grading/modeI18n';
import { buildEssayAutoTitle, isDefaultResourceName } from '@/dstu/autoTitle';
import { dstu } from '@/dstu';

// 子组件
import { GradingMain } from './essay-grading/GradingMain';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { ESSAY_MAX_CHARS } from './essay-grading/InputPanel';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import {
  registerContentDirtyChecker,
  registerContentSaveHandler,
} from '@/features/workbench/apps/content/contentDirtyRegistry';
// GradingHistory 已移除 - 历史由 Learning Hub 管理

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

const OCR_MAX_FILES = 5;

// ===== S-012: 作文草稿持久化（共享草稿 + 本地应急副本）=====

interface EssayDraftPayload {
  inputText: string;
  /** 旧稿缺字段时继承会话题目，空串则是主动清除。 */
  topicText?: string;
  /** 修订稿所依据的批改轮次。旧版草稿缺失时沿用最近一次可读结果。 */
  baseRoundId?: string;
  appliedSuggestionKeys?: string[];
}

/**
 * 草稿在 SQLite `settings` 中的键。
 * localStorage 在 Tauri→Electron origin 变更、Android WebView 缓存清理后会整块
 * 丢失，SQLite 副本保证草稿仍可恢复。
 */
function essayDraftSettingKey(sessionId: string | null | undefined): string {
  return `essay.draft.${sessionId || 'new'}`;
}

function imagesChanged(images: EssayContentState['uploadedImages'], baseline: EssayContentState['uploadedImages']) {
  return images !== baseline && (images.length !== baseline.length || images.some((image, index) =>
    image.id !== baseline[index].id || image.fileName !== baseline[index].fileName ||
    image.base64 !== baseline[index].base64 || image.ocrText !== baseline[index].ocrText
  ));
}

/** 旧版直接保存了纯文本；迁移时只更新本机格式，不能把它当作刚输入的正文。 */
function parseEssayDraft(raw: string): EssayDraftPayload {
  try {
    const record = JSON.parse(raw);
    if (record && typeof record === 'object' &&
      (typeof record.inputText === 'string' || typeof record.topicText === 'string')) {
      return {
        inputText: typeof record.inputText === 'string' ? record.inputText : '',
        topicText: typeof record.topicText === 'string' ? record.topicText : undefined,
        baseRoundId: typeof record.baseRoundId === 'string' ? record.baseRoundId : undefined,
        appliedSuggestionKeys: Array.isArray(record.appliedSuggestionKeys)
          ? record.appliedSuggestionKeys.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0)
          : undefined,
      };
    }
  } catch {
    // 旧格式
  }
  return { inputText: raw };
}

interface DraftWrite {
  draftKey: string;
  settingKey: string;
  payload: EssayDraftPayload;
  contextKey?: string;
}

// 卸载时的保存要先读共享稿。立即重开同一篇时，等这次保存结束再恢复。
const closingDrafts = new Map<string, { saved: Promise<boolean>; local: string | null }>();

/** 正文和其关联批改元数据一起移动。未改动的字段沿用刚刚读到的共享稿。 */
function mergeEssayDraft(
  base: EssayDraftPayload | null,
  local: EssayDraftPayload,
  remote: EssayDraftPayload | null,
  editBody: boolean,
  editTopic: boolean,
): EssayDraftPayload | null {
  const body = (draft: EssayDraftPayload | null) => draft?.inputText ?? '';
  const topic = (draft: EssayDraftPayload | null) => draft?.topicText ?? '';
  if (editBody && body(remote) !== body(base) && body(remote) !== body(local)) return null;
  if (editTopic && topic(remote) !== topic(base) && topic(remote) !== topic(local)) return null;
  const source = editBody ? local : remote;
  return {
    inputText: body(source),
    baseRoundId: source?.baseRoundId,
    appliedSuggestionKeys: source?.appliedSuggestionKeys,
    topicText: editTopic ? local.topicText : remote?.topicText,
  };
}

/** 清除草稿（localStorage 与 SQLite 副本同时删除） */
async function clearEssayDraft(
  draftKey: string,
  settingKey: string,
  requireSuccess = false,
  clearContextKey?: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  // 删除失败时保留本机副本。等待期间可能又有输入，不能移除刚写入的新稿。
  try {
    ensurePublicSettingKey(settingKey);
    if (clearContextKey) ensurePublicSettingKey(clearContextKey);
    const previous = localStorage.getItem(draftKey);
    await TauriAPI.deleteSetting(settingKey);
    if (clearContextKey && isCurrent()) await TauriAPI.deleteSetting(clearContextKey);
    if (isCurrent() && localStorage.getItem(draftKey) === previous) localStorage.removeItem(draftKey);
  } catch (error: unknown) {
    console.warn('[EssayGrading] S-012: Failed to clear draft', error);
    if (requireSuccess) throw error;
  }
}

/** 删空正文和题目时不留草稿。清除会话里的旧题，同时保留图片。 */
async function clearSavedTopic(contextKey: string, isCurrent: () => boolean) {
  ensurePublicSettingKey(contextKey);
  const stored = await getSettingStrict(contextKey);
  if (!isCurrent()) return;
  const context = parseSessionContext(stored);
  if (stored && !context) throw new Error('[EssayGrading] invalid session context');
  if (context?.topicText) {
    await TauriAPI.saveSetting(contextKey, serializeSessionContext({ ...context, topicText: '' }));
  }
}

/** OCR 处理状态 */
export type OcrStatus = 'pending' | 'processing' | 'retrying' | 'done' | 'error' | 'timeout';

/** 上传的图片数据（保存原图 base64 + OCR 文本） */
export interface UploadedImage {
  id: string;
  fileName: string;
  base64: string;
  ocrText: string;
  /** data URL 用于缩略图预览 */
  dataUrl: string;
  /** OCR 处理状态（默认 pending） */
  ocrStatus?: OcrStatus;
  /** OCR 错误信息 */
  ocrError?: string;
  /** 请求版本号，用于时序控制 */
  ocrVersion?: number;
  /** 已重试次数（默认 0） */
  ocrRetryCount?: number;
}

/** 批改配置上下文（内容之外影响批改结果的参数 + 题目/图片） */
interface GradingContext extends EssayGradingConfig {
  topicText: string;
  uploadedImages: UploadedImage[];
  topicImages: UploadedImage[];
}

/** "已批改内容"快照的便捷封装（内容 + 批改配置） */
function gradedSnapshotOf(inputText: string, context: GradingContext): string {
  return essayGradedSnapshot(
    {
      inputText,
      topicText: context.topicText,
      uploadedImages: context.uploadedImages,
      topicImages: context.topicImages,
    },
    context
  );
}

interface EssayGradingWorkbenchProps {
  onBack?: () => void;
  /** DSTU 模式配置（必需），由 Learning Hub 管理会话 */
  dstuMode: EssayDstuModeConfig;
  /** ★ A6-29 标签页：当前是否为活跃标签页；非活跃实例不响应全局快捷键 */
  isActive?: boolean;
  /** OS 应用宿主已提供侧边栏设置入口；设置作为完整内容页显示 */
  externalSettingsNavigation?: boolean;
  /** OS 宿主设置标签的受控选中状态 */
  externalSettingsOpen?: boolean;
  /** 宿主文档标题（用于移动端统一顶栏展示） */
  sessionTitle?: string;
  /** 宿主「引用到对话」动作（用于移动端统一顶栏合并） */
  onInjectToChat?: () => void;
  isInjectingToChat?: boolean;
}

export const EssayGradingWorkbench: React.FC<EssayGradingWorkbenchProps> = ({
  dstuMode,
  isActive,
  externalSettingsNavigation = false,
  externalSettingsOpen,
  sessionTitle,
  onInjectToChat,
  isInjectingToChat,
}) => {
  const { t, i18n } = useTranslation(['essay_grading', 'common']);

  // 流式批改管线
  const gradingStream = useEssayGradingStream();
  // ★ 解构出稳定的函数引用（hook 内部均为 useCallback），
  // 避免下游 useCallback 依赖整个 gradingStream 对象（每次渲染都是新对象）导致回调频繁重建
  const {
    startGrading,
    cancelGrading,
    resetState: resetGradingState,
    setGradingResult,
  } = gradingStream;

  // DSTU 模式：从会话初始化状态
  const initialSession = dstuMode.session;

  // 会话状态
  const [currentSession, setCurrentSession] = useState<GradingSession | null>(null);
  const [rounds, setRounds] = useState<GradingRound[]>([]);
  const [currentRoundIndex, setCurrentRoundIndex] = useState(0); // 当前显示的轮次索引

  // 输入状态（从 DSTU 初始化，确保默认值防止 undefined）
  const [inputText, restoreInputText] = useState(initialSession?.inputText ?? '');
  // 区分真实编辑（含 OCR、采纳及撤销）和从草稿/批改轮次回填。恢复不应触发保存。
  const bodyEditedRef = useRef(false);
  // 等待共享读写时，新编辑或新保存会使旧操作失去后续写入权。
  const draftEditRef = useRef(0);
  const sentDraftRef = useRef<EssayDraftPayload | null>(null);
  const setInputText = useCallback((value: React.SetStateAction<string>) => {
    draftEditRef.current++;
    bodyEditedRef.current = true;
    restoreInputText(value);
  }, []);
  const [essayType, setEssayTypeRaw] = useState(initialSession?.essayType || 'other');
  const [gradeLevel, setGradeLevelRaw] = useState(initialSession?.gradeLevel || 'high_school');
  const [customPrompt, setCustomPrompt] = useState(initialSession?.customPrompt ?? '');
  // 设置面板显隐的单一来源（所有断点共用；essay:openSettings 事件 toggle 它）
  // 外部设置标签可能早于懒加载工作台被点击；直接以宿主状态初始化，
  // 避免挂载后再双向 effect 同步造成 settingsVisibility 真假振荡。
  const [showPromptEditor, setShowPromptEditor] = useState(
    () => externalSettingsNavigation && externalSettingsOpen === true,
  );
  const lastGradedInputRef = useRef<string>('');
  // ★ 上一轮已批改内容的完整快照（正文 + 题目 + 图片），用于"未修改不允许新轮次"判定
  const lastGradedSnapshotRef = useRef<string>('');
  const initialSessionInputRef = useRef<string>(initialSession?.inputText ?? '');
  // 提交、清空、回看轮次后，挂载时发出的历史查询不再拥有编辑区。
  const historyGenerationRef = useRef(0);
  const gradingInFlightRef = useRef(false);
  const completedRoundNumberRef = useRef(0);
  const draftRestoredRef = useRef(false);
  const lastSharedDraftRef = useRef<EssayDraftPayload | null>(null);
  const [alternateDraft, setAlternateDraft] = useState<EssayDraftPayload | null>(null);
  const [draftHydrationDone, setDraftHydrationDone] = useState(false);
  // ★ 挂载时从 localStorage / SQLite 恢复的草稿内容；DSTU 会话异步恢复完成后据此让草稿（如已采纳修改的保存正文）优先于轮次旧正文
  const restoredDraftRef = useRef<EssayDraftPayload | null>(null);
  // ★ 已采纳建议的稳定 key 集合（轮次内 marker 下标 + 内容）；
  // 换轮次 / 加载新轮次 / 清空时重置，随草稿与「保存并关闭」一并持久化
  const [appliedSuggestionKeys, setAppliedSuggestionKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  // 包装 setEssayType / setGradeLevel：用户修改时持久化到全局设置（启动时恢复）
  const gradeLevelExplicitRef = useRef(Boolean(initialSession?.gradeLevel));
  const setEssayType = useCallback((type: string) => {
    setEssayTypeRaw(type);
    TauriAPI.saveSetting('essay_grading.essay_type', type).catch(() => {
      console.warn('[EssayGrading] Failed to persist essayType');
    });
  }, []);
  const setGradeLevel = useCallback((level: string) => {
    gradeLevelExplicitRef.current = true;
    setGradeLevelRaw(level);
    TauriAPI.saveSetting('essay_grading.grade_level', level).catch(() => {
      console.warn('[EssayGrading] Failed to persist gradeLevel');
    });
  }, []);

  // 启动时恢复持久化的 essayType / gradeLevel（仅在会话未提供时）
  useEffect(() => {
    if (initialSession?.essayType) return;
    let cancelled = false;
    TauriAPI.getSetting('essay_grading.essay_type')
      .then(saved => {
        if (!cancelled && saved) setEssayTypeRaw(saved);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [initialSession?.essayType]);
  useEffect(() => {
    if (initialSession?.gradeLevel) return;
    let cancelled = false;
    TauriAPI.getSetting('essay_grading.grade_level')
      .then(saved => {
        if (!cancelled && saved && !gradeLevelExplicitRef.current) {
          setGradeLevelRaw(saved);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [initialSession?.gradeLevel]);

  // ★ 图片存储状态（保存原图用于预览和多模态批改）
  const [uploadedImages, setUploadedImages] = useState<UploadedImage[]>([]);
  // 同步镜像：供稳定引用的回调（如单图 OCR 重试）读取最新图片列表
  const uploadedImagesRef = useRef(uploadedImages);
  uploadedImagesRef.current = uploadedImages;
  // ★ 题目元数据状态（作文题目/要求/参考材料）
  const [topicText, setTopicText] = useState('');
  const topicEditedRef = useRef(false);
  const editTopicText = useCallback((text: string) => {
    draftEditRef.current++;
    topicEditedRef.current = true;
    setTopicText(text);
  }, []);
  const [topicImages, setTopicImages] = useState<UploadedImage[]>([]);

  // ★ 已持久化内容基准（正文 + 题目 + 图片）。保存为结构化对象而非快照字符串，
  // 使回看轮次时可以只修正正文基准，而不吞掉题目/图片的未保存修改。
  const persistedBaselineRef = useRef<EssayContentState>({
    inputText: initialSession?.inputText ?? '',
    topicText: '',
    uploadedImages: [],
    topicImages: [],
  });
  const persistedDirtySnapshotRef = useRef(essayDirtySnapshot(persistedBaselineRef.current));
  const patchPersistedBaseline = useCallback((patch: Partial<EssayContentState>) => {
    persistedBaselineRef.current = { ...persistedBaselineRef.current, ...patch };
    persistedDirtySnapshotRef.current = essayDirtySnapshot(persistedBaselineRef.current);
  }, []);

  const currentDirtySnapshotRef = useRef(persistedDirtySnapshotRef.current);
  currentDirtySnapshotRef.current = essayDirtySnapshot({
    inputText,
    topicText,
    uploadedImages,
    topicImages,
  });

  // ★ 仅在会话 id 变化（真正换会话）时重置脏基准与会话上下文状态，防止上一个会话的题目/图片泄漏到新会话。
  const prevInitialSessionIdRef = useRef<string | undefined>(initialSession?.id);
  useEffect(() => {
    const prevId = prevInitialSessionIdRef.current;
    prevInitialSessionIdRef.current = initialSession?.id;
    if (prevId !== initialSession?.id) {
      initialSessionInputRef.current = initialSession?.inputText ?? '';
      restoreInputText(initialSession?.inputText ?? '');
      bodyEditedRef.current = false;
      lastSharedDraftRef.current = null;
      setAlternateDraft(null);
      topicEditedRef.current = false;
      setTopicText('');
      setUploadedImages([]);
      setTopicImages([]);
      setAppliedSuggestionKeys(new Set());
      draftRestoredRef.current = false;
      setDraftHydrationDone(false);
      restoredDraftRef.current = null;
      completedRoundNumberRef.current = 0;
    }
    patchPersistedBaseline({
      inputText: initialSession?.inputText ?? '',
      topicText: '',
      uploadedImages: [],
      topicImages: [],
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSession?.id, patchPersistedBaseline]);

  // 未批改的草稿本身就是已保存的正文。修订稿仍与所选批改轮次比较。
  const matchesSharedDraft = useCallback(() => {
    const draft = lastSharedDraftRef.current;
    return !sentDraftRef.current && draft !== null && !lastGradedInputRef.current && currentDirtySnapshotRef.current === essayDirtySnapshot({
      ...persistedBaselineRef.current, inputText: draft.inputText, topicText: draft.topicText ?? persistedBaselineRef.current.topicText,
    });
  }, []);

  useEffect(() => {
    const resourceId = dstuMode.resourceId ?? initialSession?.id;
    if (!resourceId) return;
    return registerContentDirtyChecker('essay', resourceId, () => {
      const baseline = persistedBaselineRef.current;
      const current = gradingContextRef.current;
      if (imagesChanged(current.uploadedImages, baseline.uploadedImages) ||
          imagesChanged(current.topicImages, baseline.topicImages)) return true;
      // 资料库卸载会主动提交 dirty 资源。本机备份、已自动保存的初稿都不能再次提交。
      if (!bodyEditedRef.current && !topicEditedRef.current && !lastSharedDraftRef.current) return false;
      if (sentDraftRef.current || pendingDraftRef.current || (!lastSharedDraftRef.current && (bodyEditedRef.current || topicEditedRef.current))) return true;
      return currentDirtySnapshotRef.current !== persistedDirtySnapshotRef.current && !matchesSharedDraft();
    });
  }, [dstuMode.resourceId, initialSession?.id, matchesSharedDraft]);

  // 监听全局顶栏的设置按钮点击事件（移动端）- 切换模式
  // TODO: Migrate 'essay:openSettings' to a centralised event hook/registry
  //       (e.g. useAppEvent or EventBus) so that the event source and consumer are
  //       co-located in a single registry rather than scattered across files.
  useEffect(() => {
    const handleToggleSettings = (evt: Event) => {
      // ★ 标签页：检查 targetResourceId 是否匹配（无 targetResourceId 时兼容旧调用）
      const detail = (evt as CustomEvent<{ targetResourceId?: string; open?: boolean }>).detail;
      if (detail?.targetResourceId && dstuMode.resourceId && detail.targetResourceId !== dstuMode.resourceId) {
        return;
      }
      setShowPromptEditor(prev => typeof detail?.open === 'boolean' ? detail.open : !prev);
    };
    window.addEventListener('essay:openSettings', handleToggleSettings);
    return () => {
      window.removeEventListener('essay:openSettings', handleToggleSettings);
    };
  }, [dstuMode.resourceId]);

  // 向宿主（资源工作区侧边栏的"批改设置"标签）回报设置页开合状态，
  // 使侧边栏入口能正确渲染选中态
  useEffect(() => {
    const resourceId = dstuMode.resourceId;
    if (!resourceId) return;
    window.dispatchEvent(new CustomEvent('essay:settingsVisibility', {
      detail: { resourceId, open: showPromptEditor },
    }));
  }, [showPromptEditor, dstuMode.resourceId]);

  // 批阅模式状态
  const [modes, setModes] = useState<GradingMode[]>([]);
  const modesRef = useRef(modes);
  modesRef.current = modes;
  const [modeId, setModeIdRaw] = useState(() => {
    if (initialSession?.modeId) {
      return canonicalizeEssayModeId(initialSession.modeId);
    }
    try {
      const savedLocal = window.localStorage?.getItem(ESSAY_SELECTED_MODE_STORAGE_KEY);
      if (savedLocal) return canonicalizeEssayModeId(savedLocal);
    } catch {}
    return 'practice';
  }); // 默认使用日常练习模式

  // 包装 setModeId：每次切换模式时持久化到全局设置（新作文默认值）与当前会话（重开恢复）
  const modeSessionIdRef = useRef<string | undefined>(undefined);
  modeSessionIdRef.current = currentSession?.id || initialSession?.id;
  const setModeId = useCallback((id: string) => {
    setModeIdRaw(id);
    try {
      window.localStorage?.setItem(ESSAY_SELECTED_MODE_STORAGE_KEY, id);
    } catch {}
    const targetMode = modesRef.current.find((m) => m.id === id);
    const recommendedGrade = recommendedGradeLevelForMode(
      id,
      targetMode ? targetMode.is_builtin : true,
    );
    if (recommendedGrade !== null) {
      gradeLevelExplicitRef.current = false;
      setGradeLevelRaw(recommendedGrade);
      TauriAPI.saveSetting('essay_grading.grade_level', recommendedGrade).catch(() => {
        console.warn('[EssayGrading] Failed to persist gradeLevel');
      });
    }
    TauriAPI.saveSetting('essay_grading.mode_id', id).catch(() => {
      console.warn('[EssayGrading] Failed to persist modeId');
    });
    const sessionId = modeSessionIdRef.current;
    if (sessionId) {
      TauriAPI.saveSetting(essaySessionModeKey(sessionId), id).catch(() => {
        console.warn('[EssayGrading] Failed to persist session modeId');
      });
    }
  }, []);

  // 当恢复的批阅模式属于标准考试（雅思/托福/四六级/考研）或自定义模式，而当前仍处于默认高中生档位时自动纠偏
  useEffect(() => {
    if (initialSession?.gradeLevel || gradeLevelExplicitRef.current) return;
    if (gradeLevel !== 'high_school') return;
    const activeMode = modes.find((m) => m.id === modeId);
    const recommendedGrade = recommendedGradeLevelForMode(
      modeId,
      activeMode ? activeMode.is_builtin : true,
    );
    if (recommendedGrade && recommendedGrade !== 'high_school') {
      setGradeLevelRaw(recommendedGrade);
    }
  }, [modes, modeId, gradeLevel, initialSession?.gradeLevel]);

  // 模型选择状态
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelId, setModelIdRaw] = useState(''); // 空字符串表示使用默认模型

  // 包装 setModelId：用户切换模型时持久化到全局设置（启动时经 loadModels 校验恢复）
  const setModelId = useCallback((id: string) => {
    setModelIdRaw(id);
    TauriAPI.saveSetting('essay_grading.model_id', id).catch(() => {
      console.warn('[EssayGrading] Failed to persist modelId');
    });
  }, []);

  const isGrading = gradingStream.isGrading ?? false;
  const isPartialResult = gradingStream.isPartialResult ?? false;
  // 当前轮次
  const currentRound = rounds[currentRoundIndex];
  // 流式结果（包括停止后保留的片段）属于实际提交的版本，不能套用回退后的历史正文。
  const [submission, setSubmission] = useState<{ text: string; number: number; baseRoundId?: string } | null>(null);
  const streamingSource = isGrading || isPartialResult || !currentRound ? submission : null;
  const currentRoundNumber = streamingSource?.number ?? currentRound?.round_number ?? (rounds.length + 1);
  const originalText = streamingSource?.text ?? currentRound?.input_text ?? inputText;
  const partialResult = isGrading || isPartialResult;
  const totalRounds = rounds.length;

  // 首字前停止时没有可保留的片段。恢复上一轮评语，同时保留编辑区的修订稿。
  const gradingResult = gradingStream.gradingResult || (
    submission && !isGrading && !gradingStream.error ? currentRound?.grading_result ?? '' : ''
  );

  // ★ 当前批改配置上下文的实时镜像（每次渲染同步），供异步回调同步读取，
  // 避免恢复/轮次加载/批改收尾直接依赖大量状态导致回调不稳定
  const gradingContextRef = useRef<GradingContext>({
    topicText,
    uploadedImages,
    topicImages,
    modeId,
    modelId,
    essayType,
    gradeLevel,
    customPrompt,
  });
  gradingContextRef.current = {
    topicText,
    uploadedImages,
    topicImages,
    modeId,
    modelId,
    essayType,
    gradeLevel,
    customPrompt,
  };

  // ★ 最新状态的同步镜像：供全局事件监听器/异步回调读取，
  // 避免监听器闭包依赖 inputText/gradingResult/isGrading 导致每次击键都重建并重挂监听
  const inputTextRef = useRef(inputText);
  inputTextRef.current = inputText;
  const gradingResultRef = useRef(gradingResult);
  gradingResultRef.current = gradingResult;
  const isGradingRef = useRef(isGrading);
  isGradingRef.current = isGrading;

  // 加载模型列表（并恢复持久化的模型选择；已被删除的模型回落到默认模型）
  const loadModels = useCallback(async () => {
    try {
      const loadedModels = await EssayGradingAPI.getModels();
      setModels(loadedModels);
      let savedModelId: string | null = null;
      try {
        savedModelId = await TauriAPI.getSetting('essay_grading.model_id');
      } catch {}
      setModelIdRaw(prev => {
        // 当前选择仍有效则保持；否则依次尝试持久化值 → 默认模型 → 第一个模型
        if (prev && loadedModels.some(m => m.id === prev)) return prev;
        if (savedModelId && loadedModels.some(m => m.id === savedModelId)) return savedModelId;
        const defaultModel = loadedModels.find(m => m.is_default);
        if (defaultModel) return defaultModel.id;
        if (loadedModels.length > 0) return loadedModels[0].id;
        return '';
      });
    } catch (error: unknown) {
      console.error('[EssayGrading] Failed to load models:', error);
      showGlobalNotification('error', t('essay_grading:errors.load_models_failed'));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 加载批阅模式（提取为 useCallback 以便在保存后重新调用）
  const loadModes = useCallback(async () => {
    try {
      const serverModes = await EssayGradingAPI.getGradingModes();
      const mergedModes = mergeModesWithLocalCustom(serverModes);
      setModes(mergedModes);

      // 确定最佳 modeId：initialSession > 持久化设置 > local custom > practice > 第一个
      setModeIdRaw(prev => {
        if (mergedModes.find(m => m.id === prev)) return prev;
        const practiceMode = mergedModes.find(m => m.id === 'practice');
        return practiceMode?.id || (mergedModes.length > 0 ? mergedModes[0].id : prev);
      });
    } catch (error: unknown) {
      const localModes = readLocalCustomModes();
      if (localModes.length > 0) {
        setModes(localModes);
      }
      console.error('[EssayGrading] Failed to load modes:', error);
      showGlobalNotification('error', t('essay_grading:errors.load_modes_failed'));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 初始加载批阅模式和模型列表
  useEffect(() => {
    loadModes();
    loadModels();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 监听配置变更，及时刷新模型列表
  // 'api_configurations_changed' — fired by SettingsPanel when API keys are saved.
  // 'model_assignments_changed' — fired by ModelAssignmentPanel when model assignments update.
  // TODO: Migrate to a centralised event hook/registry (e.g. useAppEvent or EventBus).
  useEffect(() => {
    const reload = () => { void loadModels(); };
    try {
      window.addEventListener('api_configurations_changed', reload as EventListener);
      window.addEventListener('model_assignments_changed', reload as EventListener);
    } catch {}
    return () => {
      try {
        window.removeEventListener('api_configurations_changed', reload as EventListener);
        window.removeEventListener('model_assignments_changed', reload as EventListener);
      } catch {}
    };
  }, [loadModels]);

  // 加载持久化的批阅模式（仅在无 initialSession.modeId 时）
  // ★ 修复：持久化值同样需要经 canonicalizeEssayModeId 归一（旧版本可能存过别名 ID）
  useEffect(() => {
    if (initialSession?.modeId) return;
    const loadMode = async () => {
      try {
        const localSaved = window.localStorage?.getItem(ESSAY_SELECTED_MODE_STORAGE_KEY);
        if (localSaved && isLocalCustomModeId(localSaved)) {
          setModeIdRaw(localSaved);
          return;
        }
        const saved = await TauriAPI.getSetting('essay_grading.mode_id');
        if (saved) setModeIdRaw(canonicalizeEssayModeId(saved));
      } catch {}
    };
    loadMode();
  }, [initialSession?.modeId]);

  // 加载自定义 Prompt
  useEffect(() => {
    if (initialSession?.customPrompt) return;
    const loadPrompt = async () => {
      try {
        const saved = await TauriAPI.getSetting('essay_grading.prompt');
        setCustomPrompt(saved || t('essay_grading:prompt_editor.default_prompt'));
      } catch (error: unknown) {
        console.error('[EssayGrading] Failed to load prompt:', error);
        setCustomPrompt(t('essay_grading:prompt_editor.default_prompt'));
      }
    };
    loadPrompt();
  }, [initialSession?.customPrompt, t]);

  // 从 DSTU 会话恢复状态
  useEffect(() => {
    if (initialSession) {
      const generation = ++historyGenerationRef.current;
      const isCurrent = () => generation === historyGenerationRef.current;
      // 从 DSTU 会话加载轮次数据
      const restoreFromDstu = async () => {
        try {
          // 上下文属于整篇作文。和会话一起读取，避免先显示可切换的历史轮次、
          // 切换时再把仍在读取的题目和原图丢掉。
          const [session, restoredContext] = await Promise.all([
            EssayGradingAPI.getSession(initialSession.id),
            TauriAPI.getSetting(essaySessionContextKey(initialSession.id))
              .then(parseSessionContext)
              .catch(() => null),
          ]);
          if (!isCurrent()) return;
          if (session) {
            setCurrentSession(session);
            const restoredText = await loadSessionRounds(session.id, isCurrent);
            if (!isCurrent()) return;

            // ★ 恢复题目与图片（批改完成时随会话持久化到 settings KV，重开可恢复）
            const restoredTopic = restoredContext?.topicText ?? '';
            const restoredUploaded = fromPersistedImages(restoredContext?.uploadedImages);
            const restoredTopicImages = fromPersistedImages(restoredContext?.topicImages);
            // 草稿里的题目是更新的未保存编辑，优先于会话持久化值；两者均为空时显式清空，防止旧会话题目残留
            const draftTopic = restoredDraftRef.current?.topicText;
            if (!topicEditedRef.current) setTopicText(draftTopic ?? restoredTopic);
            if (restoredUploaded.length > 0 && uploadedImagesRef.current.length === 0) {
              // 恢复的图片登记为活跃：数量上限判定与删除/重试回调依赖该集合
              restoredUploaded.forEach(img => activeImageIdsRef.current.add(img.id));
              setUploadedImages(restoredUploaded);
            }
            if (restoredTopicImages.length > 0) {
              setTopicImages(prev => (prev.length > 0 ? prev : restoredTopicImages));
            }

            // ★ 修正脏检查基准：恢复后的持久化状态 = 最新轮次正文 + 已保存的题目/图片，
            // 否则从会话恢复后会被误判为"有未保存修改"
            patchPersistedBaseline({
              inputText: restoredText ?? (initialSession.inputText ?? ''),
              topicText: restoredTopic,
              uploadedImages: restoredUploaded,
              topicImages: restoredTopicImages,
            });
            // loadSessionRounds 先于会话上下文恢复完成；此处用已恢复的题目/图片
            // 重建“上一轮已批改”快照，避免重开后未改内容也能误提交重复轮次。
            if (restoredText !== null) {
              lastGradedInputRef.current = restoredText;
              lastGradedSnapshotRef.current = gradedSnapshotOf(restoredText, {
                ...gradingContextRef.current,
                topicText: restoredTopic,
                uploadedImages: restoredUploaded,
                topicImages: restoredTopicImages,
              });
            }
          }
        } catch (error: unknown) {
          console.error('[EssayGrading] Failed to restore from DSTU:', error);
        }
      };
      void restoreFromDstu();
      return () => { if (isCurrent()) historyGenerationRef.current = generation + 1; };
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSession?.id]);

  // ★ S-012: 草稿自动保存 ─ 防止关闭/刷新时丢失用户输入
  const effectiveSessionId = currentSession?.id || initialSession?.id;
  const draftKey = effectiveSessionId ? `essay_draft_${effectiveSessionId}` : 'essay_draft_new';
  const draftSettingKey = essayDraftSettingKey(effectiveSessionId);

  // ★ 尚未落盘的草稿快照（1s debounce 期间的最新编辑）：
  // 卸载 / 切换会话时立即 flush，保证"敲完 1 秒内关闭窗口"也不丢最后一笔。
  const pendingDraftRef = useRef<DraftWrite | null>(null);

  // 所有用户草稿保存路径共用同一套冲突判断。仅比较当前设备实际改写过的字段。
  const persistDraft = useCallback(async (write: DraftWrite, clearAll = false): Promise<boolean> => {
    const { draftKey, settingKey, payload, contextKey } = write;
    const revision = ++draftEditRef.current;
    const base = sentDraftRef.current ?? lastSharedDraftRef.current;
    const editBody = clearAll || (bodyEditedRef.current && (
      payload.inputText !== (base?.inputText ?? '') || payload.baseRoundId !== base?.baseRoundId ||
      JSON.stringify(payload.appliedSuggestionKeys) !== JSON.stringify(base?.appliedSuggestionKeys)
    ));
    const editTopic = clearAll || (topicEditedRef.current && payload.topicText !== base?.topicText);
    try {
      // 在首次 await 前保住最后一笔。本机写入随新编辑同步更新，也可识别重新挂载后的新稿。
      const local = localStorage.getItem(draftKey);
      const staged = payload.inputText || payload.topicText ? JSON.stringify(payload) : local;
      if (staged !== null && staged !== local) localStorage.setItem(draftKey, staged);
      const isCurrent = () => revision === draftEditRef.current && localStorage.getItem(draftKey) === staged;
      ensurePublicSettingKey(settingKey);
      const raw = await getSettingStrict(settingKey);
      if (!isCurrent()) return false;
      const remote = raw ? parseEssayDraft(raw) : null;
      const merged = mergeEssayDraft(base, payload, remote, editBody, editTopic);
      if (!merged) {
        showGlobalNotification('error', t('essay_grading:draft.conflict'));
        return false;
      }
      const remove = !merged.inputText && !merged.topicText;
      if (remove && !clearAll && contextKey && !payload.topicText && (editTopic || base?.topicText === '')) {
        await clearSavedTopic(contextKey, isCurrent);
        if (!isCurrent()) return false;
        const latest = await getSettingStrict(settingKey);
        if (!isCurrent()) return false;
        if (latest !== raw) {
          showGlobalNotification('error', t('essay_grading:draft.conflict'));
          return false;
        }
      }
      // 服务端可能已执行本次写入但尚未回执，后续撤销必须参照已发出的值。
      sentDraftRef.current = payload;
      if (remove) {
        await clearEssayDraft(draftKey, settingKey, true, clearAll ? contextKey : undefined, isCurrent);
      } else {
        await TauriAPI.saveSetting(settingKey, JSON.stringify(merged));
      }
      if (sentDraftRef.current === payload) {
        // 保留本机看到的基准，另一端改过的字段不能在下次保存时被当成用户主动改回。
        lastSharedDraftRef.current = payload;
      }
      return revision === draftEditRef.current;
    } catch (error: unknown) {
      console.warn('[EssayGrading] Failed to persist draft', error);
      if (revision === draftEditRef.current) {
        showGlobalNotification('error', t(clearAll ? 'essay_grading:draft.clear_failed' : 'essay_grading:draft.write_failed'));
      }
      return false;
    } finally {
      if (sentDraftRef.current === payload) sentDraftRef.current = null;
    }
  }, [t]);

  const flushPendingDraftNow = useCallback(() => {
    const pending = pendingDraftRef.current;
    pendingDraftRef.current = null;
    if (!pending) return;
    if (!draftRestoredRef.current) {
      // 恢复尚未完成时不远程写入，保住页面关闭前最后送达的本机输入。
      try {
        localStorage.setItem(pending.draftKey, JSON.stringify(pending.payload));
      } catch (error) {
        console.warn('[EssayGrading] Failed to retain a pending edit', error);
      }
      return;
    }
    const closing = {
      saved: persistDraft(pending),
      local: pending.payload.inputText || pending.payload.topicText ? JSON.stringify(pending.payload) : null,
    };
    closingDrafts.set(pending.settingKey, closing);
    void closing.saved.finally(() => {
      if (closingDrafts.get(pending.settingKey) === closing) closingDrafts.delete(pending.settingKey);
    });
  }, [persistDraft]);

  // 自动保存、即时关闭和显式保存共用一份快照。提交中暂时没有 currentRound，
  // 仍保留发起本次修订时的轮次，避免中断后把草稿配给另一轮。
  const draftBaseRoundId = currentRound?.id ?? gradingStream.currentRoundId
    ?? submission?.baseRoundId ?? restoredDraftRef.current?.baseRoundId;
  const getDraftPayload = useCallback((): EssayDraftPayload => {
    const draftInputText = inputText === lastGradedInputRef.current ? '' : inputText;
    return {
      inputText: draftInputText,
      topicText,
      baseRoundId: draftInputText ? draftBaseRoundId : undefined,
      appliedSuggestionKeys: draftInputText && appliedSuggestionKeys.size > 0
        ? Array.from(appliedSuggestionKeys)
        : undefined,
    };
  }, [inputText, topicText, appliedSuggestionKeys, draftBaseRoundId]);

  const needsDraftWrite = useCallback((payload: EssayDraftPayload) => {
    if (!bodyEditedRef.current && !topicEditedRef.current) return false;
    // 已收到自动保存成功的同一份内容不可在关闭时重放，其他浏览器可能已经续写。
    const saved = sentDraftRef.current ?? lastSharedDraftRef.current;
    return !saved || saved.inputText !== payload.inputText || saved.topicText !== payload.topicText ||
      saved.baseRoundId !== payload.baseRoundId ||
      JSON.stringify(saved.appliedSuggestionKeys) !== JSON.stringify(payload.appliedSuggestionKeys);
  }, []);

  // ★ S-012: debounce 保存草稿到 localStorage + SQLite settings（1s）
  // 图片 base64 体积过大，不进草稿。
  // 恢复完成前不定时写入/删除，避免挂载初期把待恢复的 SQLite 草稿冲掉。
  // 若此时已开始编辑，也要为卸载/pagehide 保留一份可立即写出的快照。
  // ★ 回看轮次时正文等于已批改轮次文本，不属于未保存编辑：不把旧轮次正文写进
  // 草稿（否则下次打开会被当作「未保存修改」覆盖最新轮次正文）
  useEffect(() => {
    const payload = getDraftPayload();
    if (!needsDraftWrite(payload)) {
      pendingDraftRef.current = null;
      return;
    }
    const pending = {
      draftKey, settingKey: draftSettingKey, payload,
      contextKey: effectiveSessionId && (topicEditedRef.current || persistedBaselineRef.current.topicText)
        ? essaySessionContextKey(effectiveSessionId) : undefined,
    };
    pendingDraftRef.current = pending;
    if (!draftHydrationDone) return;

    const timer = setTimeout(() => {
      // 期间已被 flush / 清除（如批改完成后清草稿）时不再补写
      if (pendingDraftRef.current !== pending) return;
      flushPendingDraftNow();
    }, 1000);
    // 这里只清定时器：卸载 / draftKey 切换的"立即落盘"由下方仅依赖 draftKey 的
    // effect 负责（它的 cleanup 只在卸载或切换会话时执行，不会退化成每次击键都写盘）
    return () => clearTimeout(timer);
  }, [getDraftPayload, currentRound, draftKey, draftSettingKey, draftHydrationDone, needsDraftWrite, flushPendingDraftNow, effectiveSessionId]);

  // ★ S-012: 卸载 / draftKey 变化（切换会话）时立即 flush 待写入草稿。
  // cleanup 只在 key 变化或卸载时执行；debounce 已落盘时 pendingDraftRef 为 null，不会重复写。
  useEffect(() => {
    return () => {
      flushPendingDraftNow();
    };
  }, [draftKey, flushPendingDraftNow]);

  // ★ S-012: 刷新 / 关闭页面（pagehide）也立即落盘，覆盖 React 未能卸载的关闭路径
  useEventRegistry(
    [
      {
        target: 'window',
        type: 'pagehide',
        listener: () => flushPendingDraftNow(),
      },
    ],
    [flushPendingDraftNow],
  );

  // ★ S-012: 组件初始化时恢复草稿（兼容旧版纯文本草稿）
  // 应用启动时可能从旧 WebView 备份填充 localStorage。即使它非空也要读共享草稿。
  // 两份旧稿没有可比较的版本号，默认展示共享稿，允许核对并复制本机内容。
  useEffect(() => {
    const resuming = draftRestoredRef.current;
    if (resuming) {
      // 移动端返回资料库会保留工作台。仅重读已确认保存且未再编辑的初稿。
      if (!isActive || pendingDraftRef.current || gradingInFlightRef.current || lastGradedInputRef.current) return;
      if ((bodyEditedRef.current || topicEditedRef.current) && !matchesSharedDraft()) return;
      bodyEditedRef.current = false;
      topicEditedRef.current = false;
      setDraftHydrationDone(false);
    }
    const generation = historyGenerationRef.current;
    let cancelled = false;

    const applyDraft = (draft: EssayDraftPayload) => {
      const { inputText: draftText, baseRoundId, appliedSuggestionKeys: draftAppliedKeys = [] } = draft;
      let draftTopic = draft.topicText;
      // 若草稿中正文已空且仅残留未修改的内置示例题目（如「坚持」），自动丢弃该幽灵示例题目，避免新作文被隐形跑题
      const sampleTopic = t('essay_grading:workbench.sample.topic');
      if (!draftText.trim() && draftTopic?.trim() === sampleTopic.trim()) {
        draftTopic = '';
      }
      const currentBody = inputTextRef.current;
      const isUntouchedInitialOrRound =
        resuming || currentBody === initialSessionInputRef.current ||
        (Boolean(lastGradedSnapshotRef.current) && currentBody === lastGradedInputRef.current);
      const applyText = Boolean((resuming || draftText) && !bodyEditedRef.current && isUntouchedInitialOrRound);
      if (applyText) {
        restoreInputText(draftText);
        if (draftAppliedKeys.length > 0) {
          setAppliedSuggestionKeys(new Set(draftAppliedKeys));
        }
      }
      // SQLite 草稿可能晚于已批改题目到达。只让手工编辑（包括删空）优先于草稿。
      if (draftTopic !== undefined && !topicEditedRef.current) setTopicText(draftTopic);
      if (applyText || draftTopic !== undefined) {
        restoredDraftRef.current = {
          inputText: applyText ? draftText : '',
          topicText: draftTopic,
          baseRoundId: applyText ? baseRoundId : undefined,
          ...(applyText && draftAppliedKeys.length > 0 ? { appliedSuggestionKeys: draftAppliedKeys } : {}),
        };
      }
    };

    let localRaw: string | null = null;
    try {
      localRaw = localStorage.getItem(draftKey);
    } catch {
      localRaw = null;
    }
    const local = localRaw ? parseEssayDraft(localRaw) : null;
    const saving = closingDrafts.get(draftSettingKey);
    const read = saving && (saving.local === null || saving.local === localRaw)
      ? saving.saved.then(() => getSettingStrict(draftSettingKey))
      : getSettingStrict(draftSettingKey);
    void read
      .catch((error: unknown) => {
        console.warn('[EssayGrading] S-012: Failed to load draft setting', error);
        return undefined;
      })
      .then((stored) => {
        if (cancelled || generation !== historyGenerationRef.current) return;
        if (resuming && (stored === undefined || bodyEditedRef.current || topicEditedRef.current)) return;
        const shared = stored ? parseEssayDraft(stored) : null;
        const previousShared = lastSharedDraftRef.current;
        lastSharedDraftRef.current = shared;
        const differentLocal = local && (!shared || local.inputText !== shared.inputText || local.topicText !== shared.topicText);
        setAlternateDraft(differentLocal ? local : null);
        if (!shared && resuming) {
          // 共享稿已在别处清空。本地副本仅供核对，不复活到编辑区。
          restoredDraftRef.current = null;
          restoreInputText(initialSessionInputRef.current);
          setTopicText(previousShared ? '' : persistedBaselineRef.current.topicText);
          return;
        }
        // 离线仍可继续写本机稿。在线时未读到共享稿不能分辨旧备份与尚未同步的编辑。
        const draft = shared ?? (navigator.onLine ? null : local);
        if (!draft) return;
        if ((!differentLocal || !shared) && !bodyEditedRef.current && !topicEditedRef.current) {
          try {
            const serialized = stored ?? JSON.stringify(draft);
            if (serialized !== localRaw && localStorage.getItem(draftKey) === localRaw) {
              localStorage.setItem(draftKey, serialized);
            }
          } catch {
            // 回写失败不影响本次恢复
          }
        }
        applyDraft(draft);
      })
      .finally(() => {
        if (!cancelled) {
          // StrictMode 可能在查询途中清理并重跑 effect，只标记真正完成的读取。
          draftRestoredRef.current = true;
          setDraftHydrationDone(true);
        }
      });

    return () => {
      cancelled = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, draftSettingKey, isActive]);

  // ★ S-012: 会话创建后迁移草稿 key（从 'new' 到真实 sessionId）
  // localStorage 与 SQLite 副本一起迁移，避免任一存储被清理后丢草稿。
  useEffect(() => {
    if (currentSession?.id && !initialSession?.id) {
      const sessionId = currentSession.id;
      let oldDraft: string | null = null;
      try {
        oldDraft = localStorage.getItem('essay_draft_new');
      } catch {
        oldDraft = null;
      }
      if (oldDraft) {
        try {
          localStorage.setItem(`essay_draft_${sessionId}`, oldDraft);
          localStorage.removeItem('essay_draft_new');
        } catch (e: unknown) {
          console.warn('[EssayGrading] S-012: Failed to migrate draft key', e);
        }
      }
      void (async () => {
        try {
          const settingPayload = oldDraft ?? (await TauriAPI.getSetting(essayDraftSettingKey(null)));
          if (!settingPayload) return;
          await TauriAPI.saveSetting(essayDraftSettingKey(sessionId), settingPayload);
          await TauriAPI.deleteSetting(essayDraftSettingKey(null));
        } catch (error: unknown) {
          console.warn('[EssayGrading] S-012: Failed to migrate draft setting', error);
        }
      })();
    }
  }, [currentSession?.id, initialSession?.id]);

  // 「保存并关闭」挂点（照抄翻译 saveCurrentSessionRef 范式：闭包经 ref 每帧更新，
  // 注册保持稳定）。作文正文没有轮次之外的落盘 API（正文只随批改轮次持久化，
  // dstuMode.onSessionSave 也只写元数据，不自造第二套 DSTU 写入），故复用两条
  // 现有等价落盘路径：
  //  1) 题目/图片 → 会话上下文 KV（与批改收尾同一路径，restoreFromDstu 可恢复）
  //  2) 正文/题目 → S-012 草稿同步写入（跳过 debounce；重开时草稿优先于轮次正文恢复）
  // 修订正文仍与所选批改轮次比较；只读打开共享初稿时不需要重复保存。
  const saveCurrentContentRef = useRef<() => Promise<void>>(async () => undefined);
  saveCurrentContentRef.current = async () => {
    const savingSnapshot = currentDirtySnapshotRef.current;
    const payload = getDraftPayload();
    const writeDraft = needsDraftWrite(payload);
    const baseline = persistedBaselineRef.current;
    const saveImages = imagesChanged(uploadedImages, baseline.uploadedImages);
    const saveTopicImages = imagesChanged(topicImages, baseline.topicImages);
    const saveTopic = topicEditedRef.current && topicText !== baseline.topicText &&
      lastSharedDraftRef.current?.topicText !== topicText;
    if (!writeDraft && !saveTopic && !saveImages && !saveTopicImages) return;
    if (!draftHydrationDone) throw new Error('[EssayGrading] draft still loading');
    const ensureUnchanged = () => {
      // saveContentNow 以 handler 成功作为关闭依据。期间若又有编辑，保留新草稿并阻止关窗。
      if (savingSnapshot !== currentDirtySnapshotRef.current) {
        throw new Error('[EssayGrading] content changed while saving');
      }
    };
    const sessionId = currentSession?.id || initialSession?.id;
    if (writeDraft) {
      pendingDraftRef.current = null;
      const saved = await persistDraft({
        draftKey, settingKey: draftSettingKey, payload,
        contextKey: sessionId && !saveTopic && baseline.topicText ? essaySessionContextKey(sessionId) : undefined,
      });
      if (!saved) throw new Error('[EssayGrading] draft was not saved');
      ensureUnchanged();
    }
    if (sessionId && (saveTopic || saveImages || saveTopicImages)) {
      // 图片和题目共用一个设置。只替换实际编辑过的字段，读失败时不能以空值覆盖。
      const key = essaySessionContextKey(sessionId);
      const stored = await getSettingStrict(key);
      const context = parseSessionContext(stored);
      if (stored && !context) throw new Error('[EssayGrading] invalid session context');
      ensureUnchanged();
      await TauriAPI.saveSetting(key, serializeSessionContext({
        topicText: saveTopic ? topicText : context?.topicText ?? '',
        uploadedImages: saveImages ? uploadedImages : context?.uploadedImages ?? [],
        topicImages: saveTopicImages ? topicImages : context?.topicImages ?? [],
      }));
      patchPersistedBaseline({
        ...(saveTopic && { topicText }),
        ...(saveImages && { uploadedImages }),
        ...(saveTopicImages && { topicImages }),
      });
      ensureUnchanged();
    } else if (!sessionId && (saveImages || saveTopicImages)) {
      throw new Error('[EssayGrading] cannot persist images without a session id');
    }
  };

  useEffect(() => {
    const resourceId = dstuMode.resourceId ?? initialSession?.id;
    if (!resourceId) return;
    return registerContentSaveHandler('essay', resourceId, () =>
      saveCurrentContentRef.current()
    );
  }, [dstuMode.resourceId, initialSession?.id]);

  // 标记"某段正文已被批改过"：同时更新文本基准与完整快照（内容 + 批改配置）
  const markInputAsGraded = useCallback((text: string) => {
    lastGradedInputRef.current = text;
    lastGradedSnapshotRef.current = gradedSnapshotOf(text, gradingContextRef.current);
  }, []);

  // 加载会话轮次；返回恢复到输入框的最新轮次正文（无轮次时返回 null）
  const loadSessionRounds = useCallback(async (sessionId: string, isCurrent: () => boolean): Promise<string | null> => {
    try {
      const sessionRounds = await EssayGradingAPI.getRounds(sessionId);
      if (!isCurrent()) return null;
      setRounds(sessionRounds);
      if (sessionRounds.length > 0) {
        // 显示最新轮次（优先最近一轮有正文的批改结果，避免历史空轮覆盖可读结果）
        let targetIndex = sessionRounds.length - 1;
        if (!sessionRounds[targetIndex]?.grading_result?.trim()) {
          for (let i = sessionRounds.length - 1; i >= 0; i -= 1) {
            if (sessionRounds[i]?.grading_result?.trim()) {
              targetIndex = i;
              break;
            }
          }
        }
        setCurrentRoundIndex(targetIndex);
        const latestRound = sessionRounds[targetIndex];
        const restoredDraft = restoredDraftRef.current;
        // getSession 也可能很慢，必须以挂载时的正文为准。草稿已由 applyDraft
        // 连同采纳标记一起恢复，其后用户的新输入（包括删空）不能被历史覆盖。
        if (!restoredDraft?.inputText && !bodyEditedRef.current) {
          restoreInputText(prev => prev === initialSessionInputRef.current ? latestRound.input_text : prev);
        }
        setGradingResult(latestRound.grading_result);
        markInputAsGraded(latestRound.input_text);
        return latestRound.input_text;
      }
      return null;
    } catch (error: unknown) {
      console.error('[EssayGrading] Failed to load rounds:', error);
      return null;
    }
  }, [setGradingResult, markInputAsGraded]);

  // SQLite 草稿与历史轮次可能以任意顺序到达。只恢复关联结果和脏检查基准，
  // 不重放切换动作，否则会把草稿和已采纳建议替换成旧正文。
  useEffect(() => {
    const baseRoundId = restoredDraftRef.current?.baseRoundId;
    if (!draftHydrationDone || !baseRoundId || !rounds.length || gradingInFlightRef.current) return;
    const index = rounds.findIndex(round => round.id === baseRoundId);
    if (index < 0) {
      // 原轮次已不存在，采纳标记不能沿用到其他轮次。
      setAppliedSuggestionKeys(new Set());
      return;
    }
    const base = rounds[index];
    setCurrentRoundIndex(index);
    setGradingResult(base.grading_result);
    patchPersistedBaseline({ inputText: base.input_text });
    lastGradedInputRef.current = base.input_text;
    lastGradedSnapshotRef.current = essayGradedSnapshot(persistedBaselineRef.current, gradingContextRef.current);
  }, [draftHydrationDone, rounds, setGradingResult, patchPersistedBaseline]);

  // ★ 待确认的轮次切换目标（null = 无待确认）：脏正文时经对话框确认后再切换
  const [pendingRoundIndex, setPendingRoundIndex] = useState<number | null>(null);

  // 真正执行轮次切换（handleSelectRound 已完成边界/脏检查）
  const applyRoundSelection = useCallback((index: number) => {
    historyGenerationRef.current++;
    restoredDraftRef.current = null;
    setSubmission(null);
    setCurrentRoundIndex(index);
    const round = rounds[index];
    // 仅在确认丢弃草稿后同步移除旧正文。纯回看历史不会写入草稿。
    if (inputTextRef.current !== lastGradedInputRef.current) bodyEditedRef.current = true;
    restoreInputText(round.input_text);
    setGradingResult(round.grading_result);
    markInputAsGraded(round.input_text);
    // ★ 回看轮次不误报脏：正文基准跟随所选轮次的正文（题目/图片基准不动，
    // 它们不会被轮次切换覆盖，若有未保存修改应跨轮次保持脏态）。
    // markInputAsGraded 同步了 lastGradedInputRef，因此草稿自动保存 effect
    // 会把「正文 == 当前轮次正文」视为无未保存编辑，不把旧轮次正文写入草稿。
    patchPersistedBaseline({ inputText: round.input_text });
    // 展示的批改结果换了轮次，已采纳状态随之重置
    setAppliedSuggestionKeys(new Set());
  }, [rounds, setGradingResult, markInputAsGraded, patchPersistedBaseline]);

  // 切换轮次（批改中禁止切换，避免覆盖流式结果）
  // ★ 正文相对当前展示轮次有未保存编辑时先确认——切换会用目标轮次正文覆盖输入区。
  // 用 DsAlertDialog 而非 window.confirm（Tauri WebView 可能不弹窗直接返回 false）
  const handleSelectRound = useCallback((index: number) => {
    const decision = evaluateRoundSwitch({
      targetIndex: index,
      currentIndex: currentRoundIndex,
      roundCount: rounds.length,
      isGrading,
      hasUnsavedBody: inputText !== lastGradedInputRef.current,
    });
    if (decision === 'needs-confirm') {
      setPendingRoundIndex(index);
      return;
    }
    if (decision === 'apply') {
      applyRoundSelection(index);
    }
  }, [isGrading, currentRoundIndex, rounds.length, inputText, applyRoundSelection]);

  const handlePrevRound = useCallback(() => {
    handleSelectRound(currentRoundIndex - 1);
  }, [handleSelectRound, currentRoundIndex]);

  const handleNextRound = useCallback(() => {
    handleSelectRound(currentRoundIndex + 1);
  }, [handleSelectRound, currentRoundIndex]);

  // ★ OCR 版本计数器（用于时序控制，防止旧请求覆盖新结果）
  const ocrVersionRef = useRef(0);
  // ★ 活跃图片 ID 集合（同步可读，用于 async 回调中判断图片是否已被删除）
  const activeImageIdsRef = useRef(new Set<string>());
  // ★ 正在读取（尚未入列）的图片名额预约数：与 activeImageIdsRef 联合做同步上限判定，
  // 修复连续快速拖拽两批图片时双双读到旧 uploadedImages.length 导致超限的竞态
  const pendingImageReadsRef = useRef(0);
  // ★ 图片批次代数：清空时自增，使清空前拖入、清空后才读完的批次被丢弃而非"复活"
  const imageBatchGenerationRef = useRef(0);
  // ★ OCR 重试 setTimeout 句柄集合：卸载时统一清理，防止卸载后 setState 泄漏
  const ocrRetryTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  // ★ 图片 id → 正文中的 OCR 占位符文本。上传时按顺序插入「第 x/y 张」占位符，
  // 识别完成后原位回填，保证最终文本顺序 = 上传顺序（并发 OCR 会乱序完成）
  const ocrPlaceholdersRef = useRef(new Map<string, string>());

  useEffect(() => {
    const retryTimers = ocrRetryTimersRef.current;
    const activeImageIds = activeImageIdsRef.current;
    return () => {
      retryTimers.forEach(timer => clearTimeout(timer));
      retryTimers.clear();
      // 清空活跃集合：在途 OCR Promise 回调据此跳过 setState
      activeImageIds.clear();
    };
  }, []);

  // ★ 文件拖拽处理（两阶段：即时显示缩略图 + 异步 OCR）
  // iPhone 照片多为 HEIC：先经平台原生解码转 JPEG，无法转换的逐个明确提示并剔除
  const convertHeicImages = useCallback(async (files: File[]): Promise<File[]> => {
    if (!files.some(isHeicFile)) return files;
    const { files: prepared, failures } = await prepareHeicFiles(files);
    for (const failure of failures) {
      showGlobalNotification(
        'error',
        describeHeicConversionError(failure, t),
        t('common:utils.notifications.heic_compat_title'),
      );
    }
    return prepared;
  }, [t]);

  const handleFilesDropped = useCallback(async (droppedFiles: File[]) => {
    if (droppedFiles.length === 0) return;
    const files = await convertHeicImages(droppedFiles);
    if (files.length === 0) return;

    // 筛选出图片文件
    const imageFiles = files.filter(file => 
      file.name.toLowerCase().match(/\.(png|jpg|jpeg|webp)$/)
    );
    // ★ 全部被过滤（如 HEIC）时明确提示，不再静默丢弃
    if (imageFiles.length === 0) {
      showGlobalNotification('warning', t('essay_grading:toast.unsupported_image_format'));
      return;
    }

    // 限制总图片数（已入列 + 读取中 + 新上传），基于同步可读的 ref 判定以避免并发拖拽竞态
    const remainingSlots = OCR_MAX_FILES - activeImageIdsRef.current.size - pendingImageReadsRef.current;
    if (remainingSlots <= 0) {
      showGlobalNotification('warning', t('essay_grading:toast.max_images_reached', { max: OCR_MAX_FILES }));
      return;
    }
    const limitedFiles = imageFiles.slice(0, remainingSlots);
    if (limitedFiles.length === 0) return;
    pendingImageReadsRef.current += limitedFiles.length;
    const batchGeneration = imageBatchGenerationRef.current;

    // ── 阶段 1：立即读取 base64 并显示缩略图（ocrStatus=pending） ──
    const readPromises = limitedFiles.map(file =>
      new Promise<UploadedImage>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => {
          const dataUrl = e.target?.result as string;
          const base64Content = dataUrl.split(',')[1];
          const version = ++ocrVersionRef.current;
          resolve({
            id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            fileName: file.name,
            base64: base64Content,
            ocrText: '',
            dataUrl,
            ocrStatus: 'pending',
            ocrVersion: version,
          });
        };
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.readAsDataURL(file);
      })
    );

    let pendingImages: UploadedImage[];
    try {
      pendingImages = await Promise.all(readPromises);
    } catch {
      pendingImageReadsRef.current -= limitedFiles.length;
      showGlobalNotification('error', t('essay_grading:toast.ocr_failed', { error: 'File read error' }));
      return;
    }
    // 读取期间发生清空 → 丢弃本批次，避免已清空的图片"复活"
    if (batchGeneration !== imageBatchGenerationRef.current) {
      pendingImageReadsRef.current -= limitedFiles.length;
      return;
    }

    // 立即添加到状态 → 缩略图即时可见（预约名额同步转正）
    pendingImages.forEach(img => activeImageIdsRef.current.add(img.id));
    pendingImageReadsRef.current -= limitedFiles.length;
    setUploadedImages(prev => [...prev, ...pendingImages]);

    // ★ 按上传顺序把「第 x/y 张」占位符插入正文，识别完成后原位回填
    const batchTotal = pendingImages.length;
    const batchPlaceholders = pendingImages.map((img, i) => {
      const placeholder = t('essay_grading:toast.ocr_placeholder', {
        current: i + 1,
        total: batchTotal,
        fileName: img.fileName,
      });
      ocrPlaceholdersRef.current.set(img.id, placeholder);
      return placeholder;
    });
    setInputText(prev => appendOcrPlaceholders(prev, batchPlaceholders));
    showGlobalNotification(
      'info',
      batchTotal > 1
        ? t('essay_grading:toast.ocr_processing_multi', { count: batchTotal })
        : t('essay_grading:toast.ocr_processing')
    );

    // ── 阶段 2：异步 OCR（并发限制 = 2，逐张完成立即回填，超时/失败自动重试 1 次） ──
    const OCR_CONCURRENCY = 2;
    const OCR_MAX_RETRIES = 1;
    const OCR_RETRY_DELAY_MS = 3000;
    let running = 0;
    let idx = 0;
    const queue = [...pendingImages];

    /** 对单张图片执行 OCR（含自动重试） */
    const executeOcrForImage = (img: UploadedImage, retryCount: number): void => {
      // 标记状态
      const statusLabel: OcrStatus = retryCount > 0 ? 'retrying' : 'processing';
      setUploadedImages(prev =>
        prev.map(p => p.id === img.id ? { ...p, ocrStatus: statusLabel, ocrRetryCount: retryCount } : p)
      );

      const capturedVersion = img.ocrVersion!;
      // ★ JS finally 总会执行，用 flag 区分"重试接管"和"真正结束"
      let scheduledRetry = false;

      ocrExtractText({ imageBase64: img.dataUrl })
        .then(text => {
          // ★ 时序控制：通过 ref 同步检查图片是否仍活跃（未被用户删除）
          if (!activeImageIdsRef.current.has(img.id)) return;
          setUploadedImages(prev => {
            const existing = prev.find(p => p.id === img.id);
            if (!existing || existing.ocrVersion !== capturedVersion) return prev; // stale
            return prev.map(p =>
              p.id === img.id ? { ...p, ocrText: text, ocrStatus: 'done' as OcrStatus } : p
            );
          });
          // ★ 原位回填占位符（占位符缺失时退回末尾追加），维持上传顺序
          const placeholder = ocrPlaceholdersRef.current.get(img.id) ?? '';
          ocrPlaceholdersRef.current.delete(img.id);
          const recognized = text.trim();
          if (recognized || placeholder) {
            // ★ OCR 回填同样受作文字符上限约束（此前仅手动输入路径限流）
            const merged = fillOcrPlaceholder(inputTextRef.current ?? '', placeholder, recognized);
            if (Array.from(merged).length > ESSAY_MAX_CHARS) {
              showGlobalNotification('warning', t('essay_grading:char_limit.truncated', { max: ESSAY_MAX_CHARS.toLocaleString() }));
            }
            setInputText(prev => {
              const next = fillOcrPlaceholder(prev, placeholder, recognized);
              const chars = Array.from(next);
              return chars.length > ESSAY_MAX_CHARS ? chars.slice(0, ESSAY_MAX_CHARS).join('') : next;
            });
          }
        })
        .catch((err: unknown) => {
          if (!activeImageIdsRef.current.has(img.id)) return;
          const msg = getErrorMessage(err);
          const isTimeout = msg === 'OCR_TIMEOUT';

          // ★ 超时或失败且未达重试上限 → 延迟自动重试
          if (retryCount < OCR_MAX_RETRIES) {
            scheduledRetry = true;
            setUploadedImages(prev =>
              prev.map(p => p.id === img.id
                ? { ...p, ocrStatus: 'retrying' as OcrStatus, ocrError: msg, ocrRetryCount: retryCount + 1 }
                : p
              )
            );
            const retryTimer = setTimeout(() => {
              ocrRetryTimersRef.current.delete(retryTimer);
              if (!activeImageIdsRef.current.has(img.id)) {
                running--;
                processNext();
                return;
              }
              executeOcrForImage(img, retryCount + 1);
            }, OCR_RETRY_DELAY_MS);
            ocrRetryTimersRef.current.add(retryTimer);
            return;
          }

          // 重试耗尽，标记最终失败
          setUploadedImages(prev => {
            const existing = prev.find(p => p.id === img.id);
            if (!existing || existing.ocrVersion !== capturedVersion) return prev;
            return prev.map(p =>
              p.id === img.id
                ? { ...p, ocrStatus: (isTimeout ? 'timeout' : 'error') as OcrStatus, ocrError: msg }
                : p
            );
          });
          // ★ 识别失败：移除正文中的占位符，避免残留「识别中」文案被提交批改
          const failedPlaceholder = ocrPlaceholdersRef.current.get(img.id);
          ocrPlaceholdersRef.current.delete(img.id);
          if (failedPlaceholder) {
            setInputText(prev => fillOcrPlaceholder(prev, failedPlaceholder, ''));
          }
          if (isTimeout) {
            showGlobalNotification('warning', t('essay_grading:toast.ocr_timeout', { fileName: img.fileName }));
          } else {
            showGlobalNotification('error', t('essay_grading:toast.ocr_failed', { error: msg }));
          }
        })
        .finally(() => {
          if (scheduledRetry) return; // 重试接管，不释放并发槽位
          running--;
          processNext();
        });
    };

    const processNext = (): void => {
      while (running < OCR_CONCURRENCY && idx < queue.length) {
        const img = queue[idx++];
        running++;
        executeOcrForImage(img, 0);
      }
    };

    processNext();
  }, [convertHeicImages, t, setInputText]);

  // 删除单张上传图片
  const handleRemoveImage = useCallback((imageId: string) => {
    activeImageIdsRef.current.delete(imageId); // ★ 同步标记删除，OCR 回调可立即感知
    // 识别尚未完成的图片：连同正文中的占位符一起移除
    const placeholder = ocrPlaceholdersRef.current.get(imageId);
    if (placeholder) {
      ocrPlaceholdersRef.current.delete(imageId);
      setInputText(prev => fillOcrPlaceholder(prev, placeholder, ''));
    }
    setUploadedImages(prev => prev.filter(img => img.id !== imageId));
  }, [setInputText]);

  // ★ OCR 失败图片的单图手动重试（点按失败缩略图触发；只针对 error/timeout 终态）
  const handleRetryImageOcr = useCallback((imageId: string) => {
    const img = uploadedImagesRef.current.find(i => i.id === imageId);
    if (!img || (img.ocrStatus !== 'error' && img.ocrStatus !== 'timeout')) return;
    if (!activeImageIdsRef.current.has(imageId)) return;

    const version = ++ocrVersionRef.current;
    setUploadedImages(prev =>
      prev.map(p => p.id === imageId
        ? { ...p, ocrStatus: 'processing' as OcrStatus, ocrError: undefined, ocrVersion: version }
        : p
      )
    );
    showGlobalNotification('info', t('essay_grading:toast.ocr_retrying_image', { fileName: img.fileName }));

    ocrExtractText({ imageBase64: img.dataUrl })
      .then(text => {
        if (!activeImageIdsRef.current.has(imageId)) return;
        setUploadedImages(prev => {
          const existing = prev.find(p => p.id === imageId);
          if (!existing || existing.ocrVersion !== version) return prev; // stale
          return prev.map(p =>
            p.id === imageId ? { ...p, ocrText: text, ocrStatus: 'done' as OcrStatus } : p
          );
        });
        if (text.trim()) {
          // 与批量 OCR 回填同口径：受作文字符上限约束
          const prevChars = Array.from(inputTextRef.current ?? '').length;
          if (prevChars + Array.from(text).length + 2 > ESSAY_MAX_CHARS) {
            showGlobalNotification('warning', t('essay_grading:char_limit.truncated', { max: ESSAY_MAX_CHARS.toLocaleString() }));
          }
          setInputText(prev => {
            const merged = prev ? `${prev}\n\n${text}` : text;
            const chars = Array.from(merged);
            return chars.length > ESSAY_MAX_CHARS ? chars.slice(0, ESSAY_MAX_CHARS).join('') : merged;
          });
        }
      })
      .catch((err: unknown) => {
        if (!activeImageIdsRef.current.has(imageId)) return;
        const msg = getErrorMessage(err);
        const isTimeout = msg === 'OCR_TIMEOUT';
        setUploadedImages(prev => {
          const existing = prev.find(p => p.id === imageId);
          if (!existing || existing.ocrVersion !== version) return prev;
          return prev.map(p =>
            p.id === imageId
              ? { ...p, ocrStatus: (isTimeout ? 'timeout' : 'error') as OcrStatus, ocrError: msg }
              : p
          );
        });
        if (isTimeout) {
          showGlobalNotification('warning', t('essay_grading:toast.ocr_timeout', { fileName: img.fileName }));
        } else {
          showGlobalNotification('error', t('essay_grading:toast.ocr_failed', { error: msg }));
        }
      });
  }, [t, setInputText]);

  // ★ 题目参考材料图片上传处理
  const handleTopicFilesDropped = useCallback(async (droppedFiles: File[]) => {
    if (droppedFiles.length === 0) return;
    const files = await convertHeicImages(droppedFiles);
    if (files.length === 0) return;
    const imageFiles = files.filter(file =>
      file.name.toLowerCase().match(/\.(png|jpg|jpeg|webp)$/)
    );
    // ★ 全部被过滤（如 HEIC）时明确提示，不再静默丢弃
    if (imageFiles.length === 0) {
      showGlobalNotification('warning', t('essay_grading:toast.unsupported_image_format'));
      return;
    }
    const remainingSlots = OCR_MAX_FILES - topicImages.length;
    if (remainingSlots <= 0) {
      showGlobalNotification('warning', t('essay_grading:toast.max_images_reached', { max: OCR_MAX_FILES }));
      return;
    }
    const limitedFiles = imageFiles.slice(0, remainingSlots);
    if (limitedFiles.length === 0) return;

    try {
      const processPromises = limitedFiles.map(file => {
        return new Promise<UploadedImage>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = async (e) => {
            try {
              const dataUrl = e.target?.result as string;
              const base64Content = dataUrl.split(',')[1];
              resolve({
                id: `topic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                fileName: file.name,
                base64: base64Content,
                ocrText: '',
                dataUrl,
              });
            } catch (error: unknown) {
              reject(error);
            }
          };
          reader.onerror = () => reject(new Error('Failed to read file'));
          reader.readAsDataURL(file);
        });
      });
      const newImages = await Promise.all(processPromises);
      setTopicImages(prev => [...prev, ...newImages]);
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [convertHeicImages, t, topicImages.length]);

  // 删除题目参考图片
  const handleRemoveTopicImage = useCallback((imageId: string) => {
    setTopicImages(prev => prev.filter(img => img.id !== imageId));
  }, []);

  // 批改完成后的统一收尾：成功反馈、清草稿、刷新轮次、DSTU 回写、脏检查基准更新
  // ★ 抽取为独立回调：首次批改与"重试成功"共用（此前重试成功不会触发任何持久化收尾）
  const finalizeCompletedGrading = useCallback(async (
    sessionId: string,
    roundNumber: number,
    submittedText: string,
    gradedContext: GradingContext,
  ) => {
    const generation = historyGenerationRef.current;
    // complete 在后端写入轮次后发出。刷新列表失败也不能复用已落盘的轮次号。
    completedRoundNumberRef.current = roundNumber;
    patchPersistedBaseline({ inputText: submittedText });
    restoredDraftRef.current = null;
    setAppliedSuggestionKeys(new Set());
    showGlobalNotification('success', t('essay_grading:toast.grading_success'));
    // ★ 题目与图片随会话持久化（settings KV），重开会话可恢复；
    // 轮次表只落正文与批改结果，题目/原图属于会话级上下文
    let contextPersisted = false;
    try {
      await TauriAPI.saveSetting(
        essaySessionContextKey(sessionId),
        serializeSessionContext({
          topicText: gradedContext.topicText,
          uploadedImages: gradedContext.uploadedImages,
          topicImages: gradedContext.topicImages,
        })
      );
      contextPersisted = true;
    } catch (error: unknown) {
      console.warn('[EssayGrading] Failed to persist session topic/images context');
      showGlobalNotification(
        'error',
        t('essay_grading:toast.save_failed', { error: getErrorMessage(error) })
      );
    }
    // ★ S-012: 仅在会话上下文也落盘后清除草稿。保存失败时保留正文/题目草稿，
    // 与 dirty 基准一起防止“批改轮次成功、上下文失败”后静默丢题目。
    if (generation !== historyGenerationRef.current) return;
    if (contextPersisted) {
      patchPersistedBaseline({
        topicText: gradedContext.topicText,
        uploadedImages: gradedContext.uploadedImages,
        topicImages: gradedContext.topicImages,
      });
      if (currentDirtySnapshotRef.current === persistedDirtySnapshotRef.current) {
        lastSharedDraftRef.current = null;
        setAlternateDraft(null);
        bodyEditedRef.current = false;
        topicEditedRef.current = false;
        pendingDraftRef.current = null;
        void clearEssayDraft(`essay_draft_${sessionId}`, essayDraftSettingKey(sessionId));
      }
    }

    // 只更新轮次列表，不重放挂载时的正文恢复逻辑。流结束后编辑区已解锁，
    // 用户可能已经继续改稿、应用新建议或切换到另一轮。
    const latestRounds = await EssayGradingAPI.getRounds(sessionId);
    if (generation !== historyGenerationRef.current) return;
    const index = latestRounds.findIndex(round => round.round_number === roundNumber);
    const latestRound = latestRounds[index];
    if (latestRound) {
      setRounds(latestRounds);
      setCurrentRoundIndex(index);
    }

    // DSTU 模式：通知 Learning Hub 新轮次已添加
    if (dstuMode.onRoundAdd && latestRound) {
      await dstuMode.onRoundAdd({
        id: latestRound.id,
        round_number: latestRound.round_number,
        input_text: latestRound.input_text,
        grading_result: latestRound.grading_result,
        overall_score: latestRound.overall_score,
        dimension_scores_json: latestRound.dimension_scores_json,
        created_at: new Date(latestRound.created_at).getTime(),
      });
    }

    // DSTU 模式：保存会话状态
    if (dstuMode.onSessionSave) {
      const fullSessionResult = await essayDstuAdapter.getFullSession(sessionId);
      if (fullSessionResult.ok && fullSessionResult.value) {
        // 名字还是「新作文」时按题目 / 正文首句自动起名，左栏一眼能认出是哪篇
        let title = fullSessionResult.value.title;
        if (isDefaultResourceName(title, 'essay', t('learningHub:exam.untitledEssay'))) {
          const autoTitle = buildEssayAutoTitle({
            topicText: gradedContext.topicText,
            inputText: submittedText,
            // 预置模式用当前界面语言名称（后端返回中文原名），自定义 / 改名模式保持原名
            modeName: (() => {
              const gradedMode = modesRef.current.find((mode) => mode.id === gradedContext.modeId);
              return gradedMode ? getModeDisplayName(gradedMode, t) || undefined : undefined;
            })(),
            join: (mode, subject) => t('essay_grading:session.auto_title', { mode, subject }),
          });
          if (autoTitle) {
            const renamed = await dstu.rename(`/${sessionId}`, autoTitle);
            if (renamed.ok) title = autoTitle;
          }
        }
        // ★ M-047 修复：使用当前本地 modeId，而非依赖 getFullSession 可能过期的值
        await dstuMode.onSessionSave({
          ...fullSessionResult.value,
          title,
          modeId: gradingContextRef.current.modeId,
        });
      }
    }
  }, [t, dstuMode, patchPersistedBaseline]);

  // 开始批改（bypassUnchangedCheck 允许评分缺失时直接重批）
  const executeGrading = useCallback(async (options?: { bypassUnchangedCheck?: boolean }) => {
    // 轮次切换尚未确认，快捷键和命令面板都不能在对话框后提交。
    if (pendingRoundIndex !== null) return;
    // ★ M-052: 离线时阻止批改并提示用户
    if (!navigator.onLine) {
      showGlobalNotification('warning', t('essay_grading:errors.offline'));
      return;
    }

    if (isGrading || gradingInFlightRef.current) {
      console.warn('[EssayGrading] Grading in progress');
      return;
    }

    const safeInputText = inputText ?? '';
    // A6-13: 纯图批改 —— 有正文文字或有作文原图（多模态读图）任一即可放行
    const hasText = safeInputText.trim().length > 0;
    const hasEssayImages = uploadedImages.length > 0;
    if (!hasText && !hasEssayImages) {
      showGlobalNotification('warning', t('essay_grading:errors.empty_text'));
      return;
    }

    // 内容或批改配置未修改时阻止重复提交
    // （正文 / 题目 / 作文图 / 题目图 / 模式 / 模型 / 文体 / 学段 / Prompt 任一变化即放行）
    const submittedContext: GradingContext = {
      topicText,
      uploadedImages,
      topicImages,
      modeId,
      modelId,
      essayType,
      gradeLevel,
      customPrompt,
    };
    const submitSnapshot = gradedSnapshotOf(safeInputText, submittedContext);
    // ★ 若当前已有报错或最新/当前轮次批改结果为空，则始终允许原地重批，不被「内容未修改」卡死重试路径
    const hasFailedOrEmptyRound =
      Boolean(gradingStream.error) ||
      (rounds.length > 0 && !gradingResult.trim());
    if (
      !options?.bypassUnchangedCheck &&
      !hasFailedOrEmptyRound &&
      rounds.length > 0 &&
      submitSnapshot === lastGradedSnapshotRef.current
    ) {
      showGlobalNotification('warning', t('essay_grading:errors.unchanged_text'));
      return;
    }

    const activeMode = modesRef.current.find((m) => m.id === modeId);
    const defaultPromptText = t('essay_grading:prompt_editor.default_prompt');
    const resolvedPayload = resolveBackendGradingPayload({
      modeId,
      activeMode,
      customPrompt,
      defaultPromptText,
    });
    const trimmedCustomPrompt = customPrompt.trim();
    const hasExplicitCustomPrompt =
      resolvedPayload.isLocalCustom ||
      (trimmedCustomPrompt.length > 0 && trimmedCustomPrompt !== defaultPromptText.trim());
    const suppressHighSchool = shouldSuppressHighSchoolPollution({
      modeId,
      isBuiltin: activeMode ? activeMode.is_builtin : true,
      gradeLevel,
      hasCustomPrompt: hasExplicitCustomPrompt,
    });
    const effectiveGradeLevel = suppressHighSchool ? '' : gradeLevel;

    gradingInFlightRef.current = true;
    historyGenerationRef.current++;
    try {
      // 如果没有会话 ID，先创建（仅用于非 DSTU 场景）
      let session = currentSession;
      let sessionId = session?.id ?? initialSession?.id;
      if (!sessionId) {
        // 智能生成标题：从作文内容提取前缀 + 日期时间
        const now = new Date();
        const dateStr = now.toLocaleDateString();
        const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

        // 从作文内容提取前 20 个字符作为标题前缀（去除换行和多余空格）
        const contentPreview = safeInputText
          .replace(/[\r\n]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 20);
        
        const title = contentPreview
          ? `${contentPreview}${contentPreview.length >= 20 ? '...' : ''} (${dateStr} ${timeStr})`
          : t('essay_grading:session.default_title', { date: `${dateStr} ${timeStr}` });
        
        session = await EssayGradingAPI.createSession({
          title,
          essay_type: essayType,
          grade_level: effectiveGradeLevel,
          custom_prompt: customPrompt || undefined,
        });
        setCurrentSession(session);
        sessionId = session.id;
        showGlobalNotification('success', t('essay_grading:toast.session_created'));

        // ★ M-047 修复：新建 session 后将当前 modeId 持久化到 DSTU metadata
        essayDstuAdapter.updateSessionMeta(sessionId, { modeId }).catch(() => {
          console.warn('[EssayGrading] M-047: Failed to persist modeId after session creation');
        });
      }
      if (!sessionId) {
        throw new Error(t('essay_grading:errors.missing_session_id'));
      }

      // 获取上一轮的批改结果（如果有）
      const previousResult = currentRound?.grading_result;
      const previousInput = currentRound?.input_text;

      // 生成流式会话 ID
      const streamSessionId = `grading_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nextRoundNumber = Math.max(
        completedRoundNumberRef.current,
        rounds.reduce((max, r) => Math.max(max, r.round_number), 0),
        initialSession?.rounds.reduce((max, r) => Math.max(max, r.round_number), 0) ?? 0,
      ) + 1;

      setSubmission({ text: safeInputText, number: nextRoundNumber, baseRoundId: currentRound?.id });
      setCurrentRoundIndex(rounds.length);

      // ★ 收集图片 base64 列表
      const imageBase64List = uploadedImages.length > 0
        ? uploadedImages.map(img => img.base64)
        : undefined;
      const topicImageBase64List = topicImages.length > 0
        ? topicImages.map(img => img.base64)
        : undefined;

      const outcome = await startGrading({
        session_id: sessionId,
        stream_session_id: streamSessionId,
        round_number: nextRoundNumber,
        input_text: safeInputText,
        topic: topicText.trim() || undefined,
        mode_id: resolvedPayload.modeIdForBackend,
        model_config_id: modelId || undefined, // 空字符串会使用默认模型
        essay_type: essayType,
        grade_level: effectiveGradeLevel,
        custom_prompt: resolvedPayload.customPromptForBackend,
        previous_result: previousResult,
        previous_input: previousInput,
        image_base64_list: imageBase64List,
        topic_image_base64_list: topicImageBase64List,
        // 评语语言跟随界面语言（中文界面批英文作文仍用中文讲解）
        response_language: toGradingResponseLanguage(i18n?.resolvedLanguage || i18n?.language),
      });

      if (outcome === 'completed') {
        lastGradedInputRef.current = safeInputText;
        lastGradedSnapshotRef.current = submitSnapshot;
        try {
          await finalizeCompletedGrading(sessionId, nextRoundNumber, safeInputText, submittedContext);
        } catch (error: unknown) {
          // 刷新列表或同步元数据失败不能回滚已完成的批改。
          showGlobalNotification('error', t('essay_grading:toast.save_failed', { error: getErrorMessage(error) }));
        }
      } else if (outcome === 'cancelled') {
        // ★ 取消后回退轮次索引：批改开始时已乐观指向"新轮次"，但该轮次并未产生
        setCurrentRoundIndex(currentRoundIndex);
        showGlobalNotification('info', t('essay_grading:toast.grading_cancelled'));
      }
    } catch (error: unknown) {
      // ★ 失败后同样回退轮次索引，避免指向不存在的轮次
      setCurrentRoundIndex(currentRoundIndex);
      const errorMsg = getErrorMessage(error);
      if (!errorMsg.includes(t('essay_grading:toast.grading_already'))) {
        const classified = classifyGradingError(error);
        const needsModelSettings =
          classified.kind === 'api_key_missing' ||
          classified.kind === 'model_not_found' ||
          classified.kind === 'auth' ||
          models.length === 0;
        showGlobalNotification(
          'error',
          t('essay_grading:toast.grading_failed', { error: errorMsg }),
          undefined,
          needsModelSettings
            ? {
                action: {
                  label: t('essay_grading:actions.open_model_settings'),
                  onClick: () => {
                    setPendingSettingsRoute({ tab: 'models' });
                    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
                    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'models' });
                    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
                  },
                },
              }
            : undefined,
        );
      }
    } finally {
      gradingInFlightRef.current = false;
    }
  }, [pendingRoundIndex, inputText, modeId, modelId, models.length, essayType, gradeLevel, customPrompt, currentSession, initialSession?.id, initialSession?.rounds, rounds, currentRound, currentRoundIndex, gradingResult, gradingStream.error, isGrading, t, i18n, startGrading, finalizeCompletedGrading, uploadedImages, topicImages, topicText]);

  const handleOpenModelSettings = useCallback(() => {
    setPendingSettingsRoute({ tab: 'models' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'models' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
  }, []);

  const handleGrade = useCallback(() => {
    void executeGrading();
  }, [executeGrading]);

  // 错误后允许继续改稿、换模型。重试和重批都从当前编辑区重新构建请求，
  // 共享校验、轮次编号与落盘流程，避免旧请求成功后清掉用户的新草稿。
  const handleForceRegrade = useCallback(() => {
    void executeGrading({ bypassUnchangedCheck: true });
  }, [executeGrading]);

  // ★ handleGrade 的同步镜像：全局事件监听器经由 ref 调用最新实现，
  // 监听器自身保持稳定引用，不随 inputText 等依赖每次击键重挂
  const handleGradeRef = useRef(handleGrade);
  handleGradeRef.current = handleGrade;

  // A6-29: Ctrl/Cmd+Enter 提交批改快捷键（对齐翻译工作台）
  // ★ 标签页保活：非活跃实例不注册，避免多个作文标签页同时响应同一按键
  const handleGradeShortcut = useCallback((e: Event) => {
    const ke = e as KeyboardEvent;
    if (ke.defaultPrevented || ke.repeat || isComposingKeyEvent(ke) || showPromptEditor) return;
    if ((ke.ctrlKey || ke.metaKey) && ke.key === 'Enter') {
      ke.preventDefault();
      ke.stopPropagation();
      if (!isGradingRef.current) {
        handleGradeRef.current();
      }
    }
  }, [showPromptEditor]);

  useEventRegistry(
    isActive === false
      ? []
      : [{ target: 'document', type: 'keydown', listener: handleGradeShortcut }],
    [isActive, handleGradeShortcut],
  );

  // P1-19: 监听命令面板 LEARNING_GRADE_ESSAY 事件
  // ★ isActive 过滤：显式指定 targetResourceId 时按资源匹配；广播（无 target）时仅活跃标签页响应
  const handleGradeEvent = useCallback((evt: Event) => {
    const detail = (evt as CustomEvent<{ targetResourceId?: string }>).detail;
    if (detail?.targetResourceId && dstuMode.resourceId) {
      if (detail.targetResourceId !== dstuMode.resourceId) return;
    } else if (isActive === false) {
      return;
    }
    handleGradeRef.current();
  }, [dstuMode.resourceId, isActive]);

  useEventRegistry(
    [{ target: 'window', type: 'LEARNING_GRADE_ESSAY', listener: handleGradeEvent }],
    [handleGradeEvent],
  );

  // P1-19: 监听命令面板 LEARNING_ESSAY_SUGGESTIONS 事件
  // 当用户请求改进建议时，如果已有批改结果则显示提示，否则触发批改
  // 'LEARNING_ESSAY_SUGGESTIONS' — dispatched by CommandPalette to request improvement suggestions.
  // TODO: Migrate to a centralised event hook/registry (e.g. useAppEvent or EventBus).
  // ★ 修复：改经 ref 读取最新正文/结果，监听器不再依赖 inputText/gradingResult，
  // 避免每次击键都卸载并重挂全局监听
  useEffect(() => {
    const handleSuggestionsEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<{ targetResourceId?: string }>).detail;
      if (detail?.targetResourceId && dstuMode.resourceId) {
        if (detail.targetResourceId !== dstuMode.resourceId) return;
      } else if (isActive === false) {
        // ★ 广播事件仅活跃标签页响应，避免非活跃实例触发批改
        return;
      }
      const currentText = inputTextRef.current ?? '';
      const hasResultForInput = Boolean(gradingResultRef.current) && lastGradedInputRef.current === currentText;
      if (hasResultForInput) {
        showGlobalNotification('info', t('essay_grading:toast.suggestions_in_result'));
      } else {
        handleGradeRef.current();
      }
    };
    window.addEventListener('LEARNING_ESSAY_SUGGESTIONS', handleSuggestionsEvent);
    return () => {
      window.removeEventListener('LEARNING_ESSAY_SUGGESTIONS', handleSuggestionsEvent);
    };
  }, [t, dstuMode.resourceId, isActive]);


  // 保存 Prompt
  const handleSavePrompt = useCallback(async (): Promise<boolean> => {
    try {
      await TauriAPI.saveSetting('essay_grading.prompt', customPrompt);
      const targetSessionId = currentSession?.id ?? initialSession?.id;
      if (targetSessionId) {
        const updateResult = await essayDstuAdapter.updateSessionMeta(targetSessionId, {
          customPrompt,
        });
        if (!updateResult.ok) {
          showGlobalNotification('error', updateResult.error.toUserMessage());
          return false;
        }
      }
      showGlobalNotification('success', t('essay_grading:prompt_editor.saved'));
      return true;
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error));
      return false;
    }
  }, [customPrompt, currentSession?.id, initialSession?.id, t]);

  // 恢复默认 Prompt
  const handleRestoreDefaultPrompt = useCallback(() => {
    setCustomPrompt(t('essay_grading:prompt_editor.default_prompt'));
  }, [t]);

  // 历史管理函数已移除 - 由 Learning Hub 管理

  // 复制结果
  const handleCopyResult = useCallback(async (): Promise<boolean> => {
    try {
      const { formatGradingResultAsPlainText } = await import('../essay-grading/exportFormatter');
      const feedback = formatGradingResultAsPlainText(gradingResult, originalText);
      const prefix = partialResult ? t('essay_grading:partial_result.hint') + '\n\n' : '';
      await copyTextToClipboard(prefix + feedback);
      showGlobalNotification('success', t('essay_grading:result_section.copied'));
      return true;
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error));
      return false;
    }
  }, [gradingResult, originalText, partialResult, t]);

  // 批注和分数仅针对提交时的正文。采纳建议或继续编辑后，另列修订稿，避免把它当成评分依据。
  const buildReport = useCallback(async () => {
    const { formatGradingResultForExport } = await import('../essay-grading/exportFormatter');
    const sections = [
      `## ${t('essay_grading:input_section.title')}\n\n${originalText}`,
    ];
    if (inputText.trim() && inputText !== originalText) {
      sections.push(`## ${t('essay_grading:input_section.revised')}\n\n${inputText}`);
    }
    const warning = partialResult ? `> ${t('essay_grading:partial_result.hint')}\n\n` : '';
    sections.push(`## ${t('essay_grading:result_section.title')}\n\n${warning}${formatGradingResultForExport(gradingResult, originalText)}`);
    return sections.join('\n\n');
  }, [gradingResult, originalText, inputText, partialResult, t]);

  // 导出结果
  const handleExportResult = useCallback(async () => {
    const now = new Date();
    const dateStr = now.toLocaleString();
    const pad = (n: number) => String(n).padStart(2, '0');

    let content = `# ${t('essay_grading:page_title')}\n\n`;
    content += `> ${t('essay_grading:round.label', { number: currentRoundNumber })} | ${dateStr}\n\n`;
    
    try {
      content += await buildReport();

      const defaultName = `essay_grading_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.md`;
      
      const result = await fileManager.saveTextFile({
        title: defaultName,
        defaultFileName: defaultName,
        content,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (!result.canceled) {
        showGlobalNotification('success', t('essay_grading:result_section.exported'));
      }
    } catch (e) {
      console.error('[EssayGradingWorkbench] Export failed:', e);
      showGlobalNotification('error', t('essay_grading:errors.export_failed'));
    }
  }, [buildReport, currentRoundNumber, t]);

  // 清空输入与结果
  // ★ 语义为"直接执行清空"：两步确认（点击后变红色"确认清空？"态、3 秒自动还原）由 InputPanel 内联实现
  const handleClear = useCallback(async () => {
    if (isGrading) {
      // 批改中清空会中断流式监听且状态不一致，直接阻止
      showGlobalNotification('warning', t('essay_grading:toast.clear_blocked_grading'));
      return;
    }
    const hasContent =
      (inputText ?? '').trim().length > 0 ||
      (gradingResult ?? '').length > 0 ||
      topicText.trim().length > 0 ||
      uploadedImages.length > 0 ||
      topicImages.length > 0;
    if (!hasContent) return; // 没有内容，无需清空

    const generation = ++historyGenerationRef.current;
    const beforeClear = currentDirtySnapshotRef.current;
    pendingDraftRef.current = null;
    const cleared = await persistDraft({
      draftKey, settingKey: draftSettingKey, payload: { inputText: '', topicText: '' },
      contextKey: effectiveSessionId ? essaySessionContextKey(effectiveSessionId) : undefined,
    }, true);
    if (!cleared) return;
    if (generation !== historyGenerationRef.current || beforeClear !== currentDirtySnapshotRef.current) return;
    // 删除确认后才清空编辑区，等待期间的新输入仍归用户所有。
    activeImageIdsRef.current.clear();
    imageBatchGenerationRef.current++;
    ocrPlaceholdersRef.current.clear();
    setAppliedSuggestionKeys(new Set());
    bodyEditedRef.current = false;
    topicEditedRef.current = false;
    restoreInputText('');
    setUploadedImages([]);
    setTopicText('');
    setTopicImages([]);
    setSubmission(null);
    resetGradingState();
    // 清空后草稿一并移除，避免下次进入被"恢复"回来
    lastSharedDraftRef.current = null;
    setAlternateDraft(null);
    restoredDraftRef.current = null;
    patchPersistedBaseline({ topicText: '', uploadedImages: [], topicImages: [] });
    showGlobalNotification('success', t('essay_grading:toast.cleared'));
  }, [isGrading, inputText, gradingResult, topicText, uploadedImages.length, topicImages.length, resetGradingState, draftKey, draftSettingKey, effectiveSessionId, patchPersistedBaseline, persistDraft, t]);

  // 按提交快照和已采纳集合定位原句，拒绝有歧义的写回。
  const handleApplySuggestion = useCallback((change: SuggestionChange) => {
    if (isGrading) {
      showGlobalNotification('warning', t('essay_grading:toast.suggestion_blocked_grading'));
      return;
    }
    const applied = applySuggestionToDraft(
      inputText ?? '', originalText ?? '', change, appliedSuggestionKeys,
    );
    if (!applied) {
      showGlobalNotification('warning', t('essay_grading:toast.suggestion_not_found'));
      return;
    }
    setInputText(applied.text);
    if (change.key) {
      setAppliedSuggestionKeys(prev => new Set(prev).add(change.key!));
    }
    showGlobalNotification('success', t('essay_grading:toast.suggestion_applied'));
  }, [isGrading, inputText, originalText, appliedSuggestionKeys, t, setInputText]);

  // ★ 撤销已采纳的建议：反向锚定替换（replacement → original）；
  // del 类建议撤销时 replacement 为空，按前后文接缝重插被删除的原文
  const handleUndoSuggestion = useCallback((change: SuggestionChange) => {
    if (isGrading) {
      showGlobalNotification('warning', t('essay_grading:toast.suggestion_blocked_grading'));
      return;
    }
    const undone = applySuggestionToDraft(
      inputText ?? '', originalText ?? '', change, appliedSuggestionKeys, true,
    );
    if (!undone) {
      showGlobalNotification('warning', t('essay_grading:toast.suggestion_undo_failed'));
      return;
    }
    setInputText(undone.text);
    if (change.key) {
      setAppliedSuggestionKeys(prev => {
        const next = new Set(prev);
        next.delete(change.key!);
        return next;
      });
    }
    showGlobalNotification('success', t('essay_grading:toast.suggestion_undone'));
  }, [isGrading, inputText, originalText, appliedSuggestionKeys, t, setInputText]);

  // ★ 批改结果「存为笔记」：整理题目/正文/批改结果为 Markdown，改走共享
  // saveTextAsNote 流程（先选目录，成功 toast 带「打开笔记」动作），与聊天消息 /
  // PDF 划词的落点行为一致，不再 createNote 直落资源库根目录
  const saveAsNoteFlow = useSaveAsNoteFlow({ openSource: 'essay-grading' });
  const startSaveAsNote = saveAsNoteFlow.start;
  // 资源库可在工作台保持挂载时重命名；挂载时加载的 currentSession 标题可能已过期。
  const displayTitle = sessionTitle || initialSession?.title || currentSession?.title;
  const handleSaveAsNote = useCallback(async () => {
    const safeResult = gradingResult ?? '';
    if (!safeResult) return;
    try {
      const baseTitle =
        displayTitle?.trim() ||
        originalText.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 20) ||
        t('essay_grading:page_title');
      const title = t('essay_grading:notes.note_title', {
        title: baseTitle,
        round: currentRoundNumber,
      });
      let content = '';
      if (topicText.trim()) {
        content += `## ${t('essay_grading:topic.toggle_label')}\n\n${topicText.trim()}\n\n`;
      }
      content += await buildReport();
      // 打开目录选择器；确认后由共享流程写入并弹出结果 toast
      startSaveAsNote({ content, title });
    } catch (error: unknown) {
      console.error('[EssayGrading] Save as note failed:', error);
      showGlobalNotification('error', t('essay_grading:errors.save_note_failed'));
    }
  }, [gradingResult, originalText, buildReport, topicText, displayTitle, currentRoundNumber, startSaveAsNote, t]);

  // ★ 生成卡片：把「原文 + 批改结果」交给既有制卡链路（CardForge 批次任务）
  const [isGeneratingCards, setIsGeneratingCards] = useState(false);
  const handleGenerateCards = useCallback(async () => {
    if (isGrading || !gradingResult || isGeneratingCards) return;
    setIsGeneratingCards(true);
    try {
      const { generateCardsFromText } = await import('@/features/anki/generateCardsFromText');
      const sections = [
        `## ${t('essay_grading:input_section.title')}\n${originalText}`.trim(),
        `## ${t('essay_grading:result_section.title')}\n${gradingResult}`.trim(),
      ];
      await generateCardsFromText({
        content: sections.join('\n\n'),
        deckName: t('essay_grading:make_cards.deck_name'),
        requirements: t('essay_grading:make_cards.requirements'),
        messages: {
          tooShort: t('essay_grading:make_cards.too_short'),
          started: t('essay_grading:make_cards.started'),
          failed: t('essay_grading:make_cards.failed'),
          openTaskDashboard: t('essay_grading:make_cards.open_task_dashboard'),
        },
      });
    } finally {
      setIsGeneratingCards(false);
    }
  }, [isGrading, gradingResult, isGeneratingCards, originalText, t]);

  // ★ 错误点入错题本：改写 / 错误标记 → 「作文错题」题目集（可练习、进复习、计入掌握度）
  const [isSavingMistakes, setIsSavingMistakes] = useState(false);
  const [mistakesFeedback, setMistakesFeedback] = useState<{
    tone: 'success' | 'info';
    message: string;
    onOpen?: () => void;
  } | null>(null);
  const savingMistakesRef = useRef(false);
  useEffect(() => {
    setMistakesFeedback(null);
  }, [gradingResult]);
  const handleSaveMistakes = useCallback(async (options?: { includeSuggestions?: boolean }) => {
    if (isGrading || !gradingResult || isSavingMistakes || savingMistakesRef.current) return;
    savingMistakesRef.current = true;
    setIsSavingMistakes(true);
    try {
      const { saveEssayMistakesWithDetails } = await import('../essay-grading/essayMistakes');
      const { count, examId, examName, savedTitles } = await saveEssayMistakesWithDetails(
        gradingResult,
        {
          includeSuggestions: options?.includeSuggestions ?? false,
          originalText,
        },
      );
      if (!examId) {
        const msg = t('essay_grading:mistakes.none_available', {
          defaultValue: '暂无可入库错误点',
        });
        setMistakesFeedback({ tone: 'info', message: msg });
        return;
      }
      const onOpen = () => {
        window.dispatchEvent(new CustomEvent('navigateToExamSheet', { detail: { sessionId: examId } }));
      };
      if (count === 0) {
        setMistakesFeedback({ tone: 'info', message: t('essay_grading:mistakes.already_saved'), onOpen });
        return;
      }
      const previewTitles =
        savedTitles.slice(0, 3).join('、') +
        (savedTitles.length > 3 ? ` 等 ${savedTitles.length} 项` : '');
      const msg = savedTitles.length > 0
        ? t('essay_grading:mistakes.saved_with_details', {
            count,
            examName,
            titles: previewTitles,
          })
        : t('essay_grading:mistakes.saved', { count });
      setMistakesFeedback({ tone: 'success', message: msg, onOpen });
    } catch (error: unknown) {
      console.error('[EssayGrading] Save mistakes failed:', error);
      showGlobalNotification('error', t('essay_grading:mistakes.failed'));
    } finally {
      savingMistakesRef.current = false;
      setIsSavingMistakes(false);
    }
  }, [isGrading, gradingResult, isSavingMistakes, t, originalText]);

  // 字符统计（统一使用 Unicode 字符口径，避免 UTF-16 length 偏差）
  // ★ 性能：统计基于 deferred 值计算——超长文本快速键入时统计滞后渲染，不阻塞输入本身
  const deferredInputText = useDeferredValue(inputText);
  const inputTextStats = useMemo(() => calculateEssayTextStats(deferredInputText ?? ''), [deferredInputText]);
  const inputCharCount = inputTextStats.totalChars;
  const resultCharCount = Array.from(gradingResult ?? '').length;

  return (
    <div className="w-full h-full flex-1 min-h-0 bg-[hsl(var(--background))] flex flex-col overflow-hidden">
      <MacTopSafeDragZone className="essay-grading-top-safe-drag-zone" />

      {alternateDraft && (
        <details className="shrink-0 max-h-[35%] overflow-auto border-b bg-muted/40 px-4 py-2 text-sm">
          <summary className="cursor-pointer">
            {t(lastSharedDraftRef.current ? 'essay_grading:draft.compare_local' : 'essay_grading:draft.local_only')}
          </summary>
          <p className="my-2 text-muted-foreground">{t('essay_grading:draft.copy_hint')}</p>
          <textarea
            readOnly
            className="w-full rounded border bg-background p-2"
            aria-label={t('essay_grading:draft.local_copy')}
            rows={5}
            value={[alternateDraft.topicText, alternateDraft.inputText].filter(Boolean).join('\n\n')}
          />
        </details>
      )}

      {/* Main Content - 始终显示批改界面 */}
      {!draftHydrationDone && <div role="status" className="px-4 py-2 text-sm">{t('common:loading')}</div>}
      <div
        className="flex-1 min-h-0 flex flex-col relative overflow-hidden"
        {...(!draftHydrationDone ? { inert: '', 'aria-busy': true } : {})}
      >
        <GradingMain
          inputText={inputText}
          setInputText={setInputText}
          modeId={modeId}
          setModeId={setModeId}
          modes={modes}
          modelId={modelId}
          setModelId={setModelId}
          models={models}
          essayType={essayType}
          setEssayType={setEssayType}
          gradeLevel={gradeLevel}
          setGradeLevel={setGradeLevel}
          isGrading={isGrading}
          onFilesDropped={handleFilesDropped}
          ocrMaxFiles={OCR_MAX_FILES}
          customPrompt={customPrompt}
          setCustomPrompt={setCustomPrompt}
          showPromptEditor={showPromptEditor}
          setShowPromptEditor={setShowPromptEditor}
          onSavePrompt={handleSavePrompt}
          onRestoreDefaultPrompt={handleRestoreDefaultPrompt}
          onClear={handleClear}
          onGrade={handleGrade}
          onCancelGrading={() => { void cancelGrading(); }}
          inputCharCount={inputCharCount}
          inputTextStats={inputTextStats}
          gradingResult={gradingResult}
          resultCharCount={resultCharCount}
          onCopyResult={handleCopyResult}
          onExportResult={handleExportResult}
          error={gradingStream.error}
          errorKind={gradingStream.errorKind}
          onOpenModelSettings={handleOpenModelSettings}
          canRetry={gradingStream.canRetry}
          onRetry={handleForceRegrade}
          onRegrade={handleForceRegrade}
          originalText={originalText}
          isPartialResult={isPartialResult}
          currentRound={currentRoundNumber}
          hasGradedRound={Boolean(currentRound)}
          uploadedImages={uploadedImages}
          onRemoveImage={handleRemoveImage}
          onRetryImageOcr={handleRetryImageOcr}
          topicText={topicText}
          setTopicText={editTopicText}
          topicImages={topicImages}
          onTopicFilesDropped={handleTopicFilesDropped}
          onRemoveTopicImage={handleRemoveTopicImage}
          onModesChange={loadModes}
          onApplySuggestion={handleApplySuggestion}
          onUndoSuggestion={handleUndoSuggestion}
          appliedSuggestionKeys={appliedSuggestionKeys}
          onSaveAsNote={handleSaveAsNote}
          onGenerateCards={() => { void handleGenerateCards(); }}
          isGeneratingCards={isGeneratingCards}
          onSaveMistakes={(options) => { void handleSaveMistakes(options); }}
          isSavingMistakes={isSavingMistakes}
          mistakesFeedback={mistakesFeedback}
          onDismissMistakesFeedback={() => setMistakesFeedback(null)}
          settingsAsPage={externalSettingsNavigation}
          isActive={isActive}
          sessionTitle={displayTitle}
          onInjectToChat={onInjectToChat}
          isInjectingToChat={isInjectingToChat}
          roundNavigation={totalRounds > 0 ? {
            currentIndex: currentRoundIndex,
            total: totalRounds,
            onPrev: handlePrevRound,
            onNext: handleNextRound,
            onSelect: handleSelectRound,
          } : undefined}
        />
      </div>

      {/* 切换轮次前的未保存修改确认（脏正文会被目标轮次正文覆盖） */}
      <DsAlertDialog
        open={pendingRoundIndex !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRoundIndex(null);
        }}
        title={t('essay_grading:round.switch_confirm_title')}
        description={t('essay_grading:round.switch_unsaved_confirm')}
        onConfirm={() => {
          if (pendingRoundIndex === null) return;
          const index = pendingRoundIndex;
          setPendingRoundIndex(null);
          applyRoundSelection(index);
        }}
      />

      {/* 「存为笔记」目录选择器（窄屏走全屏子屏，见 useSaveAsNoteFlow） */}
      <SaveAsNoteFolderPicker {...saveAsNoteFlow.pickerProps} />
    </div>
  );
};

export default EssayGradingWorkbench;
