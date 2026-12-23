import { describe, expect, it } from 'vitest';
import { storedNoteLinkRange } from '@/shared/notes/wikilinkLocations';

import {
  createWikiLinkIndex,
  extractNoteAliases,
  getWikiLinkRelationships,
  normalizeWikiLinkHeading,
  parseNoteAliases,
  parseNoteLinks,
  parseNoteMentions,
  parseWikiLinks,
  resolveWikiLinks,
  wikiLinkHeadingsEqual,
} from '../wikilinks';

describe('wikilinks', () => {
  it('parses targets and labels while ignoring fenced code blocks', () => {
    const markdown = [
      'Read [[note_1]] and [[Calculus|the calculus note]].',
      '```md',
      '[[ignored-fence]]',
      '```',
      '\\[[escaped]]',
      '~~~text',
      '[[also-ignored]]',
      '~~~',
      'Then [[final|label|with pipe]].',
    ].join('\n');

    expect(parseWikiLinks(markdown)).toEqual([
      {
        raw: '[[note_1]]',
        target: 'note_1',
        label: undefined,
        start: markdown.indexOf('[[note_1]]'),
        end: markdown.indexOf('[[note_1]]') + '[[note_1]]'.length,
      },
      {
        raw: '[[Calculus|the calculus note]]',
        target: 'Calculus',
        label: 'the calculus note',
        start: markdown.indexOf('[[Calculus|the calculus note]]'),
        end: markdown.indexOf('[[Calculus|the calculus note]]') + '[[Calculus|the calculus note]]'.length,
      },
      {
        raw: '[[final|label|with pipe]]',
        target: 'final',
        label: 'label|with pipe',
        start: markdown.indexOf('[[final|label|with pipe]]'),
        end: markdown.indexOf('[[final|label|with pipe]]') + '[[final|label|with pipe]]'.length,
      },
    ]);
  });

  it('resolves IDs before titles and resolves duplicate titles deterministically', () => {
    const index = createWikiLinkIndex([
      { id: 'note_z', title: 'Shared title' },
      { id: 'note_a', title: 'Shared title' },
      { id: 'a-title', title: 'note_z' },
    ]);

    expect(index.resolve(' note_z ')).toEqual({
      target: 'note_z',
      noteId: 'note_z',
      matchedBy: 'id',
      ambiguous: false,
      candidateIds: ['note_z'],
    });
    expect(index.resolve('Shared title')).toEqual({
      target: 'Shared title',
      noteId: 'note_a',
      matchedBy: 'title',
      ambiguous: true,
      candidateIds: ['note_a', 'note_z'],
    });
    expect(index.resolve('missing')).toMatchObject({
      noteId: null,
      matchedBy: null,
      candidateIds: [],
    });
  });

  it('resolves titles case-insensitively while preserving the raw target', () => {
    const index = createWikiLinkIndex([
      { id: 'note_calc', title: 'Calculus' },
      { id: 'note_id_case', title: 'irrelevant' },
    ]);

    expect(index.resolve('calculus')).toEqual({
      target: 'calculus',
      noteId: 'note_calc',
      matchedBy: 'title',
      ambiguous: false,
      candidateIds: ['note_calc'],
    });
    expect(index.resolve(' CALCULUS ')).toMatchObject({
      target: 'CALCULUS',
      noteId: 'note_calc',
      matchedBy: 'title',
    });
    // ID matching stays exact: a case-variant ID falls back to title lookup.
    expect(index.resolve('NOTE_ID_CASE')).toMatchObject({
      noteId: null,
      matchedBy: null,
    });
  });

  it('prefers exact ID matches over case-insensitive title collisions', () => {
    const index = createWikiLinkIndex([
      { id: 'note_z', title: 'shared TITLE' },
      { id: 'note_a', title: 'Shared Title' },
      { id: 'Shared Title', title: 'Something else' },
    ]);

    expect(index.resolve('Shared Title')).toEqual({
      target: 'Shared Title',
      noteId: 'Shared Title',
      matchedBy: 'id',
      ambiguous: false,
      candidateIds: ['Shared Title'],
    });
    expect(index.resolve('shared title')).toEqual({
      target: 'shared title',
      noteId: 'note_a',
      matchedBy: 'title',
      ambiguous: true,
      candidateIds: ['note_a', 'note_z'],
    });
  });

  it('indexes heading links against the note while preserving heading metadata', () => {
    const markdown = 'Jump [[Alpha#Methods]] and [[Alpha#Results|the results]] and [[alpha#Cased]].';
    expect(parseWikiLinks(markdown).map(({ target, heading, label }) => ({ target, heading, label }))).toEqual([
      { target: 'Alpha', heading: 'Methods', label: undefined },
      { target: 'Alpha', heading: 'Results', label: 'the results' },
      { target: 'alpha', heading: 'Cased', label: undefined },
    ]);

    const relationships = getWikiLinkRelationships(new Map([
      ['note_alpha', { title: 'Alpha', content: '' }],
      ['note_beta', { title: 'Beta', content: markdown }],
    ]));
    expect(relationships.inboundByNoteId.note_alpha.map((entry) => entry.link.heading)).toEqual([
      'Methods',
      'Results',
      'Cased',
    ]);
  });

 // B9：行内 code（反引号 span）内的 [[...]] / note:// 不再解析，与 
  // 及编辑器 remark 层（只 visit text 节点）对齐。fence/escape 跳过契约不变。
  it('skips wiki links and note mentions inside inline code spans', () => {
    const markdown = [
      'Use `[[not a link]]` but [[Real]] works.',
      'Double ``[No](note://ignored)`` stays code, [Yes](note://note_y) does not.',
      'Unclosed `backtick keeps [[StillParsed]] linkable.',
    ].join('\n');

    expect(parseWikiLinks(markdown).map((link) => link.target)).toEqual(['Real', 'StillParsed']);
    expect(parseNoteMentions(markdown).map((link) => link.target)).toEqual(['note_y']);
  });

  it('skips block examples inside quoted and indented code, and displays escaped file labels', () => {
    const link = '[normal\\_reading.pdf](ds-block://note/note_target#blk_data)';
    const prefix = ['    ' + link, '', '> ~~~', '> ' + link, '> ~~~', '', '`inline', link, 'code`', '', '见 '].join('\n');
    expect(parseNoteLinks(prefix + link)).toEqual([
      { raw: link, label: 'normal_reading.pdf', target: 'note_target', heading: '^blk_data',
        start: prefix.length, end: prefix.length + link.length },
    ]);
  });

  it('locates a titled block link with an escaped and formatted label at its saved byte position', () => {
    const link = '[**证据**\\[1\\]](ds-block://note/note_target#blk_data "title")';
    const prefix = '<!-- ' + link + ' -->\n\n中文📗 ';
    const range = { start: prefix.length, end: prefix.length + link.length };
    expect(parseNoteLinks(prefix + link)).toEqual([
      { ...range, raw: link, label: '证据[1]', target: 'note_target', heading: '^blk_data' },
    ]);
    expect(storedNoteLinkRange(prefix + link, new TextEncoder().encode(prefix).length)).toEqual(range);
  });

  // B10：note://id#heading 的 hash 段写入 WikiLink.heading，且 id 不再吞掉 #
  it('captures note:// heading fragments into WikiLink.heading', () => {
    const markdown = 'See [Alpha](note://note_a#Methods) and [B](note://note_b?x=1#Sec%20One).';
    expect(parseNoteMentions(markdown)).toEqual([
      expect.objectContaining({ target: 'note_a', heading: 'Methods', label: 'Alpha' }),
      expect.objectContaining({ target: 'note_b', heading: 'Sec One', label: 'B' }),
    ]);

    const relationships = getWikiLinkRelationships(new Map([
      ['note_a', { title: 'Alpha', content: '' }],
      ['note_b', { title: 'Beta', content: '[Alpha](note://note_a#Methods)' }],
    ]));
    expect(relationships.inboundByNoteId.note_a).toHaveLength(1);
    expect(relationships.inboundByNoteId.note_a[0].link.heading).toBe('Methods');
  });

  it('indexes @ mentions stored as note:// markdown links with wiki links', () => {
    const markdown = 'See [Alpha](note://note_a) and [[Beta]].\n```md\n[No](note://ignored)\n```';
    expect(parseNoteMentions(markdown)).toEqual([
      expect.objectContaining({ target: 'note_a', label: 'Alpha', raw: '[Alpha](note://note_a)' }),
    ]);
    expect(parseNoteLinks(markdown).map((link) => link.target)).toEqual(['note_a', 'Beta']);

    const relationships = getWikiLinkRelationships(new Map([
      ['note_a', { title: 'Alpha', content: '' }],
      ['note_b', { title: 'Beta', content: '[Alpha](note://note_a)' }],
    ]));
    expect(relationships.inboundByNoteId.note_a).toHaveLength(1);
    expect(relationships.inboundByNoteId.note_a[0].link.label).toBe('Alpha');
  });

  it('builds outbound, inbound, and unresolved relationships from a note-content map', () => {
    const relationships = getWikiLinkRelationships(new Map([
      ['note_b', {
        title: 'Second',
        content: '[[note_a]] [[First|first note]] [[missing]]',
      }],
      ['note_a', {
        title: 'First',
        content: '[[Second]]',
      }],
    ]));

    expect(relationships.outboundByNoteId.note_a.map((link) => link.targetId)).toEqual(['note_b']);
    expect(relationships.outboundByNoteId.note_b.map((link) => link.targetId)).toEqual(['note_a', 'note_a']);
    expect(relationships.inboundByNoteId.note_a.map((link) => link.sourceId)).toEqual(['note_b', 'note_b']);
    expect(relationships.inboundByNoteId.note_b.map((link) => link.sourceId)).toEqual(['note_a']);
    expect(relationships.unresolved).toHaveLength(1);
    expect(relationships.unresolved[0]).toMatchObject({
      sourceId: 'note_b',
      link: { target: 'missing' },
      resolution: { noteId: null },
    });

    expect(resolveWikiLinks('[[First]] [[unknown]]', [
      { id: 'note_a', title: 'First' },
    ]).map((link) => link.resolution.noteId)).toEqual(['note_a', null]);
  });

  it('normalizes whitespace around targets and before aliases for relationships', () => {
    const relationships = getWikiLinkRelationships(new Map([
      ['note_alpha', { title: 'Alpha', content: '' }],
      ['note_beta', {
        title: 'Beta',
        content: '[[ Alpha ]] [[Alpha | spaced alias]] [[ Alpha | both padded]]',
      }],
    ]));

    expect(relationships.outboundByNoteId.note_beta.map((link) => ({
      targetId: link.targetId,
      target: link.link.target,
      label: link.link.label,
    }))).toEqual([
      { targetId: 'note_alpha', target: 'Alpha', label: undefined },
      { targetId: 'note_alpha', target: 'Alpha', label: 'spaced alias' },
      { targetId: 'note_alpha', target: 'Alpha', label: 'both padded' },
    ]);
    expect(relationships.inboundByNoteId.note_alpha).toHaveLength(3);
  });

  it('normalizes heading anchors across case, width, CJK punctuation and spaces', () => {
    expect(normalizeWikiLinkHeading('  第一章：绪 论  ')).toBe('第一章:绪论');
    expect(normalizeWikiLinkHeading('Ｈｅｌｌｏ　Ｗｏｒｌｄ')).toBe('helloworld');
    expect(wikiLinkHeadingsEqual('第一章：绪论', '第一章: 绪论')).toBe(true);
    expect(wikiLinkHeadingsEqual('Getting Started', 'getting   started')).toBe(true);
    expect(wikiLinkHeadingsEqual('一、极限，与连续', '一,极限,与连续')).toBe(true);
    expect(wikiLinkHeadingsEqual('第一章', '第二章')).toBe(false);
  });

  it('skips unclosed [[ before an existing complete [[target]] without swallowing it (S1-06)', () => {
    const markdown = '[[后续需要研究 [[S106_马尔可夫链平稳分布]] 这一主题。';
    expect(parseWikiLinks(markdown)).toEqual([
      {
        raw: '[[S106_马尔可夫链平稳分布]]',
        target: 'S106_马尔可夫链平稳分布',
        label: undefined,
        start: markdown.indexOf('[[S106_马尔可夫链平稳分布]]'),
        end: markdown.indexOf('[[S106_马尔可夫链平稳分布]]') + '[[S106_马尔可夫链平稳分布]]'.length,
      },
    ]);
  });

  it('parses aliases from comma/semicolon strings, JSON arrays, and metadata.props.aliases', () => {
    expect(parseNoteAliases('高数, 微积分; Calculus，数学分析；Calc')).toEqual([
      '高数',
      '微积分',
      'Calculus',
      '数学分析',
      'Calc',
    ]);
    expect(parseNoteAliases('["LA", "线性代数", "la"]')).toEqual(['LA', '线性代数']);
    expect(
      extractNoteAliases({
        id: 'n1',
        title: 'Linear Algebra',
        metadata: { props: { aliases: 'LA; 线代' } },
      }),
    ).toEqual(['LA', '线代']);
  });

  it('enforces resolution priority: ID > exact title > path-qualified title > alias', () => {
    const index = createWikiLinkIndex([
      { id: 'SharedToken', title: 'Unrelated ID Winner' },
      { id: 'note_title', title: 'Gamma', path: '/Root/note_title' },
      { id: 'note_math', title: 'Calculus', path: '/University/Math/note_math' },
      { id: 'note_phys', title: 'Calculus', path: '/University/Physics/note_phys' },
      {
        id: 'note_alias',
        title: 'Differential Equations',
        path: '/University/ODE/note_alias',
        metadata: { props: { aliases: 'SharedToken, Gamma, Math/Calculus, ODE, 常微分方程' } },
      },
    ]);

    // 1. ID beats alias
    expect(index.resolve('SharedToken')).toMatchObject({
      noteId: 'SharedToken',
      matchedBy: 'id',
    });
    // 2. Exact title beats alias
    expect(index.resolve('gamma')).toMatchObject({
      noteId: 'note_title',
      matchedBy: 'title',
    });
    // 3. Path-qualified [[Folder/Title]] disambiguates duplicate titles and beats alias
    expect(index.resolve('Math/Calculus')).toEqual({
      target: 'Math/Calculus',
      noteId: 'note_math',
      matchedBy: 'path',
      ambiguous: false,
      candidateIds: ['note_math'],
    });
    expect(index.resolve('Physics/Calculus')).toMatchObject({
      noteId: 'note_phys',
      matchedBy: 'path',
      ambiguous: false,
    });
    // 4. Alias resolves when no ID, title, or path-qualified title matches
    expect(index.resolve('ode')).toEqual({
      target: 'ode',
      noteId: 'note_alias',
      matchedBy: 'alias',
      ambiguous: false,
      candidateIds: ['note_alias'],
    });
    expect(index.resolve('常微分方程')).toMatchObject({
      noteId: 'note_alias',
      matchedBy: 'alias',
    });
  });

  it('supports Chinese full-width 【【标题】】 conversion, 【【 autocomplete trigger, and Android back handler', async () => {
    const { Editor, rootCtx, defaultValueCtx, editorViewCtx } = await import('@milkdown/kit/core');
    const { commonmark } = await import('@milkdown/kit/preset/commonmark');
    const { getMarkdown } = await import('@milkdown/kit/utils');
    const { EditorView } = await import('@milkdown/prose/view');
    const { vi } = await import('vitest');
    const { waitFor } = await import('@testing-library/react');
    const { handleAndroidBack } = await import('@/app/navigation/androidBackCoordinator');
    const { detectWikilinkTrigger, parseWikilinkQuery } = await import(
      '@/components/crepe/plugins/wikilink/autocomplete'
    );
    const { wikilinkPlugin } = await import('@/components/crepe/plugins/wikilink');
    const { WIKILINK_NODE_NAME } = await import('@/components/crepe/plugins/wikilink/schema');

    expect(detectWikilinkTrigger('记一下 【【微积分')).toEqual({
      triggerStartInText: 4,
      query: '微积分',
    });
    expect(detectWikilinkTrigger('已完成 【【微积分】】 后续')).toBeNull();
    expect(parseWikilinkQuery('高等数学＃极限｜高数极限')).toEqual({
      target: '高等数学',
      heading: '极限',
      label: '高数极限',
    });

    const coordsSpy = vi
      .spyOn(EditorView.prototype, 'coordsAtPos')
      .mockReturnValue({ left: 0, right: 10, top: 0, bottom: 20 });

    const root = document.createElement('div');
    document.body.appendChild(root);
    const editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, '');
      })
      .use(commonmark)
      .use(wikilinkPlugin({ getNotes: () => [{ id: 'n1', title: '微积分导论' }] }))
      .create();

    try {
      const view = editor.action((ctx) => ctx.get(editorViewCtx));

      // 1. Typing 【【 opens autocomplete overlay, and Android back closes it and unregisters
      view.dispatch(view.state.tr.insertText('【【微积分'));
      const selector = '.crepe-wikilink-suggest:not([style*="display: none"])';
      await waitFor(() => expect(document.querySelector(selector)).toBeTruthy());
      expect(handleAndroidBack()).toBe(true);
      expect(document.querySelector(selector)).toBeNull();
      expect(handleAndroidBack()).toBe(false);

      // 2. Completing 【【微积分导论｜微积分】】 promotes to standard [[微积分导论|微积分]] wikilink atom
      view.dispatch(view.state.tr.insertText('导论｜微积分】】'));
      let foundAtom: { target: string; label: string } | null = null;
      view.state.doc.descendants((node) => {
        if (node.type.name === WIKILINK_NODE_NAME) {
          foundAtom = { target: String(node.attrs.target), label: String(node.attrs.label) };
        }
      });
      expect(foundAtom).toEqual({ target: '微积分导论', label: '微积分' });
      expect(editor.action(getMarkdown()).trim()).toBe('[[微积分导论|微积分]]');
    } finally {
      coordsSpy.mockRestore();
      await editor.destroy();
      root.remove();
    }
  });
});

describe('matching the note link service', () => {
  it('prefers a direct folder over its suffix, requires absolute paths and resolves title extensions', () => {
    const index = createWikiLinkIndex([
      { id: 'note_a', title: '代数', path: '/去年/数学/note_a' },
      { id: 'note_b', title: '代数', path: '/数学/note_b' },
      { id: 'note_c', title: '平面', path: '/今年/数学/note_c' },
    ]);
    expect(index.resolve('数学/代数.md')).toMatchObject({ noteId: 'note_b', ambiguous: false });
    expect(index.resolve('/数学/平面').noteId).toBeNull();
    expect(index.resolve('数学/平面').noteId).toBe('note_c');
    expect(index.resolve('平面.md').noteId).toBe('note_c');
  });

  it('does not send a missing explicit ID to a title or alias of the same name', () => {
    const index = createWikiLinkIndex([
      { id: 'note_other', title: 'note_CaSe123456', aliases: ['note_case123456'] },
    ]);
    expect(index.resolve('note_CaSe123456').noteId).toBeNull();
    expect(index.resolve('note_case123456').noteId).toBeNull();
  });
});
