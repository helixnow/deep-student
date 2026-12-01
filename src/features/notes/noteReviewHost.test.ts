import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupMilkdownTimers } from '@/components/crepe/__tests__/milkdownTimers';
setupMilkdownTimers();
import { Crepe } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { TextSelection, NodeSelection } from '@milkdown/prose/state';
import {
  clearCompanionBySurface,
  clearCompanionForSession,
  recordFocusedCompanion,
  registerClassicCompanionProvider,
  registerWorkbenchCompanionProvider,
  resetCompanionContextForTests,
  resolveCompanionForSend,
  selectCompanionCandidate,
  setExplicitCompanionForSession,
  upsertWorkbenchMindmapWindow,
  removeWorkbenchMindmapWindow,
  type VisibleCompanionEntry,
} from '@/shared/study-space/companionContext';
import { createStructuredNoteReviewSession } from './aiReviewModel';
import { OfficialDiffReview } from './OfficialDiffReview';
import {
  applyMindmapReviewSuggestion,
  resolveNoteReviewScope,
  saveReviewAs,
  validateReviewSourceBaseline,
} from './noteReviewHost';
import type { FullDocumentSearchApi } from './fullDocument';
import { invoke } from '@tauri-apps/api/core';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const destroys: Array<() => Promise<void>> = [];
afterEach(async () => {
  cleanup();
  resetCompanionContextForTests();
  for (const destroy of destroys.splice(0)) await destroy();
  vi.clearAllMocks();
});
async function host(markdown: string, tail = '') {
  const root = document.createElement('div'); document.body.appendChild(root);
  const crepe = new Crepe({ root, defaultValue: markdown }); await crepe.create();
  destroys.push(async () => { await crepe.destroy(); root.remove(); });
  const view = crepe.editor.ctx.get(editorViewCtx);
  const api = { getCrepe: () => crepe, isDocumentWindowed: () => !!tail,
    getFullDocument: () => ({ noteId: 'scope', revision: 1, markdown: crepe.getMarkdown() + tail }),
  } as FullDocumentSearchApi;
  function select(text: string) {
    let start = -1;
    view.state.doc.descendants((node, pos) => { if (node.isText && node.text?.includes(text)) start = pos + node.text.indexOf(text); });
    expect(start).toBeGreaterThanOrEqual(0);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start, start + text.length)));
  }
  const scopeText = (kind: Parameters<typeof resolveNoteReviewScope>[1]) => {
    const scope = resolveNoteReviewScope(api, kind);
    return scope.baseline.markdown.slice(scope.from, scope.to);
  };
  return { view, api, select, scopeText };
}
describe('real editor review scopes', () => {
  it('maps a UTF-16 selection after emoji and across escaping without changing the live doc', async () => {
    const h = await host('# Title\n\n😀 alpha *literal* and \\*star\\* tail\n');
    h.select('alpha');
    const before = h.view.state;
    expect(h.scopeText('selection')).toBe('alpha');
    expect(h.view.state).toBe(before);
    h.select('*star*');
    expect(h.scopeText('selection')).toBe('\\*star\\*');
  });
  it('preserves inline mark boundaries and returns complete blocks/sections', async () => {
    const h = await host('# Top\n\nIntro\n\n## Part\n\n**bold** and [link](https://example.com)\n\n### Child\n\nNested\n\n## Next\n\nEnd\n');
    h.select('bold');
    expect(h.scopeText('selection')).toBe('bold');
    expect(h.scopeText('block').trim()).toBe('**bold** and [link](https://example.com)');
    expect(h.scopeText('section').trim()).toBe('## Part\n\n**bold** and [link](https://example.com)\n\n### Child\n\nNested');
    h.select('link'); expect(h.scopeText('selection')).toBe('link');
  });
  it('includes the unloaded suffix for page and heading section scopes', async () => {
    const h = await host('# First\n\nVisible\n', '\nHidden tail\n\n# Next\n\nEnd\n');
    h.select('Visible');
    expect(h.scopeText('section')).toContain('Hidden tail');
    expect(h.scopeText('section')).not.toContain('# Next');
    expect(h.scopeText('page')).toContain('End');
    h.view.dispatch(h.view.state.tr.setSelection(NodeSelection.create(h.view.state.doc, 0)));
    expect(h.scopeText('block').trim()).toBe('# First');
  });
});
it('uses the backend save-as operation and the confirmed OCC token for later groups', async () => {
  vi.mocked(invoke).mockResolvedValueOnce({ noteId: 'copy', revision: 1, markdown: 'one', updatedAt: 'token1' })
    .mockResolvedValueOnce({ noteId: 'copy', revision: 2, markdown: 'two', updatedAt: 'token2' });
  const saved = await saveReviewAs('one', 'op-save-as', 'source', 'title');
  await saveReviewAs('two', 'op-save-as', 'source', 'title', saved);
  expect(invoke).toHaveBeenLastCalledWith('notes_review_save_as', { operationId: 'op-save-as', sourceNoteId: 'source', markdown: 'two', expectedUpdatedAt: 'token1', capabilities: ['ds-columns-v1'] });
});

describe('WP-2 companion resolution across Workbench, Classic, and Mobile + non-destructive review host', () => {
  it('resolves Workbench Note A -> Mindmap B -> Close/Minimize and surfaces ambiguous candidates without reusing stale modeState IDs', () => {
    upsertWorkbenchMindmapWindow('win_map_b', {
      resourceId: 'map_b',
      title: 'Krebs Cycle Map',
      isActive: false,
      dirty: true,
      selectedNodeId: 'node_krebs_2',
      revision: '2026-12-01T09:00:00.000Z',
    });

    let visible: VisibleCompanionEntry[] = [
      {
        kind: 'note',
        id: 'note_a',
        title: 'Glycolysis Note',
        surfaceId: 'win_note_a',
        source: 'workbench',
        focused: true,
        revision: '2026-12-01T08:50:00.000Z',
        dirty: false,
      },
    ];
    const unregister = registerWorkbenchCompanionProvider({
      isActive: () => true,
      listVisibleCompanions: () => visible,
    });

    try {
      // 1. Note A focused beside Chat
      const resNote = resolveCompanionForSend({
        sessionId: 'sess_wb',
        spaceId: 'space_bio',
        modeStateCanvasNoteId: 'note_a',
      });
      expect(resNote).toEqual({
        status: 'resolved',
        source: 'focused',
        title: 'Glycolysis Note',
        companion: {
          kind: 'note',
          id: 'note_a',
          revision: '2026-12-01T08:50:00.000Z',
          dirty: false,
        },
      });

      // 2. Learner focuses Mindmap B, then clicks into Chat (both windows open, Mindmap B was last focused)
      visible = [
        {
          kind: 'note',
          id: 'note_a',
          title: 'Glycolysis Note',
          surfaceId: 'win_note_a',
          source: 'workbench',
          focused: false,
        },
        {
          kind: 'mindmap',
          id: 'map_b',
          title: 'Krebs Cycle Map',
          surfaceId: 'win_map_b',
          source: 'workbench',
          focused: false,
          selectedNodeId: 'node_krebs_2',
          revision: '2026-12-01T09:00:00.000Z',
          dirty: true,
        },
      ];
      recordFocusedCompanion({
        sessionId: 'sess_wb',
        spaceId: 'space_bio',
        kind: 'mindmap',
        id: 'map_b',
        surfaceId: 'win_map_b',
      });

      const resMap = resolveCompanionForSend({
        sessionId: 'sess_wb',
        spaceId: 'space_bio',
        modeStateCanvasNoteId: 'note_a',
      });
      expect(resMap).toEqual({
        status: 'resolved',
        source: 'focused',
        title: 'Krebs Cycle Map',
        companion: {
          kind: 'mindmap',
          id: 'map_b',
          selectedNodeId: 'node_krebs_2',
          revision: '2026-12-01T09:00:00.000Z',
          dirty: true,
        },
      });

      // 3. Mindmap B is minimized/closed, and two unfocused notes remain with no focus winner -> ambiguous titles surfaced
      removeWorkbenchMindmapWindow('win_map_b');
      visible = [
        { kind: 'note', id: 'note_a', title: 'Glycolysis Note', surfaceId: 'win_note_a', source: 'workbench', focused: false },
        { kind: 'note', id: 'note_c', title: ' Calvin Cycle Note ', surfaceId: 'win_note_c', source: 'workbench', focused: false },
      ];
      const resAmbiguous = resolveCompanionForSend({
        sessionId: 'sess_wb',
        spaceId: 'space_bio',
        modeStateCanvasNoteId: 'note_a',
      });
      expect(resAmbiguous.status).toBe('ambiguous');
      if (resAmbiguous.status === 'ambiguous') {
        expect(resAmbiguous.candidates.map((c) => c.title)).toEqual(['Glycolysis Note', 'Calvin Cycle Note']);
        selectCompanionCandidate('sess_wb', resAmbiguous.candidates[1]!, 'space_bio');
      }

      const resChosen = resolveCompanionForSend({
        sessionId: 'sess_wb',
        spaceId: 'space_bio',
      });
      expect(resChosen).toMatchObject({
        status: 'resolved',
        source: 'explicit',
        companion: { kind: 'note', id: 'note_c' },
      });

      // 4. Close all windows while stale modeStateCanvasNoteId lingers -> cleared to 'none'
      visible = [];
      clearCompanionBySurface('win_note_c');
      expect(
        resolveCompanionForSend({
          sessionId: 'sess_wb',
          spaceId: 'space_bio',
          modeStateCanvasNoteId: 'note_a',
        }),
      ).toEqual({ status: 'none' });
    } finally {
      unregister();
    }
  });

  it('resolves Classic split/active tabs and single-pane Mobile explicit sharing with space/session cleanup', () => {
    let classicTabs: VisibleCompanionEntry[] = [
      {
        kind: 'note',
        id: 'classic_note_1',
        title: 'Linear Algebra Notes',
        surfaceId: 'classic-tab:tab_1',
        source: 'classic',
        focused: true,
      },
      {
        kind: 'mindmap',
        id: 'classic_map_2',
        title: 'Eigenvalue Map',
        surfaceId: 'classic-tab:tab_2',
        source: 'classic',
        focused: false,
        selectedNodeId: 'node_eig',
      },
    ];
    const unregisterClassic = registerClassicCompanionProvider({
      isActive: () => classicTabs.length > 0,
      listVisibleCompanions: () => classicTabs,
    });

    try {
      expect(resolveCompanionForSend({ sessionId: 'sess_classic', spaceId: 'space_la' })).toMatchObject({
        status: 'resolved',
        companion: { kind: 'note', id: 'classic_note_1' },
      });

      // Switch active Classic tab to Mindmap
      classicTabs = [
        { ...classicTabs[0]!, focused: false },
        { ...classicTabs[1]!, focused: true },
      ];
      expect(resolveCompanionForSend({ sessionId: 'sess_classic', spaceId: 'space_la' })).toMatchObject({
        status: 'resolved',
        companion: { kind: 'mindmap', id: 'classic_map_2', selectedNodeId: 'node_eig' },
      });

      // Mobile single-pane: never implicitly grabs background tabs; requires explicit sharing
      expect(resolveCompanionForSend({ sessionId: 'sess_mobile', spaceId: 'space_la', isMobile: true })).toEqual({
        status: 'none',
      });
      setExplicitCompanionForSession(
        'sess_mobile',
        { kind: 'mindmap', id: 'classic_map_2', selectedNodeId: 'node_eig' },
        { spaceId: 'space_la', title: 'Eigenvalue Map', allowSinglePaneDetached: true },
      );
      expect(resolveCompanionForSend({ sessionId: 'sess_mobile', spaceId: 'space_la', isMobile: true })).toMatchObject({
        status: 'resolved',
        source: 'explicit',
        companion: { kind: 'mindmap', id: 'classic_map_2', selectedNodeId: 'node_eig' },
      });

      // Space change or session cleanup clears Mobile explicit companion immediately
      expect(resolveCompanionForSend({ sessionId: 'sess_mobile', spaceId: 'space_other', isMobile: true })).toEqual({
        status: 'none',
      });
      setExplicitCompanionForSession(
        'sess_mobile',
        { kind: 'note', id: 'classic_note_1' },
        { spaceId: 'space_la', allowSinglePaneDetached: true },
      );
      clearCompanionForSession('sess_mobile');
      expect(resolveCompanionForSend({ sessionId: 'sess_mobile', spaceId: 'space_la', isMobile: true })).toEqual({
        status: 'none',
      });
    } finally {
      unregisterClassic();
    }
  });

  it('validates source vs copy baselines, rejects stale mindmap node edits, and keeps structured critique visible on outdated baseline', () => {
    // 1. Rejects mistakenly passing the source note snapshot as the copy's update baseline in saveReviewAs
    return expect(
      saveReviewAs('draft copy', 'op_1', 'note_src', 'Title', {
        noteId: 'note_src',
        revision: 1,
        markdown: 'original',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    )
      .rejects.toThrow(/审阅副本|review copy/)
      .then(() => {
        // 2. Separate source baseline validation
        const baseSnap = {
          noteId: 'note_src',
          revision: 3,
          markdown: '错误句：F = mv',
          updatedAt: '2026-12-01T00:00:00.000Z',
        };
        expect(validateReviewSourceBaseline(baseSnap, baseSnap)).toEqual({ valid: true });
        expect(
          validateReviewSourceBaseline(
            { ...baseSnap, updatedAt: '2026-12-01T00:05:00.000Z' },
            baseSnap,
          ),
        ).toEqual({ valid: false, reason: 'updated_at_changed' });

        // 3. Mindmap node suggestion apply enforces revision check before touching live store
        const updateNodeText = vi.fn(() => true);
        expect(
          applyMindmapReviewSuggestion({
            mindmapId: 'map_1',
            expectedUpdatedAt: 'rev_1',
            currentUpdatedAt: 'rev_2',
            nodeId: 'node_err',
            suggestedReplacement: '修正后的节点表述',
            updateNodeText,
          }),
        ).toEqual({ applied: false, reason: 'stale_revision' });
        expect(updateNodeText).not.toHaveBeenCalled();

        expect(
          applyMindmapReviewSuggestion({
            mindmapId: 'map_1',
            expectedUpdatedAt: 'rev_2',
            currentUpdatedAt: 'rev_2',
            nodeId: 'node_err',
            suggestedReplacement: '修正后的节点表述',
            updateNodeText,
          }),
        ).toEqual({ applied: true });
        expect(updateNodeText).toHaveBeenCalledWith('node_err', '修正后的节点表述');

        // 4. OfficialDiffReview keeps structured critique & learner erroneous sentence visible when conflict=true and triggers reread
        const onReread = vi.fn();
        const session = createStructuredNoteReviewSession({
          request: {
            requestId: 'req_rev_1',
            noteId: 'note_src',
            operation: 'replace',
          },
          baseline: {
            noteId: 'note_src',
            revision: 1,
            markdown: '牛顿第二定律表明力与速度成正比。',
          },
          summary: '共发现 1 处物理公式混淆。',
          findings: [
            {
              id: 'finding_1',
              severity: 'error',
              section: '运动定律',
              quotedText: '牛顿第二定律表明力与速度成正比。',
              explanation: '应为加速度而非速度，保留原句以便对照复习。',
              suggestedReplacement: '牛顿第二定律表明力与加速度成正比。',
            },
          ],
          onReread,
        });
        session.conflict = true;
        // Original baseline markdown stays completely unmutated
        expect(session.baseline.markdown).toBe('牛顿第二定律表明力与速度成正比。');

        render(
          React.createElement(OfficialDiffReview, {
            review: session,
            onReviewDecision: async () => undefined,
            onReviewReady: () => undefined,
            onReviewError: () => undefined,
          }),
        );

        expect(screen.getByTestId('review-outdated-banner')).toBeTruthy();
        expect(screen.getByTestId('review-structured-findings').textContent).toContain('牛顿第二定律表明力与速度成正比。');
        expect(screen.getByTestId('review-structured-findings').textContent).toContain('应为加速度而非速度');
        fireEvent.click(screen.getByTestId('review-reread-button'));
        expect(onReread).toHaveBeenCalledTimes(1);
      });
  });
});
