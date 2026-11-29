/**
 * Chat V2 - 题目分析模式类型与轻量状态辅助函数
 */

import i18n from 'i18next';
import { modeRegistry } from '../registry';
import type { ChatStore } from '../core/types';

export const ANALYSIS_MODE = 'analysis';

/**
 * OCR 状态
 */
export type OcrStatus = 'idle' | 'pending' | 'running' | 'success' | 'error';

/**
 * OCR 识别结果元数据
 */
export interface OcrMeta {
  /** 识别出的题目文本 */
  question: string;
  /** 识别出的答案/解析 */
  answer?: string;
  /** 向后兼容：科目（历史数据与测试用例可选字段） */
  subject?: string;
  /** 题目类型 */
  questionType?: string;
  /** 原始 OCR 文本 */
  rawText: string;
  /** 识别出的标签 */
  tags?: string[];
}

/**
 * 分析模式状态（存储在 store.modeState）
 */
export interface AnalysisModeState {
  /** OCR 状态 */
  ocrStatus: OcrStatus;
  /** OCR 进度 0-100 */
  ocrProgress: number;
  /** OCR 结果 */
  ocrMeta: OcrMeta | null;
  /** OCR 错误信息 */
  ocrError: string | null;
  /** 原始图片（base64 或 URL） */
  images: string[];
  /** 是否已自动发送首条消息 */
  autoMessageSent: boolean;
  /** 学习笔记内容（持久化） */
  note?: string | null;
  /** 笔记保存错误 */
  noteError?: string | null;
}

/**
 * 分析模式初始化配置
 */
export interface AnalysisInitConfig {
  /** 图片列表（base64 或文件路径） */
  images: string[];
}

/**
 * 创建初始分析模式状态
 */
export function createInitialAnalysisModeState(
  images: string[],
  existingNote?: string | null,
): AnalysisModeState {
  return {
    ocrStatus: 'idle',
    ocrProgress: 0,
    ocrMeta: null,
    ocrError: null,
    images,
    autoMessageSent: false,
    note: existingNote ?? null,
    noteError: null,
  };
}

/**
 * 检查 analysis 模式是否允许发送消息
 */
export function canSendInAnalysisMode(store: ChatStore): boolean {
  if (store.mode !== ANALYSIS_MODE) {
    return true;
  }
  const modeState = store.modeState as unknown as AnalysisModeState | null;
  if (!modeState) {
    return true;
  }
  if (modeState.ocrStatus === 'pending' || modeState.ocrStatus === 'running') {
    return false;
  }
  return true;
}

/**
 * 获取 analysis 模式的 OCR 状态
 */
export function getAnalysisOcrStatus(store: ChatStore): OcrStatus | null {
  if (store.mode !== ANALYSIS_MODE) {
    return null;
  }
  const modeState = store.modeState as unknown as AnalysisModeState | null;
  return modeState?.ocrStatus || null;
}

/**
 * 手动触发 OCR 重试
 */
export async function retryOcr(
  store: ChatStore,
  images?: string[],
): Promise<void> {
  if (store.mode !== ANALYSIS_MODE) {
    throw new Error(i18n.t('chatV2:mode.analysis.retryOnlyInAnalysis'));
  }
  const modeState = store.modeState as unknown as AnalysisModeState | null;
  if (modeState?.ocrStatus === 'pending' || modeState?.ocrStatus === 'running') {
    return;
  }
  const targetImages = images || modeState?.images || [];
  if (targetImages.length === 0) {
    throw new Error(i18n.t('chatV2:mode.analysis.noImagesToOcr'));
  }
  store.updateModeState({
    ocrStatus: 'pending',
    ocrProgress: 0,
    ocrError: null,
    autoMessageSent: false,
    images: targetImages,
  });
  const modePlugin = modeRegistry.getResolved(ANALYSIS_MODE);
  if (modePlugin?.onInit) {
    await modePlugin.onInit(store);
  }
}
