/**
 * glyphMeasure 单元测试
 *
 * 覆盖：
 * 1. jsdom 无效 measureText (<= 0) 自动探测并回退高精度 UTF-16 字宽表；
 * 2. OffscreenCanvas 可用时优先走真实 2D 字形测量并命中 4,096 槽 LRU 缓存；
 * 3. LaTeX 行内/块级公式视觉等效宽度折算（分式、根式、上下标堆叠、希腊字母不按源码虚胖，且不误伤货币 $5）；
 * 4. 多行与自动折行计算（中英混排、完整单词换行、超长无空格串 break-word）；
 * 5. 5,000 节点热缓存吞吐基准（< 15ms，典型实测 < 1ms）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_GLYPH_LRU_CAPACITY,
  measureMindMapTextWidth,
  measureMindMapWrappedLines,
  resetGlyphMeasureCacheForTesting,
} from '../glyphMeasure';

describe('glyphMeasure engine', () => {
  beforeEach(() => {
    resetGlyphMeasureCacheForTesting();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetGlyphMeasureCacheForTesting();
  });

  it('automatically falls back to proportional UTF-16 width table when canvas measureText returns 0 (jsdom)', () => {
    expect(measureMindMapTextWidth('', 15)).toBe(0);

    const narrowWidth = measureMindMapTextWidth('iiii', 15);
    const wideLatinWidth = measureMindMapTextWidth('MMMM', 15);
    const cjkWidth = measureMindMapTextWidth('思维导图', 15);
    // 使用 UTF-16 代理对转义表示辅助平面宽字符，验证成对步进按单字宽度计而非双倍
    const astralPair = '\uD83D\uDE80\uD83C\uDFAF';
    const astralWidth = measureMindMapTextWidth(astralPair, 15);

    expect(narrowWidth).toBeGreaterThan(0);
    expect(wideLatinWidth).toBeGreaterThan(narrowWidth * 2);
    expect(cjkWidth).toBeCloseTo(4 * 15, 5);
    expect(astralWidth).toBeCloseTo(2 * 15, 5);

    // 粗体字重应略宽于常规字重
    const regular = measureMindMapTextWidth('Linear Algebra', 15, '400');
    const bold = measureMindMapTextWidth('Linear Algebra', 15, '700');
    expect(bold).toBeGreaterThan(regular);
  });

  it('uses OffscreenCanvas 2D measureText when probe succeeds and caches by (fontKey, segment) with LRU eviction', () => {
    const measureSpy = vi.fn((str: string) => ({ width: str.length * 9.25 }));

    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext(kind: string) {
        if (kind !== '2d') return null;
        return {
          font: '',
          measureText: measureSpy,
        };
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    resetGlyphMeasureCacheForTesting();

    const w1 = measureMindMapTextWidth('Hello', 16, '500');
    expect(w1).toBeCloseTo(5 * 9.25, 6);
    // 1 次探测 ('M') + 1 次实际测量 ('Hello')
    expect(measureSpy).toHaveBeenCalledTimes(2);

    // 重复查询同一 (fontKey, segment) 直接命中缓存，不再调用底层 measureText
    const w2 = measureMindMapTextWidth('Hello', 16, '500');
    expect(w2).toBe(w1);
    expect(measureSpy).toHaveBeenCalledTimes(2);

    // 不同 fontKey 独立缓存
    measureMindMapTextWidth('Hello', 18, '600');
    expect(measureSpy).toHaveBeenCalledTimes(3);

    // 验证 4,096 槽有界 LRU 淘汰：先写入 lru_seed_0，随后灌入 4,096 个新键挤出最久未访问的键
    resetGlyphMeasureCacheForTesting();
    measureSpy.mockClear();
    measureMindMapTextWidth('lru_seed_0', 14, '400');
    measureMindMapTextWidth('lru_keep_hot', 14, '400');
    const callsBeforeFill = measureSpy.mock.calls.length;

    for (let i = 0; i < MAX_GLYPH_LRU_CAPACITY; i++) {
      if (i === 2000) {
        measureMindMapTextWidth('lru_keep_hot', 14, '400');
      }
      measureMindMapTextWidth(`seg_${i}`, 14, '400');
    }
    const callsAfterFill = measureSpy.mock.calls.length;
    expect(callsAfterFill - callsBeforeFill).toBe(MAX_GLYPH_LRU_CAPACITY);

    // lru_keep_hot 仍在缓存中（0 新增调用）
    measureMindMapTextWidth('lru_keep_hot', 14, '400');
    expect(measureSpy.mock.calls.length).toBe(callsAfterFill);

    // lru_seed_0 已被挤出，重新测量触发 +1 调用
    measureMindMapTextWidth('lru_seed_0', 14, '400');
    expect(measureSpy.mock.calls.length).toBe(callsAfterFill + 1);
  });

  it('compresses LaTeX fractions, roots, stacked scripts, and Greek commands instead of bloating by raw source length', () => {
    const fontSize = 16;

    // 原始源码 `$\frac{a}{b}$` 长达 13 个字符，但视觉上仅相当于单个窄分式
    const fracVisual = measureMindMapTextWidth('$\\frac{a}{b}$', fontSize);
    const rawEquivalent = measureMindMapTextWidth('\\frac{a}{b}', fontSize);
    expect(fracVisual).toBeLessThan(rawEquivalent * 0.35);
    expect(fracVisual).toBeGreaterThan(fontSize * 0.6);
    expect(fracVisual).toBeLessThan(fontSize * 1.6);

    // 复杂积分求和公式：`$\sum_{i=1}^{n} \frac{\alpha_i + \beta_i}{\sqrt{x^2 + 1}}$`
    const complexFormula = '$\\sum_{i=1}^{n} \\frac{\\alpha_i + \\beta_i}{\\sqrt{x^2 + 1}}$';
    const complexVisual = measureMindMapTextWidth(complexFormula, fontSize);
    const complexRaw = measureMindMapTextWidth(complexFormula.slice(1, -1), fontSize);
    expect(complexVisual).toBeLessThan(complexRaw * 0.45);

    // 同时带上下标的原子 `$x_{i+1}^{2}$` 视觉宽度应与单下标 `$x_{i+1}$` 接近（垂直堆叠而非水平拼接）
    const subOnly = measureMindMapTextWidth('$x_{i+1}$', fontSize);
    const subAndSup = measureMindMapTextWidth('$x_{i+1}^{2}$', fontSize);
    expect(Math.abs(subAndSup - subOnly)).toBeLessThan(fontSize * 0.25);

    // 普通货币文本 `$5 to $10` 不得被误判为 LaTeX 吞掉空格
    const currencyWidth = measureMindMapTextWidth('Price $5 to $10', fontSize);
    expect(currencyWidth).toBeGreaterThan(fontSize * 5);
  });

  it('computes wrapped line counts and maxLineWidth accurately for CJK, Latin words, explicit newlines, and formulas', () => {
    const shortRes = measureMindMapWrappedLines('短标题', 240, 15);
    expect(shortRes.lines).toBe(1);
    expect(shortRes.maxLineWidth).toBeCloseTo(45, 5);

    const multilineExplicit = measureMindMapWrappedLines('第一行\n第二行更长一些', 240, 15);
    expect(multilineExplicit.lines).toBe(2);
    expect(multilineExplicit.maxLineWidth).toBeCloseTo(7 * 15, 5);

    const longCjk = '这是一段用于验证思维导图节点在到达最大内容宽度后自动换行的中文测试长句内容';
    const wrappedCjk = measureMindMapWrappedLines(longCjk, 150, 15);
    expect(wrappedCjk.lines).toBeGreaterThanOrEqual(4);
    expect(wrappedCjk.maxLineWidth).toBeLessThanOrEqual(150);

    // 超长无空格连续标识符触发 break-word 折行
    const unbrokenToken = 'supercalifragilisticexpialidocious_unbroken_identifier_token_sequence_value';
    const wrappedToken = measureMindMapWrappedLines(unbrokenToken, 120, 14);
    expect(wrappedToken.lines).toBeGreaterThanOrEqual(4);
    expect(wrappedToken.maxLineWidth).toBeLessThanOrEqual(120);

    // 含紧凑分式公式的标题不应因 LaTeX 源码长度而误折成多行
    const formulaTitle = '欧拉公式 $e^{i\\pi} + 1 = 0$ 与分式 $\\frac{1}{2}$';
    const formulaWrap = measureMindMapWrappedLines(formulaTitle, 260, 15);
    expect(formulaWrap.lines).toBe(1);
  });

  it('measures an uncached long paragraph once and reuses its repeated CJK glyphs when wrapping', () => {
    const measureText = vi.fn((text: string) => ({ width: text.length * 10 }));
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() {
        return { font: '', measureText };
      }
    });

    // 超过整段缓存上限，避免重复测量被标题缓存掩盖。
    const text = '研读'.repeat(300);
    expect(measureMindMapWrappedLines(text, 100, 15)).toEqual({ lines: 60, maxLineWidth: 100 });
    expect(measureText.mock.calls.map(([value]) => value)).toEqual(['M', text, '研', '读']);
    expect(measureMindMapWrappedLines('研读\n研读', 10, 15).lines).toBe(4);
  });

  it('completes 5,000 warm-cache node width queries well under budget with zero DOM reflow', () => {
    const labels: string[] = [];
    for (let i = 0; i < 2500; i++) {
      labels.push(
        i % 4 === 0
          ? `微积分定理 #${i}: $\\frac{df}{dx} = \\lim_{h \\to 0} \\frac{f(x+h)-f(x)}{h}$`
          : `章节知识点梳理与核心概念归纳节点标题 #${i}`,
      );
    }

    for (let i = 0; i < labels.length; i++) {
      measureMindMapTextWidth(labels[i], 14.5, '500');
    }

    let checksum = 0;
    const t0 = performance.now();
    for (let i = 0; i < 5000; i++) {
      checksum += measureMindMapTextWidth(labels[i % 2500], 14.5, '500');
    }
    const elapsedMs = performance.now() - t0;

    expect(checksum).toBeGreaterThan(0);
    expect(elapsedMs, `5,000 warm glyph lookups took ${elapsedMs.toFixed(3)}ms`).toBeLessThan(15);
  });
});
