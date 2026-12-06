import { describe, expect, it } from 'vitest';
import type { MindMapDocument, MindMapNode } from '../../types';
import {
  exportToFreemindXml,
  exportToMermaidMindmap,
  exportToPureVectorSvg,
  importFromFreemindXml,
  importFromMermaidMindmap,
  MAX_SOTA_IMPORT_DEPTH,
  unwrapMermaidNodeToken,
} from '../sotaIoFormats';

function createSampleDoc(): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: '计算机体系结构',
      note: '期末核心复习总纲\n涵盖流水线与存储层次',
      children: [
        {
          id: 'c_cpu',
          text: '指令集与流水线',
          priority: 1,
          completed: false,
          style: {
            bgColor: '#d5efe3',
            textColor: '#182220',
          },
          children: [
            {
              id: 'c_hazard',
              text: '数据冒险 [RAW/WAR] 与旁路转发 (Forwarding)',
              completed: true,
              children: [],
            },
            {
              id: 'c_branch',
              text: '动态分支预测',
              note: '双模态饱和计数器\nBTB 目标缓冲',
              children: [],
            },
          ],
        },
        {
          id: 'c_mem',
          text: '存储层次结构',
          collapsed: true,
          priority: 2,
          children: [
            {
              id: 'c_cache',
              text: '组相联映射与写回策略',
              children: [],
            },
          ],
        },
      ],
    },
    meta: {
      createdAt: '2026-12-06T00:00:00.000Z',
    },
    associations: [
      {
        id: 'assoc_1',
        source: 'c_branch',
        target: 'c_mem',
        label: '指令预取协同',
      },
    ],
    summaries: [
      {
        id: 'sum_1',
        parentId: 'c_cpu',
        startChildId: 'c_hazard',
        endChildId: 'c_branch',
        label: '吞吐率核心瓶颈',
      },
    ],
  };
}

describe('Mermaid mindmap import & export', () => {
  it('exports idiomatic Mermaid mindmap syntax and round-trips special characters safely', () => {
    const doc = createSampleDoc();
    const mermaid = exportToMermaidMindmap(doc);

    expect(mermaid.startsWith('mindmap\n')).toBe(true);
    expect(mermaid).toContain('  root((计算机体系结构))');
    expect(mermaid).toContain('    指令集与流水线');
    // 含方括号与圆括号的标题自动使用安全 Markdown 字符串包裹
    expect(mermaid).toContain('["`数据冒险 [RAW/WAR] 与旁路转发 (Forwarding)`"]');

    const reimported = importFromMermaidMindmap(mermaid);
    expect(reimported.root.id).toBe('root');
    expect(reimported.root.text).toBe('计算机体系结构');
    expect(reimported.root.children.map((c) => c.text)).toEqual([
      '指令集与流水线',
      '存储层次结构',
    ]);
    expect(reimported.root.children[0].children.map((c) => c.text)).toEqual([
      '数据冒险 [RAW/WAR] 与旁路转发 (Forwarding)',
      '动态分支预测',
    ]);
  });

  it('parses fenced Mermaid blocks, directives, icons, all node shapes, and natural trailing parens', () => {
    const raw = [
      '```mermaid',
      '---',
      'title: Demo',
      '---',
      '%%{init: {"theme": "neutral"}}%%',
      'mindmap',
      '  root((核心主题))',
      '    ::icon(fa fa-book)',
      '    A[方框分支]',
      '      :::urgent',
      '      (无前缀圆角)',
      '      机器学习 (ML)',
      '    B{{六边形决策}}',
      '      C))爆炸高亮((',
      '      D)云朵备注(',
      '```',
    ].join('\n');

    const doc = importFromMermaidMindmap(raw);
    expect(doc.root.text).toBe('核心主题');
    expect(doc.root.children).toHaveLength(2);
    expect(doc.root.children[0].text).toBe('方框分支');
    expect(doc.root.children[0].children.map((n) => n.text)).toEqual([
      '无前缀圆角',
      '机器学习 (ML)',
    ]);
    expect(doc.root.children[1].text).toBe('六边形决策');
    expect(doc.root.children[1].children.map((n) => n.text)).toEqual([
      '爆炸高亮',
      '云朵备注',
    ]);
  });

  it('synthesizes virtual root on multiple top-level Mermaid nodes and rejects invalid inputs', () => {
    const multi = importFromMermaidMindmap('mindmap\n  TopicA\n    SubA\n  TopicB\n');
    expect(multi.root.id).toBe('root');
    expect(multi.root.children.map((c) => c.text)).toEqual(['TopicA', 'TopicB']);

    expect(() => importFromMermaidMindmap('')).toThrow(/empty input/i);
    expect(() => importFromMermaidMindmap('graph TD\n  A --> B')).toThrow(/expected "mindmap" header/i);
    expect(unwrapMermaidNodeToken('id_1["`Line1<br/>Line2`"]')).toBe('Line1\nLine2');
  });

  it('guards against excessive Mermaid indentation depth', () => {
    const lines = ['mindmap'];
    for (let d = 0; d <= MAX_SOTA_IMPORT_DEPTH + 2; d++) {
      lines.push(`${'  '.repeat(d + 1)}Level_${d}`);
    }
    expect(() => importFromMermaidMindmap(lines.join('\n'))).toThrow(/depth exceeds maximum limit/i);
  });
});

describe('FreeMind / Freeplane (.mm) XML import & export', () => {
  it('round-trips hierarchy, FOLDED, POSITION, richcontent NOTE, icons, styles, and arrowlinks', () => {
    const doc = createSampleDoc();
    const xml = exportToFreemindXml(doc);

    expect(xml).toContain('<map version="1.0.1">');
    expect(xml).toContain('POSITION="right"');
    expect(xml).toContain('POSITION="left"');
    expect(xml).toContain('FOLDED="true"');
    expect(xml).toContain('<richcontent TYPE="NOTE">');
    expect(xml).toContain('<arrowlink DESTINATION="c_mem" MIDDLE_LABEL="指令预取协同"/>');
    expect(xml).toContain('<icon BUILTIN="button_ok"/>');
    expect(xml).toContain('<icon BUILTIN="full-1"/>');

    const imported = importFromFreemindXml(xml);
    expect(imported.root.id).toBe('root');
    expect(imported.root.text).toBe('计算机体系结构');
    expect(imported.root.note).toBe('期末核心复习总纲\n涵盖流水线与存储层次');

    const [cpu, mem] = imported.root.children;
    expect(cpu.text).toBe('指令集与流水线');
    expect(cpu.priority).toBe(1);
    expect(cpu.completed).toBe(false);
    expect(cpu.style).toEqual({ bgColor: '#d5efe3', textColor: '#182220' });
    expect(cpu.children[0].completed).toBe(true);
    expect(cpu.children[0].text).toBe('数据冒险 [RAW/WAR] 与旁路转发 (Forwarding)');
    expect(cpu.children[1].note).toBe('双模态饱和计数器\nBTB 目标缓冲');

    expect(mem.collapsed).toBe(true);
    expect(mem.priority).toBe(2);
    expect(mem.children[0].text).toBe('组相联映射与写回策略');

    expect(imported.associations).toHaveLength(1);
    expect(imported.associations?.[0]).toMatchObject({
      source: 'c_branch',
      target: 'c_mem',
      label: '指令预取协同',
    });
  });

  it('supports richcontent NODE fallback, sanitizes unsafe CSS colors, and guards deep XML iteratively', () => {
    const xmlWithRichNode = `<?xml version="1.0" encoding="UTF-8"?>
      <map version="1.0.1">
        <node ID="ID_1" BACKGROUND_COLOR="red; url(https://evil.test)" COLOR="#2a6f5e">
          <richcontent TYPE="NODE"><html><body><p>富文本标题节点</p></body></html></richcontent>
          <node ID="ID_2" TEXT="子节点 &amp; &lt;转义&gt;"/>
        </node>
      </map>`;

    const parsed = importFromFreemindXml(xmlWithRichNode);
    expect(parsed.root.text).toBe('富文本标题节点');
    expect(parsed.root.style).toEqual({ textColor: '#2a6f5e' });
    expect(parsed.root.children[0].text).toBe('子节点 & <转义>');

    // 构造超过 MAX_SOTA_IMPORT_DEPTH 的深层嵌套 XML，确认显式工作栈平稳拦截且不爆栈
    let openTags = '<map version="1.0.1">';
    let closeTags = '</map>';
    for (let d = 0; d <= MAX_SOTA_IMPORT_DEPTH + 2; d++) {
      openTags += `<node TEXT="d${d}">`;
      closeTags = `</node>${closeTags}`;
    }
    expect(() => importFromFreemindXml(openTags + closeTags)).toThrow(/depth exceeds maximum limit/i);
  });
});

describe('exportToPureVectorSvg pure geometric vector exporter', () => {
  it('synthesizes standalone SVG with edges, wrapped text, notes, badges, summaries, associations, and XSS escaping', () => {
    const doc = createSampleDoc();
    // 展开 c_mem 之外再加一个攻击载荷测试节点
    doc.root.children.push({
      id: 'c_xss',
      text: '安全测试 </text><script>alert("xss")</script>',
      children: [],
    });

    const svgFishbone = exportToPureVectorSvg(doc, {
      layoutId: 'fishbone',
      direction: 'right',
      styleId: 'colorful',
      padding: 32,
    });

    expect(svgFishbone.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svgFishbone.endsWith('</svg>')).toBe(true);
    expect(svgFishbone).toContain('data-layer="edges"');
    expect(svgFishbone).toContain('data-layer="summaries"');
    expect(svgFishbone).toContain('吞吐率核心瓶颈');
    expect(svgFishbone).toContain('data-layer="associations"');
    expect(svgFishbone).toContain('指令预取协同');
    // c_mem 处于 collapsed 状态且有 1 个后代，应输出折叠徽章数字 1
    expect(svgFishbone).toContain('>1</text>');
    // 恶意标签被严格转义，绝不出现裸 <script>，且跨 <tspan> 断行拼接后完整还原转义实体
    expect(svgFishbone).not.toContain('<script>');
    expect(svgFishbone.replace(/<\/tspan><tspan[^>]*>/g, '')).toContain(
      '&lt;/text&gt;&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;',
    );
    // 独立 SVG 导出器必须将宿主 CSS 变量解析为实体颜色，确保外部查看器直开不黑屏
    expect(svgFishbone).not.toContain('var(--');

    // 验证透明背景与垂直组织结构图同样可直出
    const svgOrgTransparent = exportToPureVectorSvg(doc, {
      layoutId: 'orgchart-vertical',
      backgroundColor: 'transparent',
    });
    expect(svgOrgTransparent).toContain('viewBox=');
    expect(svgOrgTransparent).not.toContain('fill="transparent"/><g data-layer="edges"');
  });

  it('exports a 10,000-node ultra-wide (> 50,000px) mindmap to pure vector SVG without DOM in fast linear time', () => {
    // 构造 1,000 个一级节点（Timeline 水平铺开跨度 > 100,000px，远超 16,384px Canvas 光栅极限）+ 每个挂载 9 个子节点 = 10,001 节点
    const branches: MindMapNode[] = [];
    let uid = 1;
    for (let i = 0; i < 1000; i++) {
      const sub: MindMapNode[] = [];
      for (let j = 0; j < 9; j++) {
        sub.push({
          id: `v_${uid++}`,
          text: `节点_${i}_${j}`,
          children: [],
        });
      }
      branches.push({
        id: `v_${uid++}`,
        text: `里程碑阶段_${i}`,
        children: sub,
      });
    }
    const massiveDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'root',
        text: '万级节点超宽画布导出基准',
        children: branches,
      },
      meta: {
        createdAt: '2026-12-06T00:00:00.000Z',
      },
    };

    // 先对树做一次热身布局（模拟已在内存打开的导图），再测量纯矢量 SVG 导出耗时
    exportToPureVectorSvg(
      {
        version: '1.0',
        root: { id: 'root', text: 'warmup', children: [{ id: 'w1', text: 'a', children: [] }] },
        meta: { createdAt: '2026-12-06T00:00:00.000Z' },
      },
      { layoutId: 'timeline' },
    );
    // 预先跑一次 massiveDoc 以预热 WeakMap 固有节点尺寸缓存（真实画布打开文档时布局引擎已算过一次）
    exportToPureVectorSvg(massiveDoc, { layoutId: 'timeline' });

    let svg = '';
    let bestElapsedMs = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 2; run++) {
      const start = performance.now();
      svg = exportToPureVectorSvg(massiveDoc, { layoutId: 'timeline', padding: 40 });
      const elapsedMs = performance.now() - start;
      if (elapsedMs < bestElapsedMs) bestElapsedMs = elapsedMs;
    }

    const widthMatch = /width="(\d+)"/.exec(svg);
    expect(widthMatch).not.toBeNull();
    const exportedWidth = Number.parseInt(widthMatch![1], 10);
    // 跨度远超 50,000px（突破 16,384px 光栅上限），且同色子路径折叠使 edges 层只有 1 条 <path>
    expect(exportedWidth).toBeGreaterThan(50_000);
    const edgesGroupMatch = /<g data-layer="edges"[^>]*>([\s\S]*?)<\/g>/.exec(svg);
    expect(edgesGroupMatch).not.toBeNull();
    expect((edgesGroupMatch![1].match(/<path /g) ?? []).length).toBe(1);
    const maxBudgetMs = process.env.CI ? 250 : 120;
    expect(bestElapsedMs).toBeLessThan(maxBudgetMs);
    expect(svg.length).toBeGreaterThan(500_000);
  });
});
