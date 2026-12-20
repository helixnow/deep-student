import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { ActivityTimeline } from '@/features/chat/components/ActivityTimeline';
import type { Block } from '@/features/chat/core/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const translations: Record<string, string> = {
        'timeline.tool.preparing': 'Preparing...',
        'timeline.tool.pending': 'Pending',
        'timeline.tool.running': 'Running...',
        'timeline.tool.success': 'Completed',
        'timeline.tool.completed': `Completed${typeof params?.ms === 'number' ? ` in ${params.ms}ms` : ''}`,
        'timeline.tool.failed': 'Failed',
        'timeline.tool.input': 'Input Parameters',
        'timeline.tool.output': 'Output Result',
        'timeline.tool.noOutput': 'No output',
        'timeline.tool.contentLabel': 'Tool details',
        'timeline.tool.moreParams': `More ${params?.count ?? 0} params`,
        'timeline.tool.arrayResult': `Array (${params?.count ?? 0})`,
        'timeline.tool.objectResult': 'Object result',
        'timeline.tool.emptyResult': 'Empty result',
        'timeline.tool.itemsResult': `${params?.count ?? 0} results`,
        'timeline.tool.moreItems': `More ${params?.count ?? 0} items`,
        'timeline.tool.loadedSkills': 'Loaded skills',
        'timeline.tool.loadedTools': 'Loaded tools',
        'timeline.tool.studyTools': 'Study tools',
        'timeline.tool.skillsReady': 'Ready',
        'timeline.tool.skillsPartial': 'Partly ready',
        'timeline.tool.skillsMissing': 'Not found',
        'timeline.tool.skillsRejected': 'Not allowed',
        'timeline.tool.technicalDetails': 'Technical details',
        'skills:builtinNames.canvas-note': 'Smart Notes',
        'skills:builtinNames.deep-student': 'Deep Student',
        'skills:builtinNames.knowledge-retrieval': 'Knowledge Retrieval',
        'skills:builtinNames.vfs-memory': 'Memory Management',
        'skills:builtinNames.chatanki': 'ChatAnki',
      };
      return translations[key] || key;
    },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/features/chat/utils/toolDisplayName', () => ({
  getReadableToolName: (name: string) => name,
  getExternalToolProviderName: () => undefined,
}));

function createToolBlock(overrides?: Partial<Block>): Block {
  return {
    id: 'tool-1',
    type: 'mcp_tool',
    status: 'success',
    messageId: 'msg-1',
    toolName: 'load_skills',
    toolInput: { skills: ['deep-student'] },
    toolOutput: {
      status: 'success',
      loaded_skill_ids: ['canvas-note', 'deep-student', 'knowledge-retrieval'],
      loaded_tool_names: ['builtin-note_create', 'builtin-memory_search'],
      message: 'Skills loaded successfully.',
    },
    startedAt: Date.now(),
    endedAt: Date.now() + 10,
    ...overrides,
  };
}

function openSummary() {
  fireEvent.click(screen.getByRole('button', { name: /Study tools/i }));
}

function openTechnicalDetails() {
  const toggle = screen.getByRole('button', { name: 'Technical details' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  return screen.getByRole('region', { name: 'Technical details' });
}

describe('ActivityTimeline load_skills summary', () => {
  it('keeps legacy skills readable and preserves the complete protocol behind an explicit disclosure', () => {
    render(<ActivityTimeline blocks={[createToolBlock()]} />);
    expect(screen.getByText('Ready')).toBeInTheDocument();
    openSummary();
    for (const name of ['Smart Notes', 'Deep Student', 'Knowledge Retrieval']) {
      expect(screen.getByText(name)).toBeInTheDocument();
    }
    expect(screen.queryByText(/builtin-|load_skills|canvas-note|Skills loaded successfully/)).not.toBeInTheDocument();
    const details = openTechnicalDetails();
    for (const text of ['load_skills', 'canvas-note', 'deep-student', 'knowledge-retrieval', 'builtin-note_create', 'Skills loaded successfully.']) {
      expect(details).toHaveTextContent(text);
    }
  });

  it('separates the current request from earlier skills, including an already-loaded skill', () => {
    render(<ActivityTimeline blocks={[createToolBlock({
      toolName: 'builtin-load_skills',
      toolInput: { skills: ['vfs-memory'] },
      toolOutput: { result: {
        status: 'success', loaded_skill_ids: ['canvas-note', 'vfs-memory'],
        newly_loaded_skill_ids: [], already_loaded_skill_ids: ['vfs-memory'],
        loaded_tool_names: ['builtin-memory_delete', 'builtin-memory_search'],
        message: 'Skills already loaded.',
      } },
    })]} />);
    expect(screen.getByText('Ready')).toBeInTheDocument();
    openSummary();
    expect(screen.getByText('Memory Management')).toBeInTheDocument();
    expect(screen.queryByText(/Smart Notes|canvas-note|builtin-|Skills already loaded/)).not.toBeInTheDocument();
    expect(openTechnicalDetails()).toHaveTextContent('builtin-memory_delete');
  });

  it('keeps partial results separate from an adjacent successful tool and reports each reason', () => {
    render(<ActivityTimeline blocks={[createToolBlock({
      toolName: 'builtin:load_skills',
      toolOutput: {
        status: 'success', newly_loaded_skill_ids: ['chatanki'], missing_skill_ids: ['vfs-memory'],
        rejected_skill_ids: ['canvas-note'], rejected_skills: { 'canvas-note': 'runtime rejected' },
      },
    }), createToolBlock({ id: 'other', toolName: 'builtin-note_create', toolOutput: { message: 'Done' } })]} />);
    expect(screen.getByText('Partly ready')).toBeInTheDocument();
    openSummary();
    expect(screen.getByText('ChatAnki')).toBeInTheDocument();
    expect(screen.getByText('Not found')).toBeInTheDocument();
    expect(screen.getByText('Memory Management')).toBeInTheDocument();
    expect(screen.getByText('Not allowed')).toBeInTheDocument();
    expect(screen.getByText('Smart Notes')).toBeInTheDocument();
    expect(screen.queryByText(/runtime rejected/)).not.toBeInTheDocument();
    expect(openTechnicalDetails()).toHaveTextContent('runtime rejected');
  });

  it.each(['success', 'error'] as const)('keeps a rejected request marked failed for an outer %s status', status => {
    const message = 'No skills loaded. Retry load_skills only with exact IDs.';
    render(<ActivityTimeline blocks={[createToolBlock({
      status, toolName: 'mcp_load_skills', error: status === 'error' ? message : undefined,
      toolOutput: { result: { status: 'error', newly_loaded_skill_ids: [], already_loaded_skill_ids: [],
        loaded_skill_ids: ['vfs-memory'], missing_skill_ids: ['chatanki'], message } },
    })]} />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
    openSummary();
    expect(screen.getByText('Not found')).toBeInTheDocument();
    expect(screen.queryByText(/Memory Management|Retry|Ready/)).not.toBeInTheDocument();
    expect(openTechnicalDetails()).toHaveTextContent(message);
  });

  it('keeps the streamed invocation and an unstructured failure accessible without exposing either by default', () => {
    const content = '{"skills":["chatanki"]}';
    const { rerender } = render(<ActivityTimeline isStreaming blocks={[createToolBlock({
      status: 'running', isPreparing: true, content, toolInput: { skills: ['chatanki'] }, toolOutput: undefined,
    })]} />);
    openSummary();
    expect(screen.getByText('ChatAnki')).toBeInTheDocument();
    expect(screen.queryByText(/"skills"/)).not.toBeInTheDocument();
    expect(openTechnicalDetails()).toHaveTextContent(content);
    rerender(<ActivityTimeline blocks={[createToolBlock({
      id: 'failed', status: 'error', error: 'runtime denied', toolOutput: undefined, toolInput: undefined,
    })]} />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByText(/runtime denied/)).not.toBeInTheDocument();
    openSummary();
    expect(openTechnicalDetails()).toHaveTextContent('runtime denied');
  });
});
