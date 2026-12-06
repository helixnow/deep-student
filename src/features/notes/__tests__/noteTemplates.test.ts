import { describe, expect, it, vi } from 'vitest';
import {
  applyNoteTemplate,
  applyPreviewedNoteTemplate,
  containsColumnsMarkdown,
  flattenColumnsMarkdown,
  getNoteTemplateById,
  getNoteTemplates,
  renderNoteTemplate,
  replaceWithNoteTemplate,
} from '../noteTemplates';
import {
  addLocalCalendarDays,
  compareInferredNotePropValues,
  extractUserCustomProps,
  inferNotePropValue,
} from '../noteLearningProps';
import { noteFormatRepository } from '../../../../host/plugins/notes/repository/format';

describe('note templates', () => {
  it('provides the full template library including daily-study and two-column cornell', () => {
    const templates = getNoteTemplates('zh-CN');
    expect(templates.map((item) => item.id)).toEqual([
      'lecture',
      'mistake',
      'exam',
      'daily-study',
      'meeting',
      'reading',
      'weekly',
      'cornell',
      'literature',
    ]);
    expect(templates.every((item) => item.markdown.includes('## '))).toBe(true);
    expect(templates.every((item) => item.summary.length > 0)).toBe(true);
    expect(templates[0].markdown).toContain('本节目标');
    expect(templates[1].markdown).toContain('错因');
    expect(getNoteTemplateById('daily-study', 'zh-CN')?.markdown).toContain('今日重点');
    expect(templates.find((item) => item.id === 'meeting')?.markdown).toContain('行动项');
    expect(templates.find((item) => item.id === 'literature')?.markdown).toContain('研究问题');

    const cornell = getNoteTemplateById('cornell', 'zh-CN')!;
    expect(cornell.markdown).toContain(':::ds-columns{version=1 layout=cornell}');
    expect(cornell.markdown).toContain(':::column');
    expect(cornell.markdown).toContain('## 线索（Cues）');
    expect(cornell.markdown).toContain('## 笔记（Notes）');
    expect(cornell.markdown).toContain('## 总结（Summary）');
  });

  it('validates rendered Cornell templates against host format detection without format gate errors', () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const cornell = getNoteTemplateById('cornell', locale)!;
      const rendered = renderNoteTemplate(cornell.markdown, {
        date: '2026-12-07',
        locale,
      });
      const detected = noteFormatRepository.detect('note_cornell_check', rendered);
      expect(detected.content_format).toBe('markdown-legacy');
      expect(detected.format_version).toBe(1);
      expect(detected.serializer_version).toBe('markdown-v1+ds-columns-v1');
      expect(() => noteFormatRepository.ensureSupported(detected)).not.toThrow();
    }
  });

  it('keeps title/time variables inside templates', () => {
    const templates = getNoteTemplates('zh-CN');
    const meeting = templates.find((item) => item.id === 'meeting');
    expect(meeting?.markdown).toContain('{{title}}');
    expect(meeting?.markdown).toContain('{{time}}');
    const reading = templates.find((item) => item.id === 'reading');
    expect(reading?.markdown).toContain('{{title}}');
    const daily = templates.find((item) => item.id === 'daily-study');
    expect(daily?.markdown).toContain('{{title}}');
    expect(daily?.markdown).toContain('{{date}}');
  });

  it('returns localized English markdown bodies with zero CJK leakage', () => {
    const templates = getNoteTemplates('en-US');
    expect(templates.map((item) => item.id)).toEqual(
      getNoteTemplates('zh-CN').map((item) => item.id),
    );
    expect(templates[0].markdown).toContain('Learning goals');
    expect(templates[1].markdown).toContain('Root cause');
    expect(templates[2].markdown).toContain('High-frequency topics');
    expect(getNoteTemplateById('daily-study', 'en-US')?.markdown).toContain('Focus today');
    expect(getNoteTemplateById('cornell', 'en-US')?.markdown).toContain(':::ds-columns{version=1 layout=cornell}');
    expect(templates.every((item) => !/[\u4e00-\u9fff]/u.test(item.markdown))).toBe(true);
    expect(templates.every((item) => !/[\u4e00-\u9fff]/u.test(item.summary))).toBe(true);
  });

  it('degrades ds-columns cleanly when applied onto an unupgraded legacy note host', async () => {
    const cornell = renderNoteTemplate(getNoteTemplateById('cornell', 'zh-CN')!.markdown, {
      date: '2026-12-07',
    });
    expect(containsColumnsMarkdown(cornell)).toBe(true);
    const flattened = flattenColumnsMarkdown(cornell);
    expect(containsColumnsMarkdown(flattened)).toBe(false);
    expect(flattened).toContain('## 线索（Cues）');
    expect(flattened).toContain('## 笔记（Notes）');
    expect(flattened).toContain('## 总结（Summary）');

    const baseline = { noteId: 'legacy_note', revision: 1, markdown: '' };
    const replaceDocument = vi
      .fn()
      .mockRejectedValueOnce(new Error('not_applied'))
      .mockResolvedValueOnce(true);

    await applyPreviewedNoteTemplate(
      { getDocument: () => baseline, replaceDocument },
      baseline,
      cornell,
      'append',
    );
    expect(replaceDocument).toHaveBeenCalledTimes(2);
    expect(replaceDocument.mock.calls[0][0]).toContain(':::ds-columns{version=1 layout=cornell}');
    expect(replaceDocument.mock.calls[1][0]).not.toContain(':::ds-columns');
    expect(replaceDocument.mock.calls[1][0]).toContain('## 线索（Cues）');

    const replaceLegacy = vi.fn().mockResolvedValue(true);
    await replaceWithNoteTemplate(
      {
        getDocument: () => baseline,
        replaceDocument: replaceLegacy,
        ensureColumnsCapability: async () => false,
      },
      baseline,
      cornell,
    );
    expect(replaceLegacy).toHaveBeenCalledTimes(1);
    expect(replaceLegacy.mock.calls[0][0]).not.toContain(':::ds-columns');
  });

  it('fills an empty note without adding unrelated metadata', () => {
    expect(applyNoteTemplate('  ', '## Goal\n')).toBe('## Goal\n');
  });

  it('appends to a non-empty note instead of overwriting it', () => {
    expect(applyNoteTemplate('# Existing\n', '## Goal\n')).toBe('# Existing\n\n---\n\n## Goal\n');
  });

  it('preserves semantic whitespace in existing Markdown', () => {
    const current = '    indented code\nline with hard break  \n';
    const result = applyNoteTemplate(current, '## Goal');
    expect(result.startsWith(current)).toBe(true);
    expect(result).toContain('line with hard break  \n\n---\n');
  });

  it('substitutes {{date}}, {{time}} and {{title}} template variables', () => {
    const rendered = renderNoteTemplate('# {{title}}\n> {{date}} {{time}}', {
      date: '2026-07-19',
      time: '16:30',
      title: 'Physics',
    });
    expect(rendered).toBe('# Physics\n> 2026-07-19 16:30');
  });

  it('never leaves raw placeholders when variables are omitted', () => {
    const result = applyNoteTemplate('', '## Recap\n\n> {{date}} {{time}}{{title}}', {
      now: new Date(2026, 6, 19, 8, 5),
      locale: 'en-US',
    });
    expect(result).not.toMatch(/\{\{\s*(date|time|title)\s*\}\}/);
    expect(result.startsWith('## Recap')).toBe(true);
  });

  it('does not substitute variables inside the existing note body', () => {
    const current = 'keep my literal {{date}} text\n';
    const result = applyNoteTemplate(current, '## Goal {{date}}', { date: '2026-07-19' });
    expect(result.startsWith(current)).toBe(true);
    expect(result).toContain('## Goal 2026-07-19');
  });

  it('bundled templates stamp the current date on apply', () => {
    const [lecture] = getNoteTemplates('zh-CN');
    const result = applyNoteTemplate('', lecture.markdown, { date: '2026年7月19日' });
    expect(result.startsWith('> 2026年7月19日')).toBe(true);
  });
});

describe('empty task items in templates', () => {
  it('renders blank to-dos as real GFM task items (not literal "[ ]" text)', async () => {
    const { unified } = await import('unified');
    const remarkParse = (await import('remark-parse')).default;
    const remarkGfm = (await import('remark-gfm')).default;
    const { normalizeEmptyTaskItems } = await import('../noteTemplates');
    const rendered = renderNoteTemplate('## 易错清单\n\n- [ ] \n  - [x]\n- [ ] 已有内容\n');
    expect(rendered).toBe('## 易错清单\n\n- [ ] <br />\n  - [x] <br />\n- [ ] 已有内容\n');
    const tree = unified().use(remarkParse).use(remarkGfm).parse(normalizeEmptyTaskItems('- [ ] \n')) as {
      children: Array<{ children: Array<{ checked: boolean | null }> }>;
    };
    expect(tree.children[0].children[0].checked).toBe(false);
  });
});

describe('custom property scalar inference for course base sorting', () => {
  it('infers numbers, calendar dates, booleans, strings, and empty values accurately', () => {
    expect(inferNotePropValue('92.5')).toEqual({ kind: 'number', value: 92.5, raw: '92.5' });
    expect(inferNotePropValue('-10')).toEqual({ kind: 'number', value: -10, raw: '-10' });
    expect(inferNotePropValue('01')).toEqual({ kind: 'string', value: '01', raw: '01' });
    expect(inferNotePropValue('2026-12-07')).toEqual({
      kind: 'date',
      value: '2026-12-07',
      raw: '2026-12-07',
    });
    expect(inferNotePropValue('TRUE')).toEqual({ kind: 'boolean', value: true, raw: 'TRUE' });
    expect(inferNotePropValue('   ')).toEqual({ kind: 'empty', raw: '' });

    const values = ['', '100', '9', '25.5'];
    expect([...values].sort((a, b) => compareInferredNotePropValues(a, b, { direction: 'asc' }))).toEqual([
      '9',
      '25.5',
      '100',
      '',
    ]);
    expect([...values].sort((a, b) => compareInferredNotePropValues(a, b, { direction: 'desc' }))).toEqual([
      '100',
      '25.5',
      '9',
      '',
    ]);

    expect(addLocalCalendarDays(new Date(2026, 1, 28, 23, 30), 1)).toBe('2026-03-01');
    expect(
      extractUserCustomProps({
        _daily_date: '2026-12-07',
        study_course: '高数',
        difficulty: '4',
        exam_weight: '0.35',
      }),
    ).toEqual({
      difficulty: '4',
      exam_weight: '0.35',
    });
  });
});
