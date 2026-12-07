import React, { createRef } from 'react';
import { Schema } from '@milkdown/prose/model';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findHighlightMatches } from '@/components/crepe/plugins/highlight';
import { compileInlineCardsFromMarkdown } from '@/components/crepe/plugins/inlineCards/scanner';
import {
  extractTransclusionExcerpt,
  findTransclusionMatches,
} from '@/components/crepe/plugins/transclusion';
import {
  createForceGraphSimulation,
  type GlobalGraphEdgeInput,
  type GlobalGraphNodeInput,
} from '@/features/workbench/apps/notes/graph/NotesGlobalGraphCanvas';
import {
  extractAmbientContextSignals,
  rankAmbientRelatedNotes,
  type AmbientCandidateNote,
} from '@/shared/notes/ambientRelatedService';
import { NoteActiveRecallBar } from '../components/NoteActiveRecallBar';
import { parseWikiLinks } from '../wikilinks';

const perfSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      group: 'block',
      content: 'inline*',
      toDOM: () => ['p', 0],
    },
    heading: {
      group: 'block',
      content: 'inline*',
      attrs: { level: { default: 2 } },
      toDOM: (node) => [`h${String(node.attrs.level)}`, 0],
    },
    text: { group: 'inline' },
    wikilink: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: { target: { default: '' }, label: { default: '' } },
      toDOM: () => ['span', 0],
    },
  },
  marks: {
    code: { toDOM: () => ['code', 0] },
  },
});

function buildSyntheticNoteGraph(nodeCount: number, edgeCount: number): {
  nodes: GlobalGraphNodeInput[];
  edges: GlobalGraphEdgeInput[];
  candidates: AmbientCandidateNote[];
} {
  const courses = ['高等数学', '线性代数', '概率统计', '信号系统', '数据结构', '操作系统'];
  const concepts = [
    '特征值正交对角化',
    '傅里叶变换帕塞瓦尔能量守恒',
    '拉格朗日中值定理导数极值',
    '马尔可夫链平稳分布收敛',
    '红黑树旋转平衡不变量',
    '虚拟内存页表缺页中断',
  ];

  const nodes: GlobalGraphNodeInput[] = new Array(nodeCount);
  const candidates: AmbientCandidateNote[] = new Array(nodeCount);

  for (let i = 0; i < nodeCount; i += 1) {
    const courseName = courses[i % courses.length]!;
    const concept = concepts[i % concepts.length]!;
    const title = `${courseName}专题_${i}_${concept.slice(0, 6)}`;
    nodes[i] = {
      id: `note_${i}`,
      title,
      courseId: `c_${i % courses.length}`,
      courseName,
      masteryScore: ((i * 17) % 100) / 100,
    };
    candidates[i] = {
      id: `note_${i}`,
      title,
      path: `/${courseName}/note_${i}`,
      courseName,
      content: `本节围绕${concept}展开推导，分析边界条件、收敛判别与典型例题证明（编号 ${i}）。`,
      updatedAt: 1_700_000_000_000 + i,
    };
  }

  const edges: GlobalGraphEdgeInput[] = new Array(edgeCount);
  for (let e = 0; e < edgeCount; e += 1) {
    const src = e % nodeCount;
    const dst = (e * 13 + 7) % nodeCount;
    edges[e] = {
      id: `edge_${e}`,
      source: `note_${src}`,
      target: `note_${dst === src ? (dst + 1) % nodeCount : dst}`,
      kind: e % 5 === 0 ? 'noteref' : 'wikilink',
    };
  }

  return { nodes, edges, candidates };
}

function build20kAcademicMarkdownFixture(): string {
  const chunks: string[] = [
    '# 高维统计与矩阵谱分析综合讲义',
    '## 一、核心算子与正交分解',
  ];

  // 50 LaTeX formulas + 20 [[wikilinks]] + 12 inline flashcards + highlights + transclusions
  for (let i = 0; i < 50; i += 1) {
    chunks.push(
      `在第 ${i + 1} 步推导中，算子范数满足不等式 $\\|A_${i} x\\|_2 \\le \\sigma_{\\max}(A_${i}) \\|x\\|_2$，其瑞利商下界与 ==奇异值谱间隙第${i + 1}项== 直接耦合，进一步对角化性质决定高维协方差估计的收敛速率。`,
    );
  }

  for (let w = 0; w < 20; w += 1) {
    chunks.push(
      `关联前置定理详见 [[线性代数专题_${w}_特征值正交对]]，结合矩阵扰动界可导出子空间夹角上界。`,
    );
  }

  for (let c = 0; c < 6; c += 1) {
    chunks.push(`实对称矩阵第 ${c + 1} 条谱性质 >> 不同特征值对应的特征向量两两正交且可组成正交基`);
    chunks.push(
      `施密特正交化第 ${c + 1} 步的核心不变量是 {{c1::消去在已正交化基方向上的正交投影分量}} 并做单位化。`,
    );
  }

  chunks.push('![[矩阵论引理#正交投影定理]]');
  chunks.push('![[概率极限理论#^blk_bernstein_01]]');

  let body = chunks.join('\n\n');
  let padIdx = 0;
  while (body.length < 20_500) {
    padIdx += 1;
    body += `\n\n补充详细讲义段落 ${padIdx}：在希尔伯特空间内积公理体系下，利用柯西-施瓦茨不等式与完备性条件，可以严格证明任意闭凸子集上存在唯一最佳逼近元，且残差向量与切空间正交。`;
  }

  return body;
}

describe('notesLargeScalePerf (5,000-note & 20,000-char regression gates)', () => {
  afterEach(() => {
    cleanup();
  });

  it('runs 5,000-node + 2,500-edge global graph force ticks and spatial queries well within 50ms budget', () => {
    const { nodes, edges } = buildSyntheticNoteGraph(5000, 2500);
    const sim = createForceGraphSimulation(nodes, edges);

    // Warm up 5 ticks to populate JIT & steady-state spatial distribution
    sim.runTicks(5);

    const tickDurations: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const t0 = performance.now();
      sim.step();
      tickDurations.push(performance.now() - t0);
    }

    const sorted = [...tickDurations].sort((a, b) => a - b);
    const medianTickMs = sorted[Math.floor(sorted.length / 2)]!;
    expect(medianTickMs).toBeLessThan(50);

    const queryStart = performance.now();
    const bounds = sim.computeBounds();
    const hit = sim.findNearestNode(
      (bounds.minX + bounds.maxX) * 0.5,
      (bounds.minY + bounds.maxY) * 0.5,
      200,
    );
    const queryElapsedMs = performance.now() - queryStart;

    expect(queryElapsedMs).toBeLessThan(20);
    expect(hit).toBeGreaterThanOrEqual(-1);
  });

  it('scans a 20,000+ char document (50 formulas, 20 wikilinks, 12 inline cards, highlights, transclusions) without O(N^2) degradation', () => {
    const markdown = build20kAcademicMarkdownFixture();
    expect(markdown.length).toBeGreaterThanOrEqual(20_000);

    const paragraphs = markdown
      .split(/\n\n+/)
      .map((block) =>
        block.startsWith('#')
          ? perfSchema.node('heading', { level: 2 }, [perfSchema.text(block.replace(/^#+\s*/, ''))])
          : perfSchema.node('paragraph', null, [perfSchema.text(block)]),
      );
    const pmDoc = perfSchema.node('doc', null, paragraphs);

    const tStart = performance.now();
    const wikilinks = parseWikiLinks(markdown);
    const inlineCards = compileInlineCardsFromMarkdown(markdown, { noteId: 'note_perf_20k' });
    const highlights = findHighlightMatches(pmDoc);
    const transclusions = findTransclusionMatches(pmDoc);
    const excerpt = extractTransclusionExcerpt(markdown, { heading: '一、核心算子与正交分解' });
    const totalScanMs = performance.now() - tStart;

    // 20 standard [[wikilink]] + 2 ![[transclusion]] inner [[...]]
    expect(wikilinks.length).toBeGreaterThanOrEqual(20);
    expect(inlineCards).toHaveLength(12);
    expect(highlights).toHaveLength(50);
    expect(transclusions).toHaveLength(2);
    expect(excerpt).not.toBeNull();
    expect(totalScanMs).toBeLessThan(120);
  });

  it('applies, toggles, and cleans up NoteActiveRecallBar DOM masks across a 20,000+ char surface with 82 targets smoothly', () => {
    const containerRef = createRef<HTMLDivElement>();
    const fillerParagraphs = Array.from(
      { length: 120 },
      (_, i) =>
        `第 ${i + 1} 段长文推演背景：在泛函分析与矩阵扰动理论框架下考察算子谱半径与收敛阶的定量关系，保持线性空间完备性。`,
    );

    const h = React.createElement;
    const RecallPerfSurface: React.FC = () =>
      h(
        'div',
        null,
        h(NoteActiveRecallBar, {
          active: true,
          defaultMaskMath: true,
          noteId: 'perf-recall-note',
          containerRef,
          onExit: vi.fn(),
        }),
        h(
          'div',
          { ref: containerRef, 'data-testid': 'perf-recall-surface' },
          ...Array.from({ length: 50 }, (_, i) =>
            h(
              'p',
              { key: `m-${i}` },
              `公式推导 ${i}：`,
              h('span', { className: 'milkdown-latex-inline' }, `\\lambda_${i} = x^T A x`),
            ),
          ),
          ...Array.from({ length: 20 }, (_, i) =>
            h(
              'p',
              { key: `h-${i}` },
              `重点概念 ${i}：`,
              h('span', { className: 'crepe-highlight-mark' }, `正交投影不变量 ${i}`),
            ),
          ),
          ...Array.from({ length: 12 }, (_, i) =>
            h(
              'p',
              { key: `c-${i}` },
              `抽背卡片 ${i}：`,
              h('span', { 'data-inline-card': 'cloze' }, `施密特正交基 ${i}`),
            ),
          ),
          ...fillerParagraphs.map((txt, idx) => h('p', { key: `p-${idx}` }, txt)),
        ),
      );

    const t0 = performance.now();
    render(React.createElement(RecallPerfSurface));
    const mountElapsed = performance.now() - t0;

    const surface = screen.getByTestId('perf-recall-surface');
    expect((surface.textContent ?? '').length).toBeGreaterThan(8_000);
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 0 / 82 处');

    const tToggle = performance.now();
    fireEvent.click(screen.getByRole('button', { name: '全部揭开' }));
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 82 / 82 处');
    fireEvent.click(screen.getByRole('button', { name: '全部重置' }));
    expect(screen.getByTestId('note-active-recall-progress').textContent).toBe('已回忆 0 / 82 处');
    const toggleElapsed = performance.now() - tToggle;

    expect(mountElapsed).toBeLessThan(250);
    expect(toggleElapsed).toBeLessThan(250);
  });

  it('ranks 5,000 candidate notes in O(N * K) linear time without quadratic blowup', () => {
    const { candidates } = buildSyntheticNoteGraph(5000, 2500);
    const markdown = build20kAcademicMarkdownFixture();

    const tSig0 = performance.now();
    const signals = extractAmbientContextSignals({
      noteId: 'note_active',
      noteTitle: '实对称矩阵特征值与正交对角化',
      activeHeading: '正交分解与谱间隙',
      markdown,
    });
    const signalMs = performance.now() - tSig0;
    expect(signalMs).toBeLessThan(50);

    const smallSlice = candidates.slice(0, 500);
    const t500Start = performance.now();
    rankAmbientRelatedNotes(signals, smallSlice, 8);
    const elapsed500 = Math.max(0.2, performance.now() - t500Start);

    const t5000Start = performance.now();
    const topMatches = rankAmbientRelatedNotes(signals, candidates, 8);
    const elapsed5000 = performance.now() - t5000Start;

    expect(topMatches.length).toBe(8);
    expect(elapsed5000).toBeLessThan(150);
    // 10x input must stay near-linear (well below a 45x quadratic cliff)
    expect(elapsed5000 / elapsed500).toBeLessThan(45);
  });
});
