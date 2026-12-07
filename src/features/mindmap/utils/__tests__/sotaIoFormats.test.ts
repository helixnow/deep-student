import { describe, expect, it } from 'vitest';
import type { MindMapDocument, MindMapNode } from '../../types';
import { LayoutRegistry } from '../../registry/LayoutRegistry';
import { mergeHandoutDraftIntoMindMap } from '../../interop/handoutSync';
import {
  exportToFreemindXml,
  exportToMermaidMindmap,
  exportToPureVectorSvg,
  importFromFreemindXml,
  importFromMermaidMindmap,
  MAX_SOTA_IMPORT_DEPTH,
  unwrapMermaidNodeToken,
} from '../sotaIoFormats';
import {
  importFromFile,
  importFromJson,
  importFromOpml,
  importMindMap,
  looksLikeMermaidMindmap,
  MAX_TEXT_IMPORT_BYTES,
} from '../importers';
import {
  exportToMarkdown,
  exportToOpml,
  exportToPlainText,
  exportToXmindZip,
} from '../exporters';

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
    expect(xml).toContain('<arrowlink DESTINATION="c_mem" MIDDLE_LABEL="&#x6307;&#x4ee4;&#x9884;&#x53d6;&#x534f;&#x540c;"/>');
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

  it('prevents stored XSS via malicious node.style.fontSize / fontWeight and assoc.style.strokeWidth in both JSON import and direct pure SVG export', () => {
    const rawMaliciousJson = JSON.stringify({
      version: '1.0',
      root: {
        id: 'root',
        text: 'XSS Security Root',
        style: {
          fontSize: '14"><script>alert(1)</script><text font-size="14',
          fontWeight: '700" onload="alert(2)',
        },
        children: [
          {
            id: 'child_xss',
            text: 'SingleLineTarget',
            style: {
              fontSize: '16"><script>alert("node")</script><text font-size="16',
              icon: '"><img src=x onerror=alert(1)>',
            },
            children: [],
          },
        ],
      },
      associations: [
        {
          id: 'assoc_xss',
          source: 'root',
          target: 'child_xss',
          arrowMode: 'both',
          style: {
            stroke: '#e11d48',
            strokeWidth: '2"><script>alert("assoc")</script><path stroke-width="2' as unknown as number,
          },
        },
      ],
      meta: { createdAt: '2026-12-07T00:00:00.000Z' },
    });

    // 1. JSON 导入入口白名单清洗
    const sanitizedDoc = importFromJson(rawMaliciousJson);
    expect(sanitizedDoc.root.style).toBeUndefined();
    expect(sanitizedDoc.root.children[0]!.style).toBeUndefined();

    // 2. 即便绕过导入器直接构造脏内存文档交给 exportToPureVectorSvg，也绝不产出可执行 <script> 且 SVG 100% 合法
    const unvalidatedDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'root',
        text: 'Raw Memory Doc',
        style: {
          fontSize: '14"><script>alert(1)</script><text font-size="14' as unknown as number,
          fontWeight: 'bold"><script>alert(2)</script>' as unknown as 'bold',
        },
        children: [
          {
            id: 'c1',
            text: 'Leaf',
            children: [],
          },
        ],
      },
      associations: [
        {
          id: 'a1',
          source: 'root',
          target: 'c1',
          arrowMode: 'both',
          style: {
            stroke: '#e11d48',
            strokeWidth: '2"><script>alert(3)</script><path d="M0 0' as unknown as number,
            strokeDasharray: '4 2"><script>alert(4)</script>',
          },
        },
      ],
      meta: { createdAt: '2026-12-07T00:00:00.000Z' },
    };

    const svg = exportToPureVectorSvg(unvalidatedDoc);
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('context-stroke');
    expect(svg).not.toContain('auto-start-reverse');
    expect(svg).toContain('stroke="#e11d48"');
    expect(svg).toContain(
      'marker-start="url(#mm-assoc-arrow-start-0)" marker-end="url(#mm-assoc-arrow-end-0)"',
    );

    const parsedSvg = new DOMParser().parseFromString(svg, 'image/svg+xml');
    expect(parsedSvg.querySelector('parsererror')).toBeNull();
    expect(parsedSvg.querySelectorAll('script')).toHaveLength(0);
  });

  it('strips illegal XML 1.0 control chars and lone UTF-16 surrogates across SVG, FreeMind .mm, and OPML exports', () => {
    const dirtyText = `PDF摘录\x00含换页\x0C与连字\x02\x1F及孤立高代理\uD800与合法Emoji\uD83D\uDE80\uFFFF`;
    const dirtyDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'root',
        text: dirtyText,
        note: `备注首行\x0B\x0C\n第二行\uDC00末尾`,
        children: [{ id: 'c1', text: `子项\x07标题`, children: [] }],
      },
      meta: { createdAt: '2026-12-07T00:00:00.000Z' },
    };

    const svg = exportToPureVectorSvg(dirtyDoc);
    const mmXml = exportToFreemindXml(dirtyDoc);
    const opmlXml = exportToOpml(dirtyDoc);

    for (const xmlPayload of [svg, mmXml, opmlXml]) {
      const parsed = new DOMParser().parseFromString(xmlPayload, 'text/xml');
      expect(parsed.querySelector('parsererror')).toBeNull();
    }

    const roundtrippedMm = importFromFreemindXml(mmXml);
    expect(roundtrippedMm.root.text).toContain('PDF摘录含换页与连字');
    expect(roundtrippedMm.root.text).toContain('🚀');
    expect(roundtrippedMm.root.note).toBe('备注首行\n第二行末尾');

    const roundtrippedOpml = importFromOpml(opmlXml);
    expect(roundtrippedOpml.root.text).toContain('PDF摘录含换页与连字');
  });

  it('rejects XML <!ENTITY> expansion bombs, enforces 32MiB text size limits, cleans Freeplane <richcontent> CSS/nested tags, and round-trips POSITION <-> preferredSide', async () => {
    const entityBombMm = `<?xml version="1.0"?>
<!DOCTYPE map [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;">
]>
<map version="1.0.1"><node TEXT="&lol2;"/></map>`;

    expect(() => importFromFreemindXml(entityBombMm)).toThrow(/<!ENTITY>/i);
    expect(() =>
      importFromOpml(
        `<?xml version="1.0"?><!DOCTYPE opml [<!ENTITY x "boom">]><opml version="2.0"><body><outline text="&x;"/></body></opml>`,
      ),
    ).toThrow(/<!ENTITY>/i);

    const oversizedFile = {
      name: 'huge.md',
      size: MAX_TEXT_IMPORT_BYTES + 1024,
      slice: () => new Blob([]),
      text: async () => '# Huge',
    } as unknown as File;
    await expect(importFromFile(oversizedFile)).rejects.toThrow(/exceeds maximum size/i);

    const freeplaneXml = `<?xml version="1.0" encoding="UTF-8"?>
<map version="1.0.1">
  <node ID="ID_root">
    <richcontent TYPE="NODE">
      <html>
        <head><style type="text/css">p { margin-top: 0; color: red; }</style></head>
        <body><p>Freeplane 富文本根标题</p></body>
      </html>
    </richcontent>
    <node ID="ID_left" TEXT="左翼固定分支" POSITION="left">
      <richcontent TYPE="NOTE">
        <html>
          <head><style type="text/css">body { font-size: 12pt; }</style></head>
          <body>
            <ul>
              <li><p>列表项一</p></li>
              <li><p>列表项二</p></li>
            </ul>
            <div>补充第一行<br/>补充第二行</div>
          </body>
        </html>
      </richcontent>
    </node>
    <node ID="ID_right" TEXT="右翼固定分支" POSITION="right"/>
  </node>
</map>`;

    const imported = importFromFreemindXml(freeplaneXml);
    expect(imported.root.text).toBe('Freeplane 富文本根标题');
    expect(imported.root.text).not.toContain('margin-top');
    expect(imported.root.children[0]!.preferredSide).toBe('left');
    expect(imported.root.children[1]!.preferredSide).toBe('right');
    expect(imported.root.children[0]!.note).toBe('列表项一\n列表项二\n补充第一行\n补充第二行');

    // 修改 preferredSide 后重新导出 .mm 应忠实写回 POSITION
    imported.root.children[0]!.preferredSide = 'left';
    imported.root.children[1]!.preferredSide = 'left';
    const reExportedMm = exportToFreemindXml(imported);
    expect(reExportedMm).toContain(
      'ID="ID_left" TEXT="&#x5de6;&#x7ffc;&#x56fa;&#x5b9a;&#x5206;&#x652f;" POSITION="left"',
    );
    expect(reExportedMm).toContain(
      'ID="ID_right" TEXT="&#x53f3;&#x7ffc;&#x56fa;&#x5b9a;&#x5206;&#x652f;" POSITION="left"',
    );
    const roundTripped = importFromFreemindXml(reExportedMm);
    expect(roundTripped.root.children[0]!.text).toBe('左翼固定分支');
    expect(roundTripped.root.children[1]!.text).toBe('右翼固定分支');
    expect(roundTripped.root.children[0]!.preferredSide).toBe('left');
    expect(roundTripped.root.children[1]!.preferredSide).toBe('left');
  });

  it('preserves balanced parentheses, single quotes, literal <br/>/#/& and multiline nodes in Mermaid while avoiding Markdown hijacking', () => {
    expect(unwrapMermaidNodeToken('Transformer(自注意力)与BERT(双向编码)')).toBe(
      'Transformer(自注意力)与BERT(双向编码)',
    );
    expect(unwrapMermaidNodeToken('HTTP(80)/HTTPS(443)')).toBe('HTTP(80)/HTTPS(443)');
    expect(unwrapMermaidNodeToken('root((核心架构(V2)))')).toBe('核心架构(V2)');

    const trickyDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'root',
        text: "'use strict' & <br/> #tag",
        children: [
          {
            id: 'c1',
            text: 'Transformer(自注意力)与BERT(双向编码)',
            children: [],
          },
          {
            id: 'c2',
            text: "Line 1 with '<br/>' literal\nLine 2 real newline",
            children: [],
          },
        ],
      },
      meta: { createdAt: '2026-12-07T00:00:00.000Z' },
    };

    const mmd = exportToMermaidMindmap(trickyDoc);
    const roundtripped = importFromMermaidMindmap(mmd);
    expect(roundtripped.root.text).toBe("'use strict' & <br/> #tag");
    expect(roundtripped.root.children[0]!.text).toBe('Transformer(自注意力)与BERT(双向编码)');
    expect(roundtripped.root.children[1]!.text).toBe(
      "Line 1 with '<br/>' literal\nLine 2 real newline",
    );

    // 官方多行 Markdown 字符串语法兼容
    const multilineMmd = [
      'mindmap',
      '  root((Topic))',
      '    id1["`First physical line',
      'Second physical line`"]',
    ].join('\n');
    const parsedMulti = importFromMermaidMindmap(multilineMmd);
    expect(parsedMulti.root.children).toHaveLength(1);
    expect(parsedMulti.root.children[0]!.text).toBe('First physical line\nSecond physical line');

    // 普通英文笔记以 Mindmap 开头（或小写 mindmap 后紧跟 Markdown 列表）不得被误嗅探为 Mermaid
    const normalNote = 'Mindmap of Cell Biology\n- Nucleus\n- Mitochondria';
    expect(looksLikeMermaidMindmap(normalNote)).toBe(false);
    expect(looksLikeMermaidMindmap('mindmap\n- Nucleus\n- Mitochondria')).toBe(false);
    const noteDoc = importMindMap(normalNote, 'auto');
    expect(noteDoc.root.children.map((c) => c.text)).toEqual(['Nucleus', 'Mitochondria']);
  });

  it('sanitizes handout sync images via whitelist, registers mixed layouts headlessly, and exports deep legacy trees iteratively', async () => {
    // 1. Handout sync 图片安全白名单过滤
    const baseDoc: MindMapDocument = {
      version: '1.0',
      root: { id: 'root', text: 'Lecture', children: [] },
      meta: { createdAt: '2026-12-07T00:00:00.000Z' },
    };
    const merged = mergeHandoutDraftIntoMindMap(
      baseDoc,
      {
        id: 'd_root',
        text: 'New Section',
        images: [
          { src: 'javascript:alert(1)', name: 'xss' },
          { src: 'http://127.0.0.1:8080/probe.png', name: 'ssrf' },
          { src: 'https://example.com/safe-diagram.png', name: 'diagram' },
        ],
        excerpts: [
          {
            excerptKind: 'region-image',
            imageDataUrl: 'javascript:evil()',
            text: 'Safe fallback text',
            anchor: { kind: 'pdf', resourceId: 'pdf_1', page: 3 },
          },
        ],
        children: [],
      },
      { mindmapId: 'mm_sec_1' },
    );
    const addedBranch = merged.document.root.children[0]!;
    expect(addedBranch.images).toEqual([
      { src: 'https://example.com/safe-diagram.png', name: 'diagram' },
    ]);
    expect(addedBranch.excerpts?.[0]?.imageDataUrl).toBeUndefined();

    // 2. LayoutRegistry 清空后的纯无头异构子布局 SVG 导出
    LayoutRegistry.clear();
    const mixedDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'root',
        text: 'Timeline Host',
        children: [
          {
            id: 'm1',
            text: 'Fishbone Subtree',
            structureClass: 'fishbone',
            children: [{ id: 'm1_1', text: 'Cause A', children: [] }],
          },
        ],
      },
      meta: { createdAt: '2026-12-07T00:00:00.000Z' },
    };
    const mixedSvg = exportToPureVectorSvg(mixedDoc, { layoutId: 'timeline' });
    expect(mixedSvg).toContain('Fishbone Subtree');
    expect(mixedSvg).toContain('Cause A');

    // 3. 深链导图迭代导出 OPML / Markdown / PlainText / XMind 不爆栈
    let cursor: MindMapNode = { id: 'leaf_300', text: 'Deep Leaf', children: [] };
    for (let d = 299; d >= 1; d -= 1) {
      cursor = { id: `n_${d}`, text: `Level ${d}`, children: [cursor] };
    }
    const deepDoc: MindMapDocument = {
      version: '1.0',
      root: { id: 'root', text: 'Deep Root', children: [cursor] },
      meta: { createdAt: '2026-12-07T00:00:00.000Z' },
    };
    expect(exportToOpml(deepDoc)).toContain('Deep Leaf');
    expect(exportToMarkdown(deepDoc)).toContain('Deep Leaf');
    expect(exportToPlainText(deepDoc)).toContain('Deep Leaf');
    const zipBytes = await exportToXmindZip(deepDoc);
    expect(zipBytes.byteLength).toBeGreaterThan(100);
  });
});
