import { describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import qbank from '../index.ts';
import { escapeCsvCell, formatOptions } from '../src/csv-export.ts';

describe('question_export_service.rs', () => {
  it('test_escape_csv_cell', () => {
    expect(escapeCsvCell('hello')).toBe('hello');
    expect(escapeCsvCell('hello,world')).toBe('"hello,world"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"');
  });

  it('test_escape_csv_formula_injection', () => {
    expect(escapeCsvCell('=1+2')).toBe('"\t=1+2"');
    expect(escapeCsvCell('+1+2')).toBe('"\t+1+2"');
    expect(escapeCsvCell('-1+2')).toBe('"\t-1+2"');
    expect(escapeCsvCell('@SUM(A1)')).toBe('"\t@SUM(A1)"');
    expect(escapeCsvCell('＝CMD')).toBe('"\t＝CMD"');
    expect(escapeCsvCell('normal text')).toBe('normal text');
    expect(escapeCsvCell('100')).toBe('100');
  });

  it('test_format_options', () => {
    expect(formatOptions([{ key: 'A', content: '选项A' }, { key: 'B', content: '选项B' }]))
      .toBe('A. 选项A; B. 选项B');
  });

  it('get_csv_exportable_fields preserves Rust tuple order and loads in the Host', async () => {
    const host = await createTestHost({
      plugins: [qbank],
      provide: { storage: {}, paths: { deviceId: async () => 'qbank-test-device' } },
    });
    try {
      expect(await host.invoke('get_csv_exportable_fields')).toEqual([
        ['content', '题干内容'], ['question_type', '题目类型'], ['options', '选项'],
        ['answer', '答案'], ['explanation', '解析'], ['difficulty', '难度'], ['tags', '标签'],
        ['images', '关联图片'], ['question_label', '题号'], ['user_answer', '用户答案'],
        ['is_correct', '是否正确'], ['attempt_count', '答题次数'], ['correct_count', '正确次数'],
        ['status', '学习状态'], ['is_favorite', '收藏'], ['user_note', '笔记'],
        ['created_at', '创建时间'], ['updated_at', '更新时间'],
      ]);
    } finally {
      await host.dispose();
    }
  });

  it('omits answer and source role images from CSV images column when answer field is excluded', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { exportCsv } = await import('../src/csv-export.ts');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-qbank-csv-'));
    try {
      const noAnsPath = path.join(tmpDir, 'no-ans.csv');
      const withAnsPath = path.join(tmpDir, 'with-ans.csv');
      const mockHost = {
        db: {} as any,
        platform: process.platform,
        log: { info: () => {}, warn: () => {} },
        questions: {
          listQuestions: () => ({
            total: 1,
            page: 1,
            page_size: 200,
            has_more: false,
            questions: [{
              id: 'q1',
              exam_id: 'ex1',
              content: '求导数',
              question_type: 'calculation',
              options: null,
              answer: '2x',
              explanation: null,
              difficulty: 'easy',
              tags: [],
              images: [
                { id: 'img_q', name: 'stem.png', mime: 'image/png', hash: 'h1', role: 'question' },
                { id: 'img_a', name: 'solution.png', mime: 'image/png', hash: 'h2', role: 'Answer' },
                { id: 'img_s', name: 'key.png', mime: 'image/png', hash: 'h3', role: 'source' },
              ],
              question_label: '1',
              user_answer: null,
              is_correct: null,
              attempt_count: 0,
              correct_count: 0,
              status: 'new',
              is_favorite: false,
              user_note: null,
              created_at: '2026-12-05T00:00:00Z',
              updated_at: '2026-12-05T00:00:00Z',
            }],
          }),
        } as any,
      };
      exportCsv(mockHost, {
        exam_id: 'ex1',
        file_path: noAnsPath,
        fields: ['content', 'images'],
        filters: {},
        include_answers: false,
        encoding: 'utf8',
      });
      const noAnsText = fs.readFileSync(noAnsPath, 'utf8');
      expect(noAnsText).toContain('stem.png');
      expect(noAnsText).not.toContain('solution.png');
      expect(noAnsText).not.toContain('key.png');

      exportCsv(mockHost, {
        exam_id: 'ex1',
        file_path: withAnsPath,
        fields: ['content', 'answer', 'images'],
        filters: {},
        include_answers: false,
        encoding: 'utf8',
      });
      const withAnsText = fs.readFileSync(withAnsPath, 'utf8');
      expect(withAnsText).toContain('solution.png');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
