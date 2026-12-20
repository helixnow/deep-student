import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import zhNotes from '@/locales/zh-CN/notes.json';
import enNotes from '@/locales/en-US/notes.json';

const mocks = vi.hoisted(() => ({
  showGlobalNotification: vi.fn(),
  readNoteMarkdown: vi.fn(),
  dstuGet: vi.fn(),
  loadKatexSandboxCss: vi.fn(async () => '.katex { font-family: KaTeX_Main; }'),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => mocks.showGlobalNotification(...args),
}));

vi.mock('@/components/anki/utils/katexSandboxCss', () => ({
  loadKatexSandboxCss: () => mocks.loadKatexSandboxCss(),
}));

vi.mock('@/dstu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/dstu')>();
  return {
    ...actual,
    dstu: {
      ...actual.dstu,
      get: (...args: unknown[]) => mocks.dstuGet(...args),
    },
  };
});

vi.mock('../noteDocxExport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../noteDocxExport')>();
  return {
    ...actual,
    readNoteMarkdown: (...args: unknown[]) => mocks.readNoteMarkdown(...args),
  };
});

vi.mock('@/features/chat', () => {
  const MockMarkdownRenderer = ({ content }: { content: string }) => {
    const parts = content.split(/\n---\n/);
    return (
      <div className="markdown-content" data-testid="mock-markdown-renderer">
        {parts.map((part, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <hr />}
            <p>{part}</p>
          </React.Fragment>
        ))}
      </div>
    );
  };
  return {
    MarkdownRenderer: MockMarkdownRenderer,
    loadMarkdownRenderer: async () => MockMarkdownRenderer,
  };
});

import i18n from '@/i18n';
import {
  PRINT_FONT_SIZE_PRESETS,
  PRINT_MARGIN_PRESETS,
  buildNotePrintDocumentHtml,
  estimateA4PageCount,
  getA4PrintableHeightPx,
  prepareNoteMarkdownForPrint,
  printNoteHtmlDocument,
} from '../notePrintExport';
import { NotePrintPreviewDialog } from '../components/NotePrintPreviewDialog';
import { NotesPageActionsMenu, type NotesPageActionsMenuProps } from '../components/NotesPageActionsMenu';

function makePageMenuProps(overrides: Partial<NotesPageActionsMenuProps> = {}): NotesPageActionsMenuProps {
  return {
    noteId: 'note-print-1',
    noteTitle: '高等数学期末急救单',
    readOnly: false,
    effectiveReadOnly: false,
    editorReady: true,
    hasMobileResourceMenu: false,
    isTouchEditingSurface: false,
    templateMenuOpen: false,
    templatePanelId: 'tpl-panel',
    onToggleTemplateMenu: vi.fn(),
    generatingCards: false,
    onGenerateCards: vi.fn(),
    generatingMindmap: false,
    onGenerateMindmap: vi.fn(),
    syncingHandout: false,
    onSyncHandoutToMindmap: vi.fn(),
    onOpenHistory: vi.fn(),
    isFindReplaceOpen: false,
    onToggleFindReplace: vi.fn(),
    focusMode: false,
    onToggleFocusMode: vi.fn(),
    hostBusy: false,
    onMaterializeFullDocument: vi.fn(),
    ...overrides,
  };
}

beforeAll(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readNoteMarkdown.mockResolvedValue('第一页题目\n---\n第二页答案');
  mocks.dstuGet.mockResolvedValue({
    ok: true,
    value: { id: 'note-print-1', name: '高等数学期末急救单' },
  });
});

afterEach(() => {
  cleanup();
  document.querySelectorAll('iframe[data-note-print-frame="true"]').forEach((el) => el.remove());
});

describe('notePrintExport pure helpers', () => {
  it('builds self-contained A4 print HTML with @page margins, print break protection, KaTeX CSS, and <hr> page break rule', () => {
    const htmlWithBreak = buildNotePrintDocumentHtml({
      title: '考前两页急救 <A&B>',
      bodyHtml: '<h1>考前两页急救</h1><p>公式</p><hr><p>答案</p>',
      marginMm: PRINT_MARGIN_PRESETS.cram.marginMm,
      fontSizePt: PRINT_FONT_SIZE_PRESETS.sm.fontSizePt,
      lineHeight: PRINT_FONT_SIZE_PRESETS.sm.lineHeight,
      hrAsPageBreak: true,
      katexCss: '.katex { display: inline-block; }',
    });

    expect(htmlWithBreak).toContain('<title>考前两页急救 &lt;A&amp;B&gt;</title>');
    expect(htmlWithBreak).toContain('size: A4 portrait;');
    expect(htmlWithBreak).toContain('margin: 10mm;');
    expect(htmlWithBreak).toContain('font-size: 9.5pt;');
    expect(htmlWithBreak).toContain('break-after: avoid;');
    expect(htmlWithBreak).toContain('table, pre, blockquote, figure, img, .katex-display, .math-scroll-wrapper');
    expect(htmlWithBreak).toContain('break-inside: avoid;');
    expect(htmlWithBreak).toContain('break-after: page;');
    expect(htmlWithBreak).toContain('page-break-after: always;');
    expect(htmlWithBreak).toContain('.katex { display: inline-block; }');

    const htmlWithoutBreak = buildNotePrintDocumentHtml({
      title: '普通讲义',
      bodyHtml: '<p>正文</p><hr><p>续段</p>',
      marginMm: PRINT_MARGIN_PRESETS.standard.marginMm,
      fontSizePt: PRINT_FONT_SIZE_PRESETS.md.fontSizePt,
      hrAsPageBreak: false,
    });

    expect(htmlWithoutBreak).toContain('margin: 18mm;');
    expect(htmlWithoutBreak).toContain('font-size: 10.5pt;');
    expect(htmlWithoutBreak).not.toContain('break-after: page;');
    expect(htmlWithoutBreak).not.toContain('page-break-after: always;');
  });

  it('estimates A4 page counts accurately across margins and manual <hr> section breaks', () => {
    const standardPageHeight = getA4PrintableHeightPx(18);
    const cramPageHeight = getA4PrintableHeightPx(10);
    expect(cramPageHeight).toBeGreaterThan(standardPageHeight);

    expect(estimateA4PageCount({ contentHeightPx: 0, marginMm: 18 })).toBe(1);
    expect(estimateA4PageCount({ contentHeightPx: standardPageHeight * 0.8, marginMm: 18 })).toBe(1);
    expect(estimateA4PageCount({ contentHeightPx: standardPageHeight * 1.4, marginMm: 18 })).toBe(2);

    // Content that barely overflows 2 standard pages fits into 2 cram pages
    const borderlineHeight = standardPageHeight * 2.05;
    expect(estimateA4PageCount({ contentHeightPx: borderlineHeight, marginMm: 18 })).toBe(3);
    expect(estimateA4PageCount({ contentHeightPx: borderlineHeight, marginMm: 10 })).toBe(2);

    // Two short sections separated by a manual <hr> break occupy 2 separate A4 pages
    expect(
      estimateA4PageCount({
        contentHeightPx: standardPageHeight * 0.6,
        marginMm: 18,
        sectionHeightsPx: [standardPageHeight * 0.3, standardPageHeight * 0.3],
      }),
    ).toBe(2);
  });

  it('prepares note markdown by stripping YAML front matter, cleaning media anchors, and deduplicating matching H1', () => {
    const raw = `---\ntags: [exam]\n---\n\n# 高等数学期末急救单\n\n重点 [媒体@vid_99:12:34] 回顾。`;
    expect(prepareNoteMarkdownForPrint(raw, '高等数学期末急救单')).toBe('重点 [12:34] 回顾。');
    expect(prepareNoteMarkdownForPrint('# 不同标题\n\n正文', '高等数学期末急救单')).toBe('# 不同标题\n\n正文');
  });

  it('sanitizes lone trailing backslashes before closing math delimiters without breaking valid LaTeX commands or code', () => {
    const raw = [
      '当 $m\\in(1,+\\infty)\\$ 且 $Q_{R}=0.8\\,\\mathrm{J}\\$ 以及 $Q_{R}=0.8\\,\\mathrm{J}\\ $ 时成立。',
      '合法公式：$a \\\\ b$、$x \\\\$、$\\{a\\}$、$\\|v\\|$ 与价格 \\$5。',
      '行内代码 `$m\\in(1,+\\infty)\\$` 保持原样。',
      '```tex',
      '$Q_{R}=0.8\\,\\mathrm{J}\\$',
      '```',
    ].join('\n');

    const prepared = prepareNoteMarkdownForPrint(raw);
    expect(prepared).toBe([
      '当 $m\\in(1,+\\infty)$ 且 $Q_{R}=0.8\\,\\mathrm{J}$ 以及 $Q_{R}=0.8\\,\\mathrm{J}$ 时成立。',
      '合法公式：$a \\\\ b$、$x \\\\$、$\\{a\\}$、$\\|v\\|$ 与价格 \\$5。',
      '行内代码 `$m\\in(1,+\\infty)\\$` 保持原样。',
      '```tex',
      '$Q_{R}=0.8\\,\\mathrm{J}\\$',
      '```',
    ].join('\n'));
  });

  it('prints via a hidden same-origin iframe and removes the iframe after afterprint', async () => {
    const originalCreateElement = document.createElement.bind(document);
    const printSpy = vi.fn();
    const focusSpy = vi.fn();
    let afterPrintHandler: (() => void) | null = null;

    const createSpy = vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = originalCreateElement(tagName);
      if (tagName.toLowerCase() === 'iframe') {
        const fakeDoc = {
          open: vi.fn(),
          write: vi.fn(),
          close: vi.fn(),
          querySelectorAll: vi.fn(() => []),
          fonts: { ready: Promise.resolve() },
        };
        const fakeWindow = {
          document: fakeDoc,
          focus: focusSpy,
          print: printSpy,
          addEventListener: vi.fn((event: string, cb: () => void) => {
            if (event === 'afterprint') afterPrintHandler = cb;
          }),
        };
        Object.defineProperty(el, 'contentWindow', {
          configurable: true,
          value: fakeWindow,
        });
      }
      return el;
    }) as typeof document.createElement);

    try {
      const html = buildNotePrintDocumentHtml({
        title: '测试打印',
        bodyHtml: '<p>正文</p>',
        marginMm: 18,
        fontSizePt: 10.5,
        hrAsPageBreak: true,
      });
      const ok = await printNoteHtmlDocument(html);
      expect(ok).toBe(true);
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(printSpy).toHaveBeenCalledTimes(1);
      expect(document.querySelectorAll('iframe[data-note-print-frame="true"]')).toHaveLength(1);

      expect(afterPrintHandler).not.toBeNull();
      afterPrintHandler!();
      expect(document.querySelectorAll('iframe[data-note-print-frame="true"]')).toHaveLength(0);
    } finally {
      createSpy.mockRestore();
    }
  });
});

describe('NotesPageActionsMenu PDF / Print Preview entry & NotePrintPreviewDialog', () => {
  it('has complete bilingual zh-CN and en-US keys for print preview', () => {
    expect(zhNotes.chrome.export_pdf_print).toBeTruthy();
    expect(enNotes.chrome.export_pdf_print).toBeTruthy();
    expect(Object.keys(zhNotes.printPreview).sort()).toEqual(Object.keys(enNotes.printPreview).sort());
  });

  it('renders Export PDF / Print Preview as the first item in the Export group and invokes onOpenPrintPreview', () => {
    const onOpenPrintPreview = vi.fn();
    render(<NotesPageActionsMenu {...makePageMenuProps({ onOpenPrintPreview })} />);

    const exportLabel = screen.getByText(i18n.t('notes:chrome.export'));
    const firstExportAction = exportLabel.nextElementSibling as HTMLButtonElement | null;
    expect(firstExportAction?.tagName).toBe('BUTTON');
    expect(firstExportAction?.textContent).toContain(zhNotes.chrome.export_pdf_print);
    expect(firstExportAction).toBeEnabled();

    fireEvent.click(firstExportAction!);
    expect(onOpenPrintPreview).toHaveBeenCalledTimes(1);
  });

  it('opens NotePrintPreviewDialog with margin/font presets, default-on <hr> page break toggle, and live page count', async () => {
    render(
      <NotePrintPreviewDialog
        open
        onOpenChange={vi.fn()}
        noteId="note-print-1"
        noteTitle="高等数学期末急救单"
        initialMarkdown={'第一页题目\n---\n第二页答案'}
      />,
    );

    expect(await screen.findByText(zhNotes.printPreview.title)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: zhNotes.printPreview.margin_standard })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: zhNotes.printPreview.margin_compact })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: zhNotes.printPreview.margin_cram })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: zhNotes.printPreview.font_sm })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: zhNotes.printPreview.font_md })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: zhNotes.printPreview.font_lg })).toBeInTheDocument();

    const hrToggle = screen.getByRole('checkbox', { name: zhNotes.printPreview.hr_page_break });
    expect(hrToggle).toBeChecked();

    const paper = await screen.findByTestId('note-print-paper');
    expect(paper).toHaveAttribute('data-hr-page-break', 'true');
    expect(paper).toHaveStyle({ width: '210mm', padding: '18mm' });

    // Switch to 2-Page Cram margin and Small font, toggle <hr> page breaks off
    fireEvent.click(screen.getByRole('button', { name: zhNotes.printPreview.margin_cram }));
    expect(screen.getByRole('button', { name: zhNotes.printPreview.margin_cram })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: zhNotes.printPreview.font_sm }));
    expect(screen.getByRole('button', { name: zhNotes.printPreview.font_sm })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(hrToggle);
    expect(hrToggle).not.toBeChecked();
    expect(paper).toHaveAttribute('data-hr-page-break', 'false');
    expect(paper).toHaveStyle({ width: '210mm', padding: '10mm' });

    await waitFor(() => {
      expect(screen.getByTestId('note-print-estimated-pages').textContent).toMatch(/预计约\s+\d+\s+页 A4/);
    });
  });
});
