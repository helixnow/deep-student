import { createElement } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActivityTimeline } from '../ActivityTimeline';
import type { Block } from '../../core/types/block';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../renderers', () => ({
  StreamingMarkdownRenderer: ({ content }: { content: string }) => createElement('div', null, content),
}));

describe('tool duration display source', () => {
  const activityTimelineSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/components/ActivityTimeline/ActivityTimeline.tsx'),
    'utf-8'
  );
  const noteToolPreviewSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/components/ActivityTimeline/NoteToolPreview.tsx'),
    'utf-8'
  );
  const mcpToolSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/plugins/blocks/mcpTool.tsx'),
    'utf-8'
  );

  it('keeps tool status copy separate from duration in the activity timeline', () => {
    expect(activityTimelineSource).toContain('activity-timeline-tool-name shrink-0');
    expect(activityTimelineSource).not.toContain("t('timeline.tool.completed', { ms: durationMs, ns: 'chatV2' })");
    expect(activityTimelineSource).toContain('formatToolDurationShort(durationMs)');
  });

  it.each([
    { toolName: 'builtin-chatanki_list_templates', label: 'cardTemplates', status: 'success', ms: 1250, duration: '1.3s' },
    { toolName: 'builtin-chatanki_start', label: 'createCards', status: 'started', ms: 62000, duration: '1m 2s' },
  ])('renders $status and a separate duration for $toolName', ({ toolName, label, status, ms, duration }) => {
    const block: Block = {
      id: 'query', messageId: 'm1', type: 'mcp_tool', status: 'success', content: '',
      toolName, toolInput: { deckName: '概率复习' }, toolOutput: { result: { status } },
      startedAt: 1000, endedAt: 1000 + ms,
    };
    render(createElement(ActivityTimeline, { blocks: [block] }));
    const button = screen.getByRole('button', { name: new RegExp('timeline.tool.' + label) });
    const row = within(button);
    expect(row.getByText('timeline.tool.' + status)).toHaveClass('activity-timeline-status');
    expect(row.getByText(duration)).toHaveClass('activity-timeline-status');
    if (status === 'started') expect(row.queryByText('timeline.tool.success')).toBeNull();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(row.getByText(duration)).toBeInTheDocument();
  });

  it('keeps note tool status copy separate from duration', () => {
    expect(noteToolPreviewSource).toContain("text: t('timeline.noteTool.completed')");
    expect(noteToolPreviewSource).not.toContain("text: t('timeline.noteTool.completed', { ms })");
    expect(noteToolPreviewSource).toContain('formatToolDurationShort(durationMs)');
  });

  it('uses the shared duration formatter in the tool card header', () => {
    expect(mcpToolSource).toContain('formatToolDurationShort(duration)');
    expect(mcpToolSource).not.toContain("(duration / 1000).toFixed(2)}s");
  });
});
