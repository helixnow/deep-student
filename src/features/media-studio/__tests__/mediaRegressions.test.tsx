import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { findFirstMediaRef } from '@/features/learning-hub/apps/views/media/mediaRefTime';
import { tokenizeTimestampText } from '../mediaCompanionQa';
import { HandoutReaderView } from '@/features/learning-hub/components/HandoutReaderView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      (typeof opts?.defaultValue === 'string' ? opts.defaultValue : key),
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

describe('Media timestamp parsing & Handout inline Markdown regressions', () => {
  it('parses [媒体 @resource:mm:ss] with optional whitespace between 媒体 and @', () => {
    expect(findFirstMediaRef(['请看 [媒体 @file_abc:02:15] 处的讲解'])).toEqual({
      resourceId: 'file_abc',
      seconds: 135,
      label: '02:15',
    });
    expect(findFirstMediaRef(['无空格 [媒体@file_abc:1:02:05] 仍兼容'])).toEqual({
      resourceId: 'file_abc',
      seconds: 3725,
      label: '1:02:05',
    });

    const tokens = tokenizeTimestampText('详见 [媒体 @file_abc:01:30] 的推导');
    expect(tokens.some((t) => t.kind === 'citation' && t.seconds === 90 && t.label === '01:30')).toBe(true);
  });

  it('renders inline **bold**, *italic*, and `code` in HandoutReaderView without leaking raw asterisks', () => {
    const { container } = render(
      <HandoutReaderView
        document={{
          title: '线性代数讲义',
          summary: '核心包含 **特征值** 与 `det(A - λI) = 0`。',
          sections: [
            {
              id: 'sec-1',
              heading: '一、特征值',
              blocks: [
                {
                  type: 'para',
                  text: '若存在非零向量满足 **正交性** 与 *实对称* 条件，可用 `eig(A)` 求解。',
                },
                {
                  type: 'list',
                  ordered: false,
                  items: ['第一点：**规范正交基** 与 `Q^T Q = I`', '第二点：*谱定理* 结论'],
                },
              ],
            },
          ],
        }}
      />,
    );

    expect(container.textContent).not.toContain('**');
    const strongs = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongs).toContain('特征值');
    expect(strongs).toContain('正交性');
    expect(strongs).toContain('规范正交基');

    const ems = Array.from(container.querySelectorAll('em')).map((el) => el.textContent);
    expect(ems).toContain('实对称');
    expect(ems).toContain('谱定理');

    const codes = Array.from(container.querySelectorAll('code')).map((el) => el.textContent);
    expect(codes).toContain('det(A - λI) = 0');
    expect(codes).toContain('eig(A)');
    expect(codes).toContain('Q^T Q = I');
  });
});
