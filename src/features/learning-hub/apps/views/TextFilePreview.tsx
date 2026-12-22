/**
 * TextFilePreview - 文本类文件的增强预览
 *
 * ★ 2026-06-12（审阅 UI/UX 建议）：替代原先所有文本文件统一 <pre> 的做法。
 * - .md/.markdown → ReactMarkdown 富渲染（GFM 表格/任务列表/删除线），链接经 openUrl 外部打开
 * - .csv/.tsv → 解析为表格展示（带引号转义处理，超长截断）
 * - .json → 单行压缩内容自动格式化
 * - 代码类扩展名 → 不换行 + 横向滚动；其余 → 等宽换行纯文本
 *
 * ★ 2026-07-08：超大文本截断渲染（避免超长字符串拖垮 DOM）、空文件空状态、
 *   React.memo 避免父组件无关重渲染导致的重复解析。
 * ★ 2026-07-08 R2：大文件渐进渲染（首屏先出首块内容，剩余部分在 transition 中补齐）。
 * ★ 2026-07-19（预览器改造）：
 * - 代码文件：Prism 按需高亮（语言组件动态 import，主题基于语义 token 亮暗两套）+
 *   行号列（sticky 左栏，user-select:none，复制不带行号）；>200k 字符自动降级不高亮。
 * - Markdown：对齐聊天渲染（remark-math + KaTeX、代码块 Prism 高亮 + 复制按钮、
 *   表格/引用/链接精修），链接仍走 openUrl 拦截。
 * - CSV/TSV：分隔符自动探测（逗号/分号/制表符按首行频次）、点击表头排序（数字感知，
 *   升/降/还原三态）、「首行为表头」内联开关、行号列、hover 行高亮。
 * - 顶部元信息条（扩展名徽标 + 行数/字数/表格规模 + 复制按钮）、截断提示细化、
 *   空文件/纯空白空态。
 */

import React, { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import katex from 'katex';
// 对齐聊天 MarkdownRenderer：注册 mhchem 扩展，使 \ce{}/\pu{} 化学式可渲染
import 'katex/contrib/mhchem';
import { ArrowCounterClockwise, ArrowsDownUp, CaretDown, CaretUp, Check, Copy, DotsThree, FileText, Globe, NotePencil, Quotes, SelectionPlus, Warning, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuSeparator, AppMenuTrigger } from '@/components/ui/app-menu';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isWorkbenchHostEnabled, launchWorkbenchApp } from '@/shared/workbenchHost';
import {
  PreviewPortal,
  usePreviewShellTrailingHost,
} from '@/components/shared/PreviewToolbarSlotContext';
import { cn } from '@/utils/cn';
import { openUrl } from '@/utils/urlOpener';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ensureKatexStyles } from '@/utils/lazyStyles';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { SaveAsNoteFolderPicker, useSaveAsNoteFlow } from '@/shared/notes/useSaveAsNoteFlow';
import { useSelectionTargetSessionId } from '@/shared/selection/SelectionTargetSessionContext';
import {
  csvColumnName, csvSelection, parseCsvAddress, parseCsvNumber, rememberCsvView,
  restoreCsvView, summarizeCsvSelection, tableReference, type CsvCell, type CsvSort,
} from './TextFilePreviewSelection';
import { isSemanticAnchorUri } from '@/ui-kernel/contracts/interop';
import {
  SourceImageViewer,
  parseSourceImageHref,
} from '../../components/SourceImageViewer';
import {
  AgentCoEditHistoryManager,
  computeLivePreviewSyntaxVisibility,
  type AgentMarkdownEdit,
  type MarkdownSyntaxNode,
} from '../../utils/mdLivePreviewAndAgentCoEdit';

/** CSV 最大渲染行数（超出截断，避免超大文件拖垮 DOM） */
const CSV_MAX_RENDER_ROWS = 1000;

/** 纯文本 / Markdown 最大渲染字符数（超出截断并提示） */
const TEXT_MAX_RENDER_CHARS = 500_000;

/** 语法高亮上限：超过则降级为无高亮纯文本，防止 Prism 阻塞主线程 */
const HIGHLIGHT_MAX_CHARS = 200_000;

/** 渐进渲染：首屏立即渲染的字符数 / CSV 行数，剩余在 transition 中补齐 */
const TEXT_FIRST_CHUNK_CHARS = 64_000;
const CSV_FIRST_CHUNK_ROWS = 100;

/** 代码类扩展名：不自动换行，长行走横向滚动（更接近编辑器行为，便于阅读缩进结构） */
const CODE_LIKE_EXTENSIONS = new Set([
  'json', 'jsonc', 'jsonl', 'xml', 'yaml', 'yml', 'toml', 'ini',
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'css', 'scss', 'less',
  'py', 'rs', 'go', 'java', 'kt', 'kts', 'c', 'h', 'cpp', 'hpp', 'cc', 'cxx', 'hh', 'cs',
  'sql', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'rb', 'php', 'swift', 'lua',
  'vue', 'svelte', 'graphql', 'conf', 'cfg', 'env', 'properties', 'diff', 'patch',
]);

// ============================================================================
// Prism 语法高亮基础设施（语言组件按需动态 import，引法对齐 crepe/plugins）
// ============================================================================

interface PrismInstance {
  languages: Record<string, unknown>;
  highlight: (text: string, grammar: unknown, language: string) => string;
}

/**
 * 扩展名 / fence 语言名 → Prism 语言 id 归一化。
 * 未列出的名字若恰好是 PRISM_LANGUAGE_LOADERS 的 key，也按原名加载。
 */
const PRISM_LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', javascript: 'javascript',
  ts: 'typescript', typescript: 'typescript',
  jsx: 'jsx', tsx: 'tsx',
  json: 'json', jsonc: 'json', jsonl: 'json', json5: 'json',
  css: 'css', scss: 'scss', sass: 'scss', less: 'less',
  py: 'python', python: 'python',
  rs: 'rust', rust: 'rust',
  go: 'go', golang: 'go',
  java: 'java',
  kt: 'kotlin', kts: 'kotlin', kotlin: 'kotlin',
  c: 'c', h: 'c',
  cpp: 'cpp', hpp: 'cpp', cc: 'cpp', hh: 'cpp', cxx: 'cpp', 'c++': 'cpp',
  cs: 'csharp', csharp: 'csharp', dotnet: 'csharp',
  sql: 'sql',
  sh: 'bash', bash: 'bash', zsh: 'bash', shell: 'bash', 'shell-session': 'bash',
  ps1: 'powershell', powershell: 'powershell',
  bat: 'batch', cmd: 'batch', batch: 'batch',
  rb: 'ruby', ruby: 'ruby',
  php: 'php',
  swift: 'swift',
  lua: 'lua',
  yaml: 'yaml', yml: 'yaml',
  toml: 'toml',
  ini: 'ini', conf: 'ini', cfg: 'ini', env: 'ini', properties: 'ini',
  xml: 'markup', html: 'markup', htm: 'markup', svg: 'markup', markup: 'markup',
  md: 'markdown', markdown: 'markdown',
  diff: 'diff', patch: 'diff',
  docker: 'docker', dockerfile: 'docker',
  graphql: 'graphql', gql: 'graphql',
  vue: 'markup', svelte: 'markup',
};

/** 动态 import 必须是字面量路径（Vite 静态分析），故逐语言登记 loader */
const PRISM_LANGUAGE_LOADERS: Record<string, () => Promise<unknown>> = {
  markup: () => import('prismjs/components/prism-markup'),
  clike: () => import('prismjs/components/prism-clike'),
  javascript: () => import('prismjs/components/prism-javascript'),
  typescript: () => import('prismjs/components/prism-typescript'),
  jsx: () => import('prismjs/components/prism-jsx'),
  tsx: () => import('prismjs/components/prism-tsx'),
  css: () => import('prismjs/components/prism-css'),
  scss: () => import('prismjs/components/prism-scss'),
  less: () => import('prismjs/components/prism-less'),
  python: () => import('prismjs/components/prism-python'),
  rust: () => import('prismjs/components/prism-rust'),
  go: () => import('prismjs/components/prism-go'),
  java: () => import('prismjs/components/prism-java'),
  kotlin: () => import('prismjs/components/prism-kotlin'),
  c: () => import('prismjs/components/prism-c'),
  cpp: () => import('prismjs/components/prism-cpp'),
  csharp: () => import('prismjs/components/prism-csharp'),
  sql: () => import('prismjs/components/prism-sql'),
  bash: () => import('prismjs/components/prism-bash'),
  powershell: () => import('prismjs/components/prism-powershell'),
  batch: () => import('prismjs/components/prism-batch'),
  ruby: () => import('prismjs/components/prism-ruby'),
  'markup-templating': () => import('prismjs/components/prism-markup-templating'),
  php: () => import('prismjs/components/prism-php'),
  swift: () => import('prismjs/components/prism-swift'),
  lua: () => import('prismjs/components/prism-lua'),
  json: () => import('prismjs/components/prism-json'),
  yaml: () => import('prismjs/components/prism-yaml'),
  toml: () => import('prismjs/components/prism-toml'),
  ini: () => import('prismjs/components/prism-ini'),
  markdown: () => import('prismjs/components/prism-markdown'),
  diff: () => import('prismjs/components/prism-diff'),
  docker: () => import('prismjs/components/prism-docker'),
  graphql: () => import('prismjs/components/prism-graphql'),
};

/** Prism 组件的依赖链（对齐 prismjs components.json 的 require 声明） */
const PRISM_LANGUAGE_DEPENDENCIES: Record<string, string[]> = {
  javascript: ['clike'],
  typescript: ['javascript'],
  jsx: ['markup', 'javascript'],
  tsx: ['jsx', 'typescript'],
  c: ['clike'],
  cpp: ['c'],
  csharp: ['clike'],
  java: ['clike'],
  kotlin: ['clike'],
  go: ['clike'],
  ruby: ['clike'],
  php: ['markup-templating'],
  'markup-templating': ['markup'],
  scss: ['css'],
  less: ['css'],
  markdown: ['markup'],
};

function resolvePrismLanguage(name: string): string | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  return PRISM_LANGUAGE_ALIASES[key] ?? (PRISM_LANGUAGE_LOADERS[key] ? key : null);
}

let prismCorePromise: Promise<PrismInstance | null> | null = null;

/** Prism 核心懒加载（CJS interop：default 导出 / 全局 Prism 双兜底） */
function loadPrismCore(): Promise<PrismInstance | null> {
  if (!prismCorePromise) {
    prismCorePromise = import('prismjs')
      .then((mod) => {
        const candidate: any = (mod as any)?.default ?? mod;
        if (candidate && typeof candidate.highlight === 'function') {
          return candidate as PrismInstance;
        }
        const globalPrism: any = (globalThis as any).Prism;
        return globalPrism && typeof globalPrism.highlight === 'function'
          ? (globalPrism as PrismInstance)
          : null;
      })
      .catch((err: unknown) => {
        console.warn('[TextFilePreview] Failed to load prism core:', err);
        return null;
      });
  }
  return prismCorePromise;
}

function collectPrismLanguageChain(language: string, acc: string[]): string[] {
  if (acc.includes(language)) return acc;
  for (const dep of PRISM_LANGUAGE_DEPENDENCIES[language] ?? []) {
    collectPrismLanguageChain(dep, acc);
  }
  if (!acc.includes(language)) acc.push(language);
  return acc;
}

const loadedPrismLanguages = new Set<string>();

async function loadPrismLanguage(language: string): Promise<PrismInstance | null> {
  const prism = await loadPrismCore();
  if (!prism) return null;
  const chain = collectPrismLanguageChain(language, []);
  for (const lang of chain) {
    // grammar 已存在（如 crepe 已静态注册）则跳过
    if (loadedPrismLanguages.has(lang) || prism.languages[lang]) continue;
    const loader = PRISM_LANGUAGE_LOADERS[lang];
    if (!loader) continue;
    try {
      await loader();
      loadedPrismLanguages.add(lang);
    } catch (err: unknown) {
      console.warn(`[TextFilePreview] Failed to load prism language "${lang}":`, err);
      return prism; // 核心可用但该语言缺失，调用方按 grammar 缺失降级
    }
  }
  return prism;
}

// ============================================================================
// 高亮主题：不引 Prism 外部 css，自写基于语义 token 的亮/暗两套配色
// ============================================================================

const SYNTAX_THEME_STYLE_ID = 'tfp-syntax-theme';

const SYNTAX_THEME_CSS = `
/* 行号 gutter：数字走 ::before content（不产生文本节点），
   selection.toString() / 复制 / 外壳 closest('pre') 行号计算天然不受污染
   （WebKit 对 user-select:none 文本仍可能计入选区，纯 CSS content 无此问题） */
.tfp-gutter > div::before {
  content: attr(data-ln);
}
.tfp-syntax {
  --tfp-hl-comment: hsl(var(--muted-foreground));
  --tfp-hl-keyword: hsl(355 60% 44%);
  --tfp-hl-string: hsl(212 90% 30%);
  --tfp-hl-constant: hsl(212 90% 40%);
  --tfp-hl-function: hsl(261 60% 48%);
  --tfp-hl-entity: hsl(137 55% 27%);
  --tfp-hl-regex: hsl(29 85% 32%);
}
:root.dark .tfp-syntax {
  --tfp-hl-keyword: hsl(347 85% 72%);
  --tfp-hl-string: hsl(212 95% 80%);
  --tfp-hl-constant: hsl(212 100% 74%);
  --tfp-hl-function: hsl(261 85% 79%);
  --tfp-hl-entity: hsl(115 45% 68%);
  --tfp-hl-regex: hsl(29 90% 72%);
}
.tfp-syntax .token.comment, .tfp-syntax .token.prolog, .tfp-syntax .token.doctype, .tfp-syntax .token.cdata { color: var(--tfp-hl-comment); font-style: italic; }
.tfp-syntax .token.punctuation { color: hsl(var(--foreground) / 0.6); }
.tfp-syntax .token.operator, .tfp-syntax .token.combinator { color: hsl(var(--foreground) / 0.75); }
.tfp-syntax .token.keyword, .tfp-syntax .token.atrule, .tfp-syntax .token.rule, .tfp-syntax .token.important { color: var(--tfp-hl-keyword); }
.tfp-syntax .token.string, .tfp-syntax .token.char, .tfp-syntax .token.attr-value, .tfp-syntax .token.url, .tfp-syntax .token.template-string { color: var(--tfp-hl-string); }
.tfp-syntax .token.number, .tfp-syntax .token.boolean, .tfp-syntax .token.constant, .tfp-syntax .token.symbol, .tfp-syntax .token.unit { color: var(--tfp-hl-constant); }
.tfp-syntax .token.property, .tfp-syntax .token.attr-name, .tfp-syntax .token.variable, .tfp-syntax .token.parameter { color: var(--tfp-hl-constant); }
.tfp-syntax .token.function, .tfp-syntax .token.function-name, .tfp-syntax .token.method { color: var(--tfp-hl-function); }
.tfp-syntax .token.class-name, .tfp-syntax .token.maybe-class-name, .tfp-syntax .token.tag, .tfp-syntax .token.selector, .tfp-syntax .token.builtin, .tfp-syntax .token.namespace { color: var(--tfp-hl-entity); }
.tfp-syntax .token.regex { color: var(--tfp-hl-regex); }
.tfp-syntax .token.deleted { color: hsl(var(--destructive)); }
.tfp-syntax .token.inserted { color: hsl(var(--success)); }
.tfp-syntax .token.bold { font-weight: 600; }
.tfp-syntax .token.italic { font-style: italic; }
`;

let syntaxThemeInjected = false;

function ensureSyntaxThemeStyles(): void {
  if (syntaxThemeInjected || typeof document === 'undefined') return;
  if (!document.getElementById(SYNTAX_THEME_STYLE_ID)) {
    const style = document.createElement('style');
    style.id = SYNTAX_THEME_STYLE_ID;
    style.textContent = SYNTAX_THEME_CSS;
    document.head.appendChild(style);
  }
  syntaxThemeInjected = true;
}

/**
 * 异步高亮 hook：Prism 核心与语言组件加载完成后才 setState 换入高亮 HTML，
 * 首帧始终是纯文本（不阻塞首屏）。code 变化期间返回 null（调用方回退纯文本）。
 */
function usePrismHighlight(code: string, languageName: string | null, enabled: boolean): string | null {
  const language = languageName ? resolvePrismLanguage(languageName) : null;
  const [result, setResult] = useState<{ code: string; language: string; html: string } | null>(null);

  useEffect(() => {
    if (!enabled || !language || !code) return;
    let cancelled = false;
    ensureSyntaxThemeStyles();
    void loadPrismLanguage(language).then((prism) => {
      if (cancelled || !prism) return;
      const grammar = prism.languages[language];
      if (!grammar) return;
      try {
        const html = prism.highlight(code, grammar, language);
        if (!cancelled) setResult({ code, language, html });
      } catch (err: unknown) {
        console.warn('[TextFilePreview] Prism highlight failed:', err);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [code, language, enabled]);

  return enabled && language && result && result.code === code && result.language === language
    ? result.html
    : null;
}

// ============================================================================
// 通用小部件：复制按钮 / 元信息条
// ============================================================================

const CopyTextButton: React.FC<{ text: string; menuLabel?: string }> = ({ text, menuLabel }) => {
  const { t } = useTranslation(['learningHub']);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      const ok = await copyTextToClipboard(text);
      if (!ok) {
        showGlobalNotification('error', t('learningHub:filePreview.copyFailed'));
        return;
      }
      if (menuLabel) {
        showGlobalNotification('success', t('learningHub:filePreview.copied'));
        return;
      }
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch (err: unknown) {
      console.warn('[TextFilePreview] Copy failed:', err);
      showGlobalNotification('error', getErrorMessage(err));
    }
  }, [text, menuLabel, t]);

  if (menuLabel) {
    return <AppMenuItem icon={<Copy size={16} />} onClick={handleCopy}>{menuLabel}</AppMenuItem>;
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      // 📱 触屏：放大到 ≥44px 触控目标（桌面保持紧凑内联尺寸）
      className="ui-state-colors inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-2.5"
      aria-label={t('learningHub:filePreview.copy')}
    >
      {copied ? <Check size={12} className="text-success" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      <span>{copied ? t('learningHub:filePreview.copied') : t('learningHub:filePreview.copy')}</span>
    </button>
  );
};

/** CSV 和 Markdown 共用一行。工作台把它嵌入窗口栏，阅读侧栏按自己的宽度收起次要操作。 */
const ReaderToolbar: React.FC<{
  children: React.ReactNode;
  copyText: string;
  selectionText?: string;
  details: React.ReactNode;
  menuActions?: React.ReactNode;
  warning?: string;
}> = ({ children, copyText, selectionText, details, menuActions, warning }) => {
  const { t } = useTranslation(['learningHub']);
  const host = usePreviewShellTrailingHost();
  const label = t('learningHub:filePreview.moreActions');
  const bar = (
    <div
      role="group"
      aria-label={t('learningHub:filePreview.readerActions')}
      className={cn(
        '@container/reader flex h-11 flex-nowrap select-none items-center gap-0.5 whitespace-nowrap text-xs text-muted-foreground',
        host
          ? 'min-w-[17rem] w-[56rem] justify-end'
          : 'sticky left-0 top-0 z-20 w-full min-w-0 bg-background px-2',
      )}
    >
      {children}
      <span className="hidden shrink-0 @[40rem]/reader:inline-flex">
        <CopyTextButton text={selectionText ?? copyText} />
      </span>
      <AppMenu mode="dropdown">
        <AppMenuTrigger asChild>
          <DsButton variant="ghost" size="sm" iconOnly className="shrink-0" aria-label={label} aria-description={warning} title={warning || label}>
            {warning
              ? <Warning size={18} className="text-warning" aria-hidden="true" />
              : <DotsThree size={18} weight="bold" aria-hidden="true" />}
          </DsButton>
        </AppMenuTrigger>
        <AppMenuContent align="end" width={264}>
          {selectionText !== undefined && (
            <CopyTextButton text={selectionText} menuLabel={t('learningHub:filePreview.csvCopySelection')} />
          )}
          {menuActions}
          <CopyTextButton text={copyText} menuLabel={t('learningHub:filePreview.copyAll')} />
          <AppMenuSeparator />
          <div className="space-y-1 whitespace-normal px-3 py-1.5 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
            {warning && <p role="note" className="text-warning">{warning}</p>}
            {details}
          </div>
        </AppMenuContent>
      </AppMenu>
    </div>
  );
  return host ? <PreviewPortal container={host}>{bar}</PreviewPortal> : bar;
};

interface FileMetaBarProps {
  ext: string;
  items: string[];
  /** 提供时在右侧渲染「复制全文」按钮 */
  copyText?: string;
  /** 右侧附加控件（如 CSV 表头开关） */
  children?: React.ReactNode;
}

/** 顶部元信息条：扩展名徽标 + 行数/字数等轻量统计，安静内联一行 */
const FileMetaBar: React.FC<FileMetaBarProps> = ({ ext, items, copyText, children }) => {
  const trailingHost = usePreviewShellTrailingHost();
  const content = (
    <>
      <span className="inline-flex shrink-0 items-center rounded border border-border bg-muted/60 px-1.5 py-px font-mono text-2xs font-medium uppercase tracking-wider text-foreground/70">
        {ext || 'txt'}
      </span>
      {items.map((item, i) => (
        <React.Fragment key={i}>
          {i > 0 && <span aria-hidden="true" className={trailingHost ? 'shrink-0 text-muted-foreground/40 max-sm:hidden' : 'text-muted-foreground/40'}>·</span>}
          <span className={trailingHost ? 'shrink-0 whitespace-nowrap max-sm:hidden' : undefined}>{item}</span>
        </React.Fragment>
      ))}
      <span className={trailingHost ? 'flex shrink-0 items-center gap-2 whitespace-nowrap' : 'ml-auto flex items-center gap-3'}>
        {children}
        {copyText !== undefined && <CopyTextButton text={copyText} />}
      </span>
    </>
  );

  if (trailingHost) {
    return (
      <PreviewPortal container={trailingHost}>
        <div className="flex min-w-0 max-w-full flex-nowrap select-none items-center gap-x-2 whitespace-nowrap text-xs text-muted-foreground">
          {content}
        </div>
      </PreviewPortal>
    );
  }

  return (
    <div className="flex select-none flex-wrap items-center gap-x-2 gap-y-1 px-4 pb-2 pt-3 text-xs text-muted-foreground">
      {content}
    </div>
  );
};

// ============================================================================
// Markdown 渲染（对齐聊天侧：remark-math + KaTeX、代码块高亮 + 复制）
// ============================================================================

const MARKDOWN_REMARK_PLUGINS = [remarkMath, remarkGfm];

function renderMathHtml(latex: string, displayMode: boolean): React.ReactNode {
  const trimmed = latex.trim();
  if (!trimmed) return null;
  try {
    const html = katex.renderToString(trimmed, {
      throwOnError: false,
      strict: false,
      trust: false,
      errorColor: 'hsl(var(--destructive))',
      displayMode,
    });
    return displayMode ? (
      <div className="scroll-area--native not-prose overflow-x-auto py-1" dangerouslySetInnerHTML={{ __html: html }} />
    ) : (
      <span dangerouslySetInnerHTML={{ __html: html }} />
    );
  } catch (err: unknown) {
    console.warn('[TextFilePreview] KaTeX render failed:', err, 'latex=', trimmed);
    return <code>{trimmed}</code>;
  }
}

function flattenChildrenText(children: unknown): string {
  if (children == null) return '';
  if (typeof children === 'string') return children;
  if (typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(flattenChildrenText).join('');
  if (React.isValidElement(children)) return flattenChildrenText((children.props as any)?.children);
  return '';
}

/** remark-math 产出的 class：language-math + math-inline / math-display */
const MATH_CLASS_RE = /(?:^|\s)math(?:\s|$)|language-(?:math|latex)(?![\w-])/i;

/** Markdown 内代码块：语言标签 + 复制按钮 + Prism 高亮 */
const MarkdownCodeBlock: React.FC<{ language: string | null; code: string }> = ({ language, code }) => {
  const html = usePrismHighlight(code, language, code.length > 0 && code.length <= HIGHLIGHT_MAX_CHARS);
  return (
    <div className="not-prose my-3 overflow-hidden rounded-lg border border-border bg-muted/30">
      <div className="flex items-center justify-between border-b border-border/60 bg-muted/50 py-1 pl-3 pr-1.5">
        <span className="font-mono text-xs uppercase tracking-wide text-muted-foreground">
          {language || 'text'}
        </span>
        <CopyTextButton text={code} />
      </div>
      <pre className={cn('scroll-area--native m-0 overflow-x-auto p-3 font-mono text-ui leading-6 text-foreground', html && 'tfp-syntax')}>
        {html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{code}</code>}
      </pre>
    </div>
  );
};

const vfsMarkdownImageCache = new Map<string, string>();

const VfsMarkdownImage: React.FC<{ src: string; alt?: string }> = ({ src, alt }) => {
  const fileId = src.trim().replace(/^vfs:\/\/\/?/i, '');
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(
    () => vfsMarkdownImageCache.get(fileId) ?? null,
  );

  useEffect(() => {
    if (!fileId) return;
    const cached = vfsMarkdownImageCache.get(fileId);
    if (cached) {
      setResolvedSrc(cached);
      return;
    }
    let cancelled = false;
    void Promise.all([
      invoke<{ mimeType?: string } | null>('vfs_get_file', { fileId }).catch(() => null),
      invoke<{ content?: string | null; found?: boolean }>('vfs_get_file_content', { fileId }),
    ])
      .then(([meta, body]) => {
        if (cancelled || !body?.found || typeof body.content !== 'string' || !body.content) return;
        const dataUrl = body.content.startsWith('data:')
          ? body.content
          : `data:${
              typeof meta?.mimeType === 'string' && meta.mimeType.startsWith('image/')
                ? meta.mimeType
                : 'image/png'
            };base64,${body.content}`;
        if (vfsMarkdownImageCache.size >= 128) {
          const oldest = vfsMarkdownImageCache.keys().next().value;
          if (oldest !== undefined) vfsMarkdownImageCache.delete(oldest);
        }
        vfsMarkdownImageCache.set(fileId, dataUrl);
        setResolvedSrc(dataUrl);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [fileId]);

  if (!resolvedSrc) return null;
  return (
    <img
      src={resolvedSrc}
      alt={alt ?? ''}
      className="my-2 max-w-full rounded-md border border-border/50"
    />
  );
};

const markdownComponents = {
  // 块级代码 / 块级数学：pre 层统一接管（子元素 props 仍是原始 className/children）
  pre: ({ children }: any) => {
    const childArray = React.Children.toArray(children);
    const codeElement: any =
      childArray.find((c: any) => c?.type === 'code' || c?.props?.className) ?? childArray[0];
    const cls = String(codeElement?.props?.className ?? '');
    const raw = flattenChildrenText(codeElement?.props?.children).replace(/\n$/, '');
    if (MATH_CLASS_RE.test(cls)) {
      return renderMathHtml(raw, true);
    }
    const lang = /language-([\w+-]+)/i.exec(cls)?.[1] ?? null;
    return <MarkdownCodeBlock language={lang} code={raw} />;
  },
  code: ({ className, children, node: _node, ...props }: any) => {
    const text = flattenChildrenText(children).replace(/\n$/, '');
    // 行内数学（math-inline）；块级数学（math-display）留给 pre 层处理
    if (typeof className === 'string' && MATH_CLASS_RE.test(className) && !/math-display/i.test(className)) {
      return renderMathHtml(text, false);
    }
    if (!className && !text.includes('\n')) {
      return (
        <code
          className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.875em] font-normal text-foreground before:content-none after:content-none"
          {...props}
        >
          {children}
        </code>
      );
    }
    return <code className={className} {...props}>{children}</code>;
  },
  table: ({ children, node: _node, ...props }: any) => (
    <div className="scroll-area--native not-prose my-3 w-fit max-w-full overflow-x-auto rounded-lg border border-border">
      <table className="m-0 w-max border-collapse text-sm" {...props}>{children}</table>
    </div>
  ),
  th: ({ children, node: _node, ...props }: any) => (
    <th className="border-b border-r border-border bg-muted/50 px-3 py-1.5 text-left font-medium last:border-r-0" {...props}>
      {children}
    </th>
  ),
  td: ({ children, node: _node, ...props }: any) => (
    <td className="border-b border-r border-border/60 px-3 py-1.5 align-top last:border-r-0" {...props}>
      {children}
    </td>
  ),
  blockquote: ({ children, node: _node, ...props }: any) => (
    <blockquote className="my-3 border-l-2 border-border pl-3 font-normal not-italic text-muted-foreground" {...props}>
      {children}
    </blockquote>
  ),
  img: ({ src, alt, node: _node, ...props }: any) => {
    if (typeof src === 'string' && parseSourceImageHref(src)) {
      return (
        <div className="not-prose my-3">
          <SourceImageViewer href={src} alt={typeof alt === 'string' ? alt : undefined} />
        </div>
      );
    }
    if (typeof src === 'string' && /^vfs:\/\/[A-Za-z0-9._-]+$/i.test(src.trim())) {
      return <VfsMarkdownImage src={src} alt={typeof alt === 'string' ? alt : undefined} />;
    }
    return <img src={src} alt={alt} {...props} />;
  },
  a: ({ href, children, node: _node, ...props }: any) => {
    if (typeof href === 'string' && parseSourceImageHref(href)) {
      return (
        <div className="not-prose my-3">
          <SourceImageViewer href={href} alt={flattenChildrenText(children)} />
        </div>
      );
    }
    return (
      <a
        href={href}
        className="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
        {...props}
      >
        {children}
      </a>
    );
  },
};

function scanLightweightSyntaxNodes(markdown: string): MarkdownSyntaxNode[] {
  const nodes: MarkdownSyntaxNode[] = [];
  let offset = 0;
  for (const line of markdown.split('\n')) {
    const headingMatch = /^(#{1,6}[ \t]+)/.exec(line);
    if (headingMatch) {
      nodes.push({
        type: 'heading',
        from: offset,
        to: offset + line.length,
      });
    } else if (/^>[ \t]*/.test(line)) {
      nodes.push({
        type: 'blockquote',
        from: offset,
        to: offset + line.length,
      });
    } else if (/^[ \t]*[-*+][ \t]+/.test(line)) {
      nodes.push({
        type: 'bullet_list',
        from: offset,
        to: offset + line.length,
      });
    }
    offset += line.length + 1;
  }
  return nodes;
}

// ============================================================================
// CSV / TSV
// ============================================================================

export interface TextFilePreviewProps {
  /** 已解码的文本内容 */
  content: string;
  /** 文件名（用于判断渲染模式） */
  fileName: string;
  className?: string;
  /** 用资源 ID 区分同名文件，隐藏或只读的预览不参与共编。 */
  resourceId?: string;
  canCoEdit?: boolean;
  /** Current stored file version. Do not restore an older selection after a replacement. */
  sourceRevision?: string;
  focusScopeId?: string;
  isActive?: boolean;
  /** 转笔记需要完整 Markdown，保留原文件的网页来源头。 */
  onConvertToNote?: (content: string) => void;
  /** 网页入库原地址（只读 extra.sourceUrl） */
  sourceUrl?: string;
  /** 学术论文 BibTeX 引文（只读 extra.bibtex） */
  bibtex?: string;
}

interface ParsedCsv {
  rows: string[][];
  /** 超出 maxRows 而未构建的剩余行数 */
  hiddenRows: number;
  /** 渲染列数（取各行最大值，短行渲染时补齐，保证网格完整） */
  colCount: number;
}

/**
 * 简易 CSV/TSV 解析（支持双引号包裹、引号转义、字段内换行）。
 * 达到 maxRows 后停止构建字符串，仅统计剩余行数，避免超大文件的无用解析开销。
 */
function parseCsv(text: string, maxRows: number = Infinity, delimiter: string = ','): ParsedCsv {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  for (; i < text.length && rows.length < maxRows; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  const finalize = (hiddenRows: number): ParsedCsv => {
    let colCount = 0;
    for (const r of rows) {
      if (r.length > colCount) colCount = r.length;
    }
    return { rows, hiddenRows, colCount };
  };

  if (i >= text.length) {
    // 全量解析完成：收尾 + 丢弃末尾空行
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    while (rows.length > 0 && rows[rows.length - 1].every((c) => c === '')) {
      rows.pop();
    }
    return finalize(0);
  }

  // 截断：剩余部分只统计行数（尊重引号内换行），不再构建字符串
  let hiddenRows = 0;
  let hasTrailingContent = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      hasTrailingContent = true;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      hiddenRows++;
      hasTrailingContent = false;
    } else {
      hasTrailingContent = true;
    }
  }
  if (hasTrailingContent) hiddenRows++;
  return finalize(hiddenRows);
}

/**
 * 分隔符自动探测：跳过双引号包裹字段内部字符，采样前若干条非空记录统计频次；
 * .tsv 优先制表符，其余（.csv）优先逗号，确保含制表符引号字段或首行标题的 .csv 不会被误判。
 */
export function detectCsvDelimiter(text: string, ext: string): string {
  const sampleLimit = Math.min(text.length, 8000);
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  let recordsSeen = 0;
  let hasContentInRecord = false;

  for (let i = 0; i < sampleLimit && recordsSeen < 5; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      hasContentInRecord = true;
    } else if (ch === ',' || ch === ';' || ch === '\t') {
      counts[ch]++;
      hasContentInRecord = true;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (hasContentInRecord) {
        recordsSeen++;
        hasContentInRecord = false;
      }
    } else if (ch !== ' ') {
      hasContentInRecord = true;
    }
  }

  const candidates = ext === 'tsv' ? ['\t', ',', ';'] : [',', ';', '\t'];
  let best = candidates[0];
  let bestCount = 0;
  for (const candidate of candidates) {
    const count = counts[candidate] ?? 0;
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return bestCount > 0 ? best : (ext === 'tsv' ? '\t' : ',');
}

interface CsvRowProps {
  line: number;
  cells: string[];
  colCount: number;
  header: boolean;
  focusCol?: number;
  firstCol?: number;
  lastCol?: number;
}

// A pointer crossing one row should not rebuild all cells in the file.
const CsvRow = React.memo(function CsvRow({
  line, cells, colCount, header, focusCol, firstCol, lastCol,
}: CsvRowProps) {
  return (
    <tr className={cn('hover:bg-accent/50', header ? 'bg-muted/60 font-medium' : 'even:bg-muted/20')}>
      <th scope="row" className="sticky left-0 z-10 border border-border bg-muted px-2 py-1.5 text-right align-top font-mono text-xs font-normal text-muted-foreground">
        {line}
      </th>
      {Array.from({ length: colCount }, (_, col) => {
        const value = cells[col] ?? '';
        const address = csvColumnName(col) + line;
        const active = firstCol !== undefined && lastCol !== undefined && col >= firstCol && col <= lastCol;
        return (
          <td
            key={col}
            data-csv-cell={address}
            data-selected={active || undefined}
            aria-label={address + ' ' + value}
            tabIndex={col === focusCol ? 0 : -1}
            className={cn(
              'max-w-[36rem] cursor-cell whitespace-pre-wrap break-words border border-border px-3 py-1.5 align-top focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary [@media(pointer:coarse)]:h-11',
              active && 'bg-primary/15 text-foreground ring-1 ring-inset ring-primary/40',
            )}
          >
            {value}
          </td>
        );
      })}
    </tr>
  );
});

interface CsvTableProps {
  parsed: ParsedCsv;
  revealFull: boolean;
  meta: { dimensions: string; delimiter: string; copyText: string };
  fileName: string;
  resourceId?: string;
  sourceRevision?: string;
  focusScopeId?: string;
  isActive: boolean;
  targetSessionId?: string;
  viewKey?: string;
}

const CsvTable: React.FC<CsvTableProps> = ({
  parsed, revealFull, meta, fileName, resourceId, sourceRevision, focusScopeId, isActive, targetSessionId, viewKey,
}) => {
  const { t } = useTranslation(['learningHub']);
  const tableRef = useRef<HTMLTableElement>(null);
  const drag = useRef<number | null>(null);
  const origin = useRef<CsvCell | null>(null);
  const [extend, setExtend] = useState(false);
  const [pending, setPending] = useState(false);
  const save = useSaveAsNoteFlow({ openSource: 'table-selection' });
  const [view, setView] = useState(() => ({
    parsed, ...restoreCsvView(viewKey, parsed.rows.length, parsed.colCount),
  }));
  // Even an unversioned caller may replace the underlying text in place.
  if (parsed !== view.parsed) {
    setView({ parsed, selection: null, sort: null, hasHeader: true });
  }
  const { sort, hasHeader, selection } = view;
  const selected = useMemo(() => new Set(selection?.lines), [selection]);
  const summary = useMemo(() => parsed === view.parsed && selection
    ? summarizeCsvSelection(parsed.rows, selection)
    : null, [parsed, view.parsed, selection]);
  const reference = useMemo(() => summary && tableReference(summary.locator, resourceId, sourceRevision),
    [summary, resourceId, sourceRevision]);

  // The host toolbar's quote action must carry the same selected fragment
  // as the in-table action. Do not let a stale range turn into a file quote.
  useLayoutEffect(() => {
    const table = tableRef.current;
    if (!table || !isActive) return;
    // The table must still be connected for this final event to bubble.
    return () => {
      table.dispatchEvent(new CustomEvent('file-preview-selection', { bubbles: true, detail: {} }));
    };
  }, [isActive]);
  useEffect(() => {
    if (!isActive) return;
    tableRef.current?.dispatchEvent(new CustomEvent('file-preview-selection', {
      bubbles: true,
      detail: summary ? {
        selectedText: summary.text,
        locator: 'cells:' + summary.locator,
        anchorUri: reference?.anchorUri,
      } : {},
    }));
  }, [summary, reference, isActive]);

  const rows = useMemo(() => {
    const records = parsed.rows.map((cells, index) => ({ cells, line: index + 1 }));
    if (!sort) return records;
    const { col, dir } = sort;
    const factor = dir === 'asc' ? 1 : -1;
    const data = hasHeader ? records.slice(1) : records;
    data.sort((a, b) => {
      const av = a.cells[col] ?? '';
      const bv = b.cells[col] ?? '';
      const an = parseCsvNumber(av);
      const bn = parseCsvNumber(bv);
      if (an !== null && bn !== null) return (an - bn) * factor;
      if (an !== null) return -factor;
      if (bn !== null) return factor;
      return av.localeCompare(bv, undefined, { numeric: true }) * factor;
    });
    return hasHeader ? [records[0], ...data] : data;
  }, [parsed, hasHeader, sort]);
  const visibleRows = revealFull ? rows : rows.slice(0, CSV_FIRST_CHUNK_ROWS);

  const cycleSort = (col: number) => {
    const next: CsvSort | null = sort?.col !== col ? { col, dir: 'asc' }
      : sort.dir === 'asc' ? { col, dir: 'desc' } : null;
    setView(prev => ({ ...prev, sort: next }));
  };

  const first = selection
    ? { line: selection.lines[0], col: selection.firstCol }
    : { line: rows[0].line, col: 0 };
  const cellElement = useCallback(({ line, col }: CsvCell) =>
    tableRef.current?.querySelector<HTMLTableCellElement>('[data-csv-cell="' + csvColumnName(col) + line + '"]'), []);

  useLayoutEffect(() => {
    if (!viewKey || view.parsed !== parsed) return;
    rememberCsvView(viewKey, view);
  }, [viewKey, view, parsed]);

  // Revisit the selected cell only on activation/mount, never when dragging.
  const wasActive = useRef(false);
  useEffect(() => {
    const active = isActive && revealFull;
    if (active && !wasActive.current && selection) {
      cellElement({ line: selection.lines[0], col: selection.firstCol })
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    wasActive.current = active;
  }, [isActive, revealFull, cellElement, selection]);

  useEffect(() => {
    if (!resourceId || !isActive || !revealFull) return;
    return getAppKernel().anchors.registerAnchorRevealHandler('custom', {
      scopeId: focusScopeId,
      canHandle: anchor => anchor.namespace === 'table' && anchor.resourceId === resourceId
        ? 'exact-focused' : false,
      reveal: (anchor, { signal }) => {
        if (signal?.aborted) return false;
        const range = parseCsvAddress(anchor.locator, parsed.rows.length, parsed.colCount);
        if (!range || !sourceRevision || sourceRevision !== anchor.params?.revision) {
          origin.current = null;
          setExtend(false);
          setView(prev => ({ ...prev, selection: null }));
          showGlobalNotification('warning', t('learningHub:filePreview.csvStale'));
          // Handled here: do not open another copy of the same outdated file.
          return true;
        }
        const start = { line: range.lines[0], col: range.firstCol };
        const target = cellElement(start);
        if (!target) return false;
        origin.current = start;
        setExtend(false);
        setView(prev => ({ ...prev, selection: range }));
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: 'center', inline: 'nearest' });
        return true;
      },
    });
  }, [focusScopeId, resourceId, isActive, revealFull, parsed, sourceRevision, cellElement, t]);

  const select = (next: CsvCell, continuing: boolean) => {
    const start = continuing && selection ? origin.current ?? first : next;
    origin.current = start;
    const range = csvSelection(rows, start, next);
    setView(prev => ({ ...prev, selection: range }));
  };
  const clear = () => {
    origin.current = null;
    drag.current = null;
    setExtend(false);
    setView(prev => ({ ...prev, selection: null }));
  };
  const targetCell = (target: EventTarget) => {
    const element = target instanceof Element ? target.closest<HTMLTableCellElement>('td[data-csv-cell]') : null;
    const row = element?.parentElement;
    if (!element || !(row instanceof HTMLTableRowElement)) return null;
    const index = row.sectionRowIndex;
    const record = visibleRows[index];
    return record ? { line: record.line, col: element.cellIndex - 1, index } : null;
  };
  const pick = (event: React.MouseEvent<HTMLTableSectionElement>) => {
    const cell = targetCell(event.target);
    if (!cell) return;
    select(cell, event.shiftKey || extend);
    setExtend(false);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLTableSectionElement>) => {
    const cell = targetCell(event.target);
    if (!cell) return;
    const { index, col } = cell;
    if (event.key === 'Escape' && selection) {
      event.stopPropagation();
      clear();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && summary) {
      event.preventDefault();
      void copyTextToClipboard(summary.text);
      return;
    }
    let row = index;
    let column = col;
    switch (event.key) {
      case 'ArrowUp': row--; break;
      case 'ArrowDown': row++; break;
      case 'ArrowLeft': column--; break;
      case 'ArrowRight': column++; break;
      case 'Home': column = 0; break;
      case 'End': column = parsed.colCount - 1; break;
      case ' ':
      case 'Enter': break;
      default: return;
    }
    event.preventDefault();
    if (!visibleRows[row] || column < 0 || column >= parsed.colCount) return;
    const next = { line: visibleRows[row].line, col: column };
    if (event.shiftKey && !selection) {
      const previous = { line: rows[index].line, col };
      origin.current = previous;
      setView(prev => ({ ...prev, selection: csvSelection(rows, previous, next) }));
    } else {
      select(next, event.shiftKey || extend);
    }
    cellElement(next)?.focus();
    setExtend(false);
  };

  const canQuote = Boolean(summary?.text.trim() && resourceId && reference);
  const attach = async () => {
    if (!summary || !resourceId || !reference || pending) return;
    setPending(true);
    try {
      const { selectionToChat, MAX_SELECTION_TEXT_CHARS } = await import('@/features/chat');
      if (summary.text.length > MAX_SELECTION_TEXT_CHARS) {
        showGlobalNotification('warning', t('learningHub:filePreview.csvTooLarge'));
        return;
      }
      await selectionToChat({
        text: summary.text,
        targetSessionId,
        source: {
          kind: 'document', sourceId: resourceId, title: fileName,
          locator: 'cells:' + summary.locator, anchorUri: reference.anchorUri,
        },
      });
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      setPending(false);
    }
  };
  const saveNote = () => {
    if (!summary || !resourceId || !reference) return;
    // Keep arbitrary cell text literal. Only the generated source link is active.
    const title = fileName + ' · ' + summary.locator;
    const label = title.replace(/([\\[\]])/g, '\\$1').replace(/[\r\n]+/g, ' ');
    let fenceLength = 3;
    for (const match of summary.text.matchAll(/`+/g)) {
      fenceLength = Math.max(fenceLength, match[0].length + 1);
    }
    const fence = '`'.repeat(fenceLength);
    save.start({
      title, suggestedTitle: title,
      content: fence + '\n' + summary.text + '\n' + fence + '\n\n[' + label + '](' + reference.anchorUri + ')',
      origin: {
        kind: 'resource', resourceId, title: fileName,
        locator: 'cells:' + summary.locator, anchorUri: reference.anchorUri,
      },
    });
  };
  const toggleHeader = () => setView(prev => ({ ...prev, hasHeader: !prev.hasHeader, sort: null }));
  const toolClass = 'shrink-0 gap-1 px-2 text-xs [@media(pointer:coarse)]:min-w-11';
  const extendLabel = t(extend ? 'learningHub:filePreview.csvChooseEnd' : 'learningHub:filePreview.csvExtend');
  const count = summary && t('learningHub:filePreview.csvCount', { count: summary.cells });
  const total = summary?.total;
  const totalText = total == null ? '' : total.toLocaleString(undefined, {
    maximumSignificantDigits: 15,
    notation: Math.abs(total) >= 1e15 || (total !== 0 && Math.abs(total) < 1e-5) ? 'scientific' : 'standard',
  });
  const sum = totalText && t('learningHub:filePreview.csvSum', { value: totalText });
  const warning = resourceId && summary && !reference
    ? t(sourceRevision ? 'learningHub:filePreview.csvTooLarge' : 'learningHub:filePreview.csvUnversioned')
    : undefined;
  const hint = t('learningHub:filePreview.csvSelectHint');
  const fileDetails = [meta.dimensions, meta.delimiter].join(' · ');
  return (
    <>
      <ReaderToolbar
        copyText={meta.copyText}
        selectionText={summary?.text}
        warning={warning}
        menuActions={summary && (
          <>
            <AppMenuItem icon={<X size={16} />} onClick={clear}>{t('learningHub:filePreview.csvClear')}</AppMenuItem>
            <AppMenuItem checked={hasHeader} onClick={toggleHeader}>{t('learningHub:filePreview.csvHeaderRow')}</AppMenuItem>
          </>
        )}
        details={(
          <>
            {summary && <p className="font-medium text-foreground">{[summary.locator, count, sum].filter(Boolean).join(' · ')}</p>}
            <p>{fileDetails}</p>
            <p>{hint}</p>
          </>
        )}
      >
        {summary ? (
          <>
            <DsButton
              variant="ghost" size="sm"
              draggable={canQuote && summary.text.length <= 4000}
              onDragStart={event => {
                if (!reference || !getAppKernel().dnd.startExcerptDrag(event.nativeEvent, {
                  excerptKind: 'text', text: summary.text, sourceTitle: fileName, anchor: reference.anchor,
                })) event.preventDefault();
              }}
              title={summary.locator}
              onClick={() => cellElement(first)?.focus()}
              className="min-w-11 max-w-[12rem] shrink rounded bg-muted px-1.5 font-mono text-xs font-medium text-foreground"
            >
              <span className="truncate">{summary.locator}</span>
            </DsButton>
            <span role="status" className="mr-auto flex shrink-0 items-center gap-1.5 px-1 tabular-nums" title={[count, sum].filter(Boolean).join(' · ')}>
              <span className={sum ? 'sr-only @[32rem]/reader:not-sr-only' : undefined}>{count}</span>
              {sum && (
                <span className="font-medium text-foreground">
                  {total != null && totalText.length > 8 ? (
                    <>
                      <span className="sr-only @[32rem]/reader:not-sr-only">{sum}</span>
                      <span aria-hidden="true" className="@[32rem]/reader:hidden">∑ ≈{total.toExponential(2)}</span>
                    </>
                  ) : sum}
                </span>
              )}
            </span>
            <DsButton variant="ghost" size="sm" className={cn(toolClass, extend && 'bg-primary/10 text-primary')}
              aria-label={extendLabel} title={extendLabel} aria-pressed={extend} onClick={() => setExtend(!extend)}>
              <SelectionPlus size={16} aria-hidden="true" />
              <span className="hidden @[40rem]/reader:inline">{extendLabel}</span>
            </DsButton>
            {resourceId && (
              <>
                <DsButton variant="primary" size="sm" className={cn(toolClass, 'bg-primary/10 font-semibold text-primary hover:bg-primary/15')} onClick={() => void attach()} disabled={!canQuote || pending}
                  title={warning || t('learningHub:filePreview.csvAsk')} aria-label={t('learningHub:filePreview.csvAsk')}>
                  <Quotes size={16} aria-hidden="true" className="@[21rem]/reader:hidden @[32rem]/reader:block" />
                  <span className="hidden @[21rem]/reader:inline">{t('learningHub:filePreview.csvAsk')}</span>
                </DsButton>
                <DsButton variant="ghost" size="sm" className={toolClass} onClick={saveNote} disabled={!canQuote || save.isSaving}
                  title={warning || t('learningHub:filePreview.csvNote')} aria-label={t('learningHub:filePreview.csvNote')}>
                  <NotePencil size={16} aria-hidden="true" />
                  <span className="hidden @[40rem]/reader:inline">{t('learningHub:filePreview.csvNote')}</span>
                </DsButton>
              </>
            )}
            <DsButton variant="ghost" size="sm" iconOnly className="hidden shrink-0 @[40rem]/reader:inline-flex" onClick={clear}
              title={t('learningHub:filePreview.csvClear')} aria-label={t('learningHub:filePreview.csvClear')}>
              <X size={16} aria-hidden="true" />
            </DsButton>
          </>
        ) : (
          <>
            <span className="shrink-0 px-1 tabular-nums" title={fileDetails}>
              <span className="hidden @[21rem]/reader:inline">{meta.dimensions}</span>
              <span className="@[21rem]/reader:hidden">{(parsed.rows.length + parsed.hiddenRows).toLocaleString()} × {parsed.colCount.toLocaleString()}</span>
            </span>
            <span className="mr-auto min-w-0 truncate px-1 text-muted-foreground">
              <span className="hidden @[32rem]/reader:inline" title={hint}>{hint}</span>
            </span>
            <label className="flex shrink-0 cursor-pointer select-none items-center gap-1.5 [@media(pointer:coarse)]:min-h-11">
              <input
                type="checkbox"
                checked={hasHeader}
                onChange={toggleHeader}
                className="h-3.5 w-3.5 cursor-pointer accent-primary"
              />
              <span>{t('learningHub:filePreview.csvHeaderRow')}</span>
            </label>
          </>
        )}
      </ReaderToolbar>
      {parsed.hiddenRows > 0 && (
        <div className="px-4 pb-2 text-xs text-warning" role="note">
          {t('learningHub:docPreview.csvTruncated', { shown: CSV_MAX_RENDER_ROWS, hidden: parsed.hiddenRows })}
        </div>
      )}
      <div className="scroll-area--native min-w-0 w-full overflow-x-auto px-3 pt-1">
        <table ref={tableRef} className="w-max min-w-full select-none border-collapse text-sm tabular-nums"
          onPointerUp={() => { drag.current = null; }}
          onPointerCancel={() => { drag.current = null; }}
        >
          <thead>
            <tr>
              <th scope="col" aria-label={t('learningHub:filePreview.csvRowNumber')}
                className="sticky left-0 z-10 border border-border bg-muted px-2 py-1.5" />
              {Array.from({ length: parsed.colCount }, (_, i) => {
                const dir = sort?.col === i ? sort.dir : null;
                const sortAction = dir === null ? t('learningHub:filePreview.sortAsc')
                  : dir === 'asc' ? t('learningHub:filePreview.sortDesc') : t('learningHub:filePreview.sortNone');
                const label = csvColumnName(i);
                const title = [label, hasHeader ? parsed.rows[0][i] : '', sortAction].filter(Boolean).join(' · ');
                return (
                  <th key={i} scope="col" aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                    className="border border-border bg-muted p-0 font-medium">
                    <DsButton variant="ghost" size="sm" onClick={() => cycleSort(i)} title={title} aria-label={title}
                      className="ui-state-colors group flex w-full items-center justify-center gap-1 px-3 py-1.5 text-xs hover:bg-accent [@media(pointer:coarse)]:min-h-11">
                      {label}
                      {dir === 'asc' ? <CaretUp size={12} className="text-primary" aria-hidden="true" />
                        : dir === 'desc' ? <CaretDown size={12} className="text-primary" aria-hidden="true" />
                          : <ArrowsDownUp size={12} className="text-muted-foreground opacity-50 group-hover:opacity-100" aria-hidden="true" />}
                    </DsButton>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody
            onKeyDown={onKeyDown}
            onPointerDown={event => {
              if (event.button !== 0 || event.pointerType === 'touch') return;
              drag.current = event.pointerId;
              pick(event);
            }}
            onPointerOver={event => {
              if (drag.current !== event.pointerId || !(event.buttons & 1)) return;
              const cell = targetCell(event.target);
              if (cell) select(cell, true);
            }}
            onPointerUp={event => {
              // A native pan dispatches pointercancel, leaving the selection alone.
              if (event.pointerType === 'touch') pick(event);
            }}
            onClick={event => {
              if (event.detail === 0 && !(event.nativeEvent as PointerEvent).pointerType) pick(event);
            }}
          >
            {visibleRows.map(({ cells, line }) => (
              <CsvRow
                key={line}
                line={line}
                cells={cells}
                colCount={parsed.colCount}
                header={line === 1 && hasHeader}
                focusCol={line === first.line ? first.col : undefined}
                firstCol={selected.has(line) ? selection?.firstCol : undefined}
                lastCol={selected.has(line) ? selection?.lastCol : undefined}
              />
            ))}
          </tbody>
        </table>
      </div>
      <SaveAsNoteFolderPicker {...save.pickerProps} />
    </>
  );
};

// ============================================================================
// 通用工具
// ============================================================================

function getExtension(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  return idx >= 0 ? fileName.slice(idx + 1).toLowerCase() : '';
}

/** 截断时避免切断代理对（否则末尾出现孤立代理项渲染为 �） */
function sliceSafe(text: string, end: number): string {
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  let idx = -1;
  while ((idx = text.indexOf('\n', idx + 1)) !== -1) count++;
  return count;
}

/**
 * 大内容渐进渲染：首屏只渲染首块，commit 后在 transition 中补齐完整（截断上限内的）内容。
 * 内容切换时同步重置（render 阶段派生状态，避免旧内容全量渲染一帧）。
 */
function useProgressiveReveal(contentKey: string, isLarge: boolean): boolean {
  const [state, setState] = useState({ key: contentKey, full: !isLarge });
  if (state.key !== contentKey) {
    setState({ key: contentKey, full: !isLarge });
  }
  const pending = isLarge && !state.full;

  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    // 先让首块内容 paint，再在低优先级 transition 中渲染剩余部分
    const raf = requestAnimationFrame(() => {
      startTransition(() => {
        if (!cancelled) {
          setState((s) => (s.key === contentKey && !s.full ? { ...s, full: true } : s));
        }
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [pending, contentKey]);

  return state.key === contentKey ? state.full : !isLarge;
}

// ============================================================================
// 主组件
// ============================================================================

function normalizeHttpSourceUrl(raw?: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function extractArchivedWebpageFrontmatterSource(markdown: string): string | null {
  const withoutBom = markdown.replace(/^\uFEFF/, '');
  if (!withoutBom.startsWith('---\n') && !withoutBom.startsWith('---\r\n')) return null;
  const endIdx = withoutBom.indexOf('\n---', 4);
  if (endIdx < 0 || endIdx > 2000) return null;
  const header = withoutBom.slice(0, endIdx);
  const singleQuoted = /^source:\s*'((?:[^']|'')+)'\s*$/m.exec(header);
  if (singleQuoted) {
    return normalizeHttpSourceUrl(singleQuoted[1].replace(/''/g, "'"));
  }
  const sourceMatch = /^source:\s*"?(https?:\/\/[^\s"]+)"?\s*$/m.exec(header);
  if (!sourceMatch) return null;
  return normalizeHttpSourceUrl(sourceMatch[1]);
}

/** 渲染归档网页 Markdown 前剥离顶部的 `trust_origin: web_untrusted` YAML frontmatter */
export function stripArchivedWebpageFrontmatter(markdown: string): string {
  const withoutBom = markdown.replace(/^\uFEFF/, '');
  if (!withoutBom.startsWith('---\n') && !withoutBom.startsWith('---\r\n')) {
    return markdown;
  }
  const match = /^---\r?\n([\s\S]{1,2000}?)\r?\n---(?:\r?\n|$)/.exec(withoutBom);
  if (!match) return markdown;
  const header = match[1] ?? '';
  if (!/^trust_origin:\s*['"]?web_untrusted['"]?\s*$/m.test(header)) {
    return markdown;
  }
  return withoutBom.slice(match[0].length).replace(/^(?:[ \t]*\r?\n)+/, '');
}

function allowSafeMarkdownHref(url: string): string {
  const trimmed = url.trim();
  if (/^(?:https?:|mailto:|ds-anchor:|vfs:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return trimmed;
  return '';
}

const TextFilePreviewComponent: React.FC<TextFilePreviewProps> = ({
  content,
  fileName,
  className,
  resourceId,
  sourceRevision,
  focusScopeId,
  isActive = true,
  canCoEdit = true,
  onConvertToNote,
  sourceUrl,
  bibtex,
}) => {
  const { t } = useTranslation(['learningHub']);
  const safeSourceUrl = useMemo(
    () => normalizeHttpSourceUrl(sourceUrl) ?? extractArchivedWebpageFrontmatterSource(content),
    [content, sourceUrl],
  );
  const normalizedBibtex = useMemo(
    () => (typeof bibtex === 'string' && bibtex.trim().length > 0 ? bibtex.trim() : null),
    [bibtex],
  );
  const [bibtexCopied, setBibtexCopied] = useState(false);
  const bibtexTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setBibtexCopied(false);
    return () => {
      if (bibtexTimerRef.current) {
        clearTimeout(bibtexTimerRef.current);
        bibtexTimerRef.current = null;
      }
    };
  }, [normalizedBibtex]);

  const handleOpenSourceUrl = useCallback(() => {
    if (!safeSourceUrl) return;
    if (isWorkbenchHostEnabled()) {
      launchWorkbenchApp({
        typeId: 'browser',
        payload: { url: safeSourceUrl, showContent: true, fromAgent: false },
        reason: 'api',
      });
      return;
    }
    void openUrl(safeSourceUrl);
  }, [safeSourceUrl]);

  const handleCopyBibtex = useCallback(async () => {
    if (!normalizedBibtex) return;
    try {
      await copyTextToClipboard(normalizedBibtex);
      setBibtexCopied(true);
      showGlobalNotification('success', t('learningHub:filePreview.bibtexCopied'));
      if (bibtexTimerRef.current) clearTimeout(bibtexTimerRef.current);
      bibtexTimerRef.current = setTimeout(() => setBibtexCopied(false), 1800);
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [normalizedBibtex, t]);

  const ext = getExtension(fileName);
  const isTabular = ext === 'csv' || ext === 'tsv';
  const isMarkdown = ext === 'md' || ext === 'markdown';
  const actionClass = 'shrink-0 gap-1 px-2 text-xs text-muted-foreground [@media(pointer:coarse)]:min-w-11';
  const webpageLabelClass = isMarkdown ? 'hidden @[52rem]/reader:inline' : undefined;
  const webpageMetaActions = (safeSourceUrl || normalizedBibtex) ? (
    <>
      {safeSourceUrl && (
        <DsButton
          variant="ghost"
          size="sm"
          data-testid="tfp-open-source-url"
          onClick={handleOpenSourceUrl}
          className={actionClass}
          aria-label={t('learningHub:filePreview.openOriginalWebpage')}
          title={safeSourceUrl}
        >
          <Globe size={16} aria-hidden="true" />
          <span className={webpageLabelClass}>{t('learningHub:filePreview.openOriginalWebpage')}</span>
        </DsButton>
      )}
      {normalizedBibtex && (
        <DsButton
          variant="ghost"
          size="sm"
          data-testid="tfp-copy-bibtex"
          onClick={() => void handleCopyBibtex()}
          className={actionClass}
          aria-label={t('learningHub:filePreview.copyBibtex')}
          title={t('learningHub:filePreview.copyBibtexHint')}
        >
          {bibtexCopied ? (
            <Check size={16} className="text-success" aria-hidden="true" />
          ) : (
            <Quotes size={16} aria-hidden="true" />
          )}
          <span className={webpageLabelClass}>
            {bibtexCopied
              ? t('learningHub:filePreview.bibtexCopiedShort')
              : t('learningHub:filePreview.copyBibtex')}
          </span>
        </DsButton>
      )}
    </>
  ) : null;
  const isCodeLike = !isTabular && !isMarkdown && CODE_LIKE_EXTENSIONS.has(ext);

  const csvDelimiter = useMemo(
    () => (isTabular ? detectCsvDelimiter(content, ext) : ','),
    [isTabular, ext, content]
  );

  const parsedCsv = useMemo(
    () => (isTabular ? parseCsv(content, CSV_MAX_RENDER_ROWS, csvDelimiter) : null),
    [isTabular, csvDelimiter, content]
  );

  const targetSessionId = useSelectionTargetSessionId();
  const [sourceView, setSourceView] = useState(false);

  // 共编、撤销和复制都针对完整正文，渲染上限只用于 DOM 展示。
  const originalMarkdown = useMemo(
    () => isMarkdown ? stripArchivedWebpageFrontmatter(content) : '',
    [content, isMarkdown],
  );
  const [coEditMarkdown, setCoEditMarkdown] = useState<string | null>(null);

  // 单行压缩 JSON 自动格式化（已格式化/超大文件保持原样）
  const displayContent = useMemo(() => {
    if (isMarkdown) {
      return coEditMarkdown ?? originalMarkdown;
    }
    if (ext === 'json' && content.length <= TEXT_MAX_RENDER_CHARS && !content.includes('\n')) {
      try {
        return JSON.stringify(JSON.parse(content), null, 2);
      } catch {
        // 非法 JSON：按原文展示
      }
    }
    return content;
  }, [ext, isMarkdown, content, coEditMarkdown, originalMarkdown]);

  const isTextTruncated = displayContent.length > TEXT_MAX_RENDER_CHARS;
  const cappedText = isTextTruncated ? sliceSafe(displayContent, TEXT_MAX_RENDER_CHARS) : displayContent;

  // 渐进渲染（Markdown 不分块：部分内容会破坏语法结构导致布局跳变）
  const isLargeForReveal = parsedCsv
    ? parsedCsv.rows.length > CSV_FIRST_CHUNK_ROWS
    : !isMarkdown && cappedText.length > TEXT_FIRST_CHUNK_CHARS;
  const revealFull = useProgressiveReveal(content, isLargeForReveal);

  const renderText = revealFull ? cappedText : sliceSafe(cappedText, TEXT_FIRST_CHUNK_CHARS);

  // 元信息（行数/字数按截断前的完整内容统计）
  const stats = useMemo(
    () => ({ lines: countLines(displayContent), chars: displayContent.length }),
    [displayContent]
  );

  // 代码高亮：大文本自动降级（不高亮），Markdown/CSV 不走此路径
  const highlightEnabled = isCodeLike && cappedText.length <= HIGHLIGHT_MAX_CHARS;
  const highlightedHtml = usePrismHighlight(renderText, isCodeLike ? ext : null, highlightEnabled);

  // 行号列（gutter 与代码分列渲染；数字用 CSS content 生成，选区/复制永不带行号）
  const gutterRows = useMemo(() => {
    if (!isCodeLike) return null;
    const n = countLines(renderText);
    return Array.from({ length: n }, (_, i) => <div key={i} data-ln={i + 1} />);
  }, [isCodeLike, renderText]);

  // Markdown：按需加载 KaTeX 样式
  useEffect(() => {
    if (isMarkdown) ensureKatexStyles();
  }, [isMarkdown]);

  const coEditManagerRef = useRef<AgentCoEditHistoryManager | null>(null);
  const [hasAgentCoEditBatch, setHasAgentCoEditBatch] = useState(false);
  const [mdCursorPos, setMdCursorPos] = useState(0);

  useLayoutEffect(() => {
    coEditManagerRef.current = isMarkdown ? new AgentCoEditHistoryManager(originalMarkdown) : null;
    setSourceView(false);
    setCoEditMarkdown(null);
    setHasAgentCoEditBatch(false);
  }, [isMarkdown, originalMarkdown, resourceId, fileName]);

  const handleAgentEdits = useCallback(
    (event: Event) => {
      if (!isMarkdown) return;
      const detail = (event as CustomEvent<{
        edits?: readonly AgentMarkdownEdit[];
        fileName?: string;
        resourceId?: string;
      }>).detail;
      if (!detail?.edits || (detail.fileName && detail.fileName !== fileName)) return;
      if (detail.resourceId && detail.resourceId !== resourceId) return;
      const mgr = coEditManagerRef.current;
      if (!mgr) return;
      const applied = mgr.applyAgentEdits(detail.edits);
      if (applied.ok) {
        setCoEditMarkdown(applied.markdown);
        setHasAgentCoEditBatch(mgr.hasAgentBatch());
      }
    },
    [isMarkdown, fileName, resourceId],
  );

  useEventRegistry(
    isMarkdown && canCoEdit
      ? [{ target: 'window', type: 'tfp:agent-markdown-edits', listener: handleAgentEdits }]
      : [],
    [isMarkdown, canCoEdit, handleAgentEdits],
  );

  const handleUndoAgentCoEdit = useCallback(() => {
    const mgr = coEditManagerRef.current;
    if (!mgr) return;
    const undone = mgr.undoLastAgentEdit();
    if (undone.ok) {
      setCoEditMarkdown(undone.markdown === originalMarkdown ? null : undone.markdown);
      setHasAgentCoEditBatch(mgr.hasAgentBatch());
    }
  }, [originalMarkdown]);

  const mdSyntaxVisibility = useMemo(() => {
    if (!isMarkdown) return null;
    const syntaxNodes = scanLightweightSyntaxNodes(cappedText.slice(0, 8000));
    return computeLivePreviewSyntaxVisibility(
      cappedText.slice(0, 8000),
      syntaxNodes,
      [{ from: mdCursorPos, to: mdCursorPos }],
    );
  }, [isMarkdown, cappedText, mdCursorPos]);

  // 代码类：gutter 行号靠 ::before content 生成，样式必须在首帧 paint 前注入
  // （useLayoutEffect），且不依赖 Prism 加载成功——大文件降级不高亮时行号也要可见
  useLayoutEffect(() => {
    if (isCodeLike) ensureSyntaxThemeStyles();
  }, [isCodeLike]);

  // Markdown 链接：语义锚点走 AnchorRegistry 秒级揭示；归档网页内的 HTTP(S) 链接优先在内置 Workbench 浏览器打开
  const handleMarkdownClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target instanceof Element
        ? (event.target.closest('a[href]') as HTMLAnchorElement | null)
        : null;
      const href = target?.getAttribute('href')?.trim();
      if (!target || !href) return;
      event.preventDefault();
      event.stopPropagation();
      if (isSemanticAnchorUri(href)) {
        try {
          void getAppKernel()?.anchors.reveal(href, { splitIfClosed: true, pulse: true });
        } catch {
          // noop
        }
        return;
      }
      if (/^https?:/i.test(href) && safeSourceUrl && isWorkbenchHostEnabled()) {
        launchWorkbenchApp({
          typeId: 'browser',
          payload: { url: href, showContent: true, fromAgent: false },
          reason: 'api',
        });
        return;
      }
      if (/^(https?:|mailto:)/i.test(href)) {
        void openUrl(href);
      }
    },
    [safeSourceUrl],
  );

  // 空文件 / 纯空白：给出明确空状态，避免呈现"看似加载失败"的空白区域
  if (content.trim() === '' && (!parsedCsv || parsedCsv.rows.length === 0)) {
    return (
      <div className={cn('ui-rise-in flex h-full flex-col items-center justify-center gap-2 p-6', className)}>
        <FileText size={28} weight="light" className="text-muted-foreground/50" aria-hidden="true" />
        <p className="text-sm text-muted-foreground">
          {content.length === 0
            ? t('learningHub:filePreview.emptyFile')
            : t('learningHub:filePreview.whitespaceOnly')}
        </p>
      </div>
    );
  }

  const truncationNotice = isTextTruncated ? (
    <div
      className="mb-2 inline-flex max-w-full items-start gap-1.5 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs leading-5 text-warning"
      role="note"
    >
      {t('learningHub:filePreview.textTruncatedDetail', {
        shown: cappedText.length.toLocaleString(),
        total: displayContent.length.toLocaleString(),
      })}
    </div>
  ) : null;

  const textMetaItems = [
    t('learningHub:filePreview.metaLines', { value: stats.lines.toLocaleString() }),
    t('learningHub:filePreview.metaChars', { value: stats.chars.toLocaleString() }),
  ];

  // Markdown 富渲染
  if (isMarkdown) {
    return (
      <div
        className={cn('min-h-full', className)}
        data-md-hidden-ranges={mdSyntaxVisibility?.hiddenRanges.length ?? 0}
      >
        <ReaderToolbar copyText={displayContent} details={textMetaItems.join(' · ')}>
          <DsButton
            variant="ghost"
            size="sm"
            aria-pressed={sourceView}
            onClick={() => setSourceView(previous => !previous)}
            className={cn(actionClass, 'mr-auto font-medium text-foreground')}
          >
            {t(sourceView ? 'learningHub:filePreview.readMarkdown' : 'learningHub:filePreview.viewSource')}
          </DsButton>
          {webpageMetaActions}
          {canCoEdit && hasAgentCoEditBatch && (
            <DsButton
              variant="ghost"
              size="sm"
              data-testid="tfp-undo-agent-coedit"
              onClick={handleUndoAgentCoEdit}
              className={cn(actionClass, 'text-success hover:bg-success/10')}
              title={t('learningHub:textPreview.undoAgentCoedit', '撤销 AI 共编')}
              aria-label={t('learningHub:textPreview.undoAgentCoedit', '撤销 AI 共编')}
            >
              <ArrowCounterClockwise size={16} aria-hidden="true" />
              <span className="hidden @[40rem]/reader:inline">{t('learningHub:textPreview.undoAgentCoedit', '撤销 AI 共编')}</span>
            </DsButton>
          )}
          {onConvertToNote && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => onConvertToNote(
                coEditMarkdown === null
                  ? content
                  : content.slice(0, content.length - originalMarkdown.length) + coEditMarkdown,
              )}
              className={actionClass}
              aria-label={t('learningHub:filePreview.convertToNote')}
              title={t('learningHub:filePreview.convertToNoteHint')}
            >
              <NotePencil size={16} aria-hidden="true" />
              <span className="hidden @[28rem]/reader:inline">{t('learningHub:filePreview.convertToNote')}</span>
            </DsButton>
          )}
        </ReaderToolbar>
        <div
          className="px-4 pb-4"
          onClick={(e) => {
            setMdCursorPos((prev) => (prev === 0 ? 1 : 0));
            handleMarkdownClick(e);
          }}
        >
          {truncationNotice}
          {/* break-words：长 URL / 无空格长词在 375px 视口下不得撑出横向溢出 */}
          {sourceView ? (
            <pre className="m-0 whitespace-pre-wrap break-words py-3 font-mono text-sm leading-6 text-foreground">
              {cappedText}
            </pre>
          ) : (
            <div className="prose prose-sm dark:prose-invert max-w-none break-words">
              <ReactMarkdown
                remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                urlTransform={allowSafeMarkdownHref}
                components={markdownComponents as any}
              >
                {cappedText}
              </ReactMarkdown>
            </div>
          )}
        </div>
      </div>
    );
  }

  // CSV/TSV 表格化
  if (parsedCsv && parsedCsv.rows.length > 0) {
    const totalRows = parsedCsv.rows.length + parsedCsv.hiddenRows;
    const delimiterLabel =
      csvDelimiter === '\t'
        ? t('learningHub:filePreview.delimiterTab')
        : csvDelimiter === ';'
          ? t('learningHub:filePreview.delimiterSemicolon')
          : t('learningHub:filePreview.delimiterComma');

    const viewKey = sourceRevision && resourceId && (focusScopeId || targetSessionId)
      ? 'ds:csv:' + JSON.stringify([focusScopeId, targetSessionId, resourceId, sourceRevision])
      : undefined;
    return (
      <div className={cn('min-h-full pb-4', className)}>
        <CsvTable
          key={viewKey ?? resourceId ?? fileName}
          parsed={parsedCsv}
          revealFull={revealFull}
          fileName={fileName}
          resourceId={resourceId}
          sourceRevision={sourceRevision}
          focusScopeId={focusScopeId}
          isActive={isActive}
          targetSessionId={targetSessionId}
          viewKey={viewKey}
          meta={{
            dimensions: t('learningHub:filePreview.metaTable', {
              rows: totalRows.toLocaleString(),
              cols: parsedCsv.colCount.toLocaleString(),
            }),
            delimiter: delimiterLabel,
            copyText: content,
          }}
        />
      </div>
    );
  }

  // 代码类：行号列 + Prism 高亮（gutter sticky 左侧，长行横向滚动）
  if (isCodeLike) {
    return (
      <div className={cn('min-h-full', className)}>
        <div className="sticky left-0 z-10">
          <FileMetaBar ext={ext} items={textMetaItems} copyText={content} />
          {truncationNotice && <div className="px-4">{truncationNotice}</div>}
        </div>
        <div className="flex w-max min-w-full items-stretch">
          <div
            aria-hidden="true"
            className="tfp-gutter sticky left-0 z-[1] shrink-0 select-none border-r border-border/60 bg-background py-3 pl-4 pr-3 text-right font-mono text-sm leading-6 text-muted-foreground/50"
          >
            {gutterRows}
          </div>
          <pre
            className={cn(
              'm-0 flex-1 whitespace-pre py-3 pl-4 pr-8 font-mono text-sm leading-6 text-foreground',
              highlightedHtml && 'tfp-syntax'
            )}
          >
            {highlightedHtml ? (
              <code dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
            ) : (
              <code>{renderText}</code>
            )}
          </pre>
        </div>
      </div>
    );
  }

  // 默认：等宽换行纯文本
  return (
    <div className={cn('min-h-full', className)}>
      <div className="sticky left-0">
        <FileMetaBar ext={ext} items={textMetaItems} copyText={content}>
          {webpageMetaActions}
        </FileMetaBar>
        {truncationNotice && <div className="px-4">{truncationNotice}</div>}
      </div>
      <pre className="m-0 whitespace-pre-wrap break-words px-4 pb-4 pt-1 font-mono text-sm leading-6 text-foreground">
        {renderText}
      </pre>
    </div>
  );
};

/** memo：父组件（如缩放/字号等上下文变化）重渲染时避免重复解析 CSV/Markdown */
export const TextFilePreview = React.memo(TextFilePreviewComponent);

export default TextFilePreview;
