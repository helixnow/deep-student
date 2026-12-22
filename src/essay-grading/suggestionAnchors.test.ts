import { describe, it, expect } from 'vitest';
import {
  applyAnchoredReplacement,
  applySuggestionToDraft,
  buildSuggestionChange,
  extractErrSuggestedReplacement,
  findAnchoredIndex,
  markerOriginalText,
} from './suggestionAnchors';
import { parseStreamingContent, type StreamingMarker } from './streamingMarkerParser';
import { reconcileMarkersWithOriginal } from './reconcileAnnotatedMarkers';

const marker = (partial: Partial<StreamingMarker> & { type: StreamingMarker['type'] }): StreamingMarker => ({
  content: '',
  isComplete: true,
  ...partial,
});

describe('findAnchoredIndex（前后文锚定定位）', () => {
  it('目标唯一时直接命中', () => {
    expect(findAnchoredIndex('春天来了，花开了。', '花开了')).toBe(5);
  });

  it('目标多次出现时按前后文选择正确的一处（而非全局第一处）', () => {
    const text = '他说了很多。他说了很多，但没人听。';
    // 锚定第二处（前文是「很多。」）
    const index = findAnchoredIndex(text, '他说了很多', '他说了很多。', '，但没人听');
    expect(index).toBe(6);
  });

  it('无锚点时退化为第一处', () => {
    const text = 'abc abc';
    expect(findAnchoredIndex(text, 'abc')).toBe(0);
  });

  it('目标不存在返回 -1', () => {
    expect(findAnchoredIndex('正文', '不存在')).toBe(-1);
  });

  it('重复目标的前后文均不匹配时安全失败，不退化为第一处', () => {
    expect(findAnchoredIndex('重复内容。重复内容。', '重复内容', '不存在的前文', '不存在的后文'))
      .toBe(-1);
  });

  it('目标为空时按前后文接缝定位（撤销删除的重插场景）', () => {
    const text = '前面的话后面的话';
    expect(findAnchoredIndex(text, '', '前面的话', '后面的话')).toBe(4);
  });

  it('撤销删除时两侧锚点不能落在同一接缝则安全失败', () => {
    const text = '前面的话已经被用户改动';
    expect(findAnchoredIndex(text, '', '前面的话', '后面的话')).toBe(-1);
  });

  it('撤销删除时 before 存在但接缝失配时不退化为仅匹配 after；仅 after 且重复时也安全失败 (BUG-22)', () => {
    expect(findAnchoredIndex('用户改过的前文后面的话', '', '前面的话', '后面的话')).toBe(-1);
    expect(findAnchoredIndex('后面的话重复了一次，后面的话又重复一次', '', '', '后面的话')).toBe(-1);
    expect(findAnchoredIndex('唯一出现的后面的话', '', '', '后面的话')).toBe(5);
  });
});

describe('applyAnchoredReplacement（应用与撤销）', () => {
  it('替换锚点匹配度最高的一处', () => {
    const text = '好句子。坏句子在这里。好句子。';
    const result = applyAnchoredReplacement(text, '好句子', '优秀句子', '在这里。', '。');
    expect(result).not.toBeNull();
    expect(result!.text).toBe('好句子。坏句子在这里。优秀句子。');
  });

  it('定位失败（原文被手动改动）返回 null', () => {
    expect(applyAnchoredReplacement('正文', '不存在的片段', '替换')).toBeNull();
  });

  it('重复片段锚点失效时不误替换第一处', () => {
    expect(applyAnchoredReplacement(
      '这个词出现一次，这个词又出现一次。',
      '这个词',
      '替换词',
      '不匹配的前文',
      '不匹配的后文',
    )).toBeNull();
  });

  it('应用替换后可反向撤销回原文', () => {
    const text = '这个词用得不好，真的不好。';
    const applied = applyAnchoredReplacement(text, '不好', '欠妥', '这个词用得', '，真的');
    expect(applied!.text).toBe('这个词用得欠妥，真的不好。');
    // 撤销：replacement → original，锚点不变
    const undone = applyAnchoredReplacement(applied!.text, '欠妥', '不好', '这个词用得', '，真的');
    expect(undone!.text).toBe(text);
  });

  it('del 建议：应用删除后可按接缝撤销重插', () => {
    const text = '句子开头，多余的话，句子结尾。';
    const applied = applyAnchoredReplacement(text, '多余的话，', '', '句子开头，', '句子结尾。');
    expect(applied!.text).toBe('句子开头，句子结尾。');
    const undone = applyAnchoredReplacement(applied!.text, '', '多余的话，', '句子开头，', '句子结尾。');
    expect(undone!.text).toBe(text);
  });
});

describe('markerOriginalText（原文贡献）', () => {
  it('ins / pending 不计入原文，replace 取 oldText', () => {
    expect(markerOriginalText(marker({ type: 'ins', content: '新增内容' }))).toBe('');
    expect(markerOriginalText(marker({ type: 'pending', content: '<del' }))).toBe('');
    expect(markerOriginalText(marker({ type: 'replace', oldText: '旧', newText: '新' }))).toBe('旧');
    expect(markerOriginalText(marker({ type: 'text', content: '普通文本' }))).toBe('普通文本');
    expect(markerOriginalText(marker({ type: 'del', content: '要删的' }))).toBe('要删的');
  });
});

describe('buildSuggestionChange（从 marker 流构造锚定修改）', () => {
  const markers: StreamingMarker[] = [
    marker({ type: 'text', content: '开头的一段话。' }),
    marker({ type: 'ins', content: '（这是模型建议新增的内容，不在原文中）' }),
    marker({ type: 'replace', oldText: '不好的词', newText: '更好的词' }),
    marker({ type: 'text', content: '中间的文字。' }),
    marker({ type: 'del', content: '废话片段' }),
    marker({ type: 'text', content: '结尾。' }),
  ];

  it('replace marker：original/replacement 与前后文锚点正确', () => {
    const change = buildSuggestionChange(markers, 2);
    expect(change).not.toBeNull();
    expect(change!.original).toBe('不好的词');
    expect(change!.replacement).toBe('更好的词');
    // ins 内容不得混入锚点（它不在用户提交的原文中）
    expect(change!.before).toBe('开头的一段话。');
    expect(change!.after).toBe('中间的文字。废话片段结尾。');
    expect(change!.key).toBe('2:不好的词=>更好的词');
  });

  it('del marker：replacement 为空串', () => {
    const change = buildSuggestionChange(markers, 4);
    expect(change).not.toBeNull();
    expect(change!.original).toBe('废话片段');
    expect(change!.replacement).toBe('');
  });

  it('不可采纳的 marker 类型返回 null', () => {
    expect(buildSuggestionChange(markers, 0)).toBeNull(); // text
    expect(buildSuggestionChange(markers, 1)).toBeNull(); // ins
    expect(buildSuggestionChange(markers, 99)).toBeNull(); // 越界
  });

  it('锚点配合 applyAnchoredReplacement 能在重复片段中命中正确位置', () => {
    // 原文里「不好的词」出现两次，marker 指向的是第二次出现
    const dupMarkers: StreamingMarker[] = [
      marker({ type: 'text', content: '不好的词先出现一次。后面又写' }),
      marker({ type: 'replace', oldText: '不好的词', newText: '更好的词' }),
      marker({ type: 'text', content: '，这里才是要改的。' }),
    ];
    const originalEssay = '不好的词先出现一次。后面又写不好的词，这里才是要改的。';
    const change = buildSuggestionChange(dupMarkers, 1)!;
    const applied = applyAnchoredReplacement(
      originalEssay,
      change.original,
      change.replacement,
      change.before,
      change.after
    );
    expect(applied!.text).toBe('不好的词先出现一次。后面又写更好的词，这里才是要改的。');
  });

  it('从带明确修正建议的 err 批注构造可采纳修改（W2-B04 回归）', () => {
    expect(extractErrSuggestedReplacement('have', '主语 She 是第三人称单数，谓语应改为 has；注意一致')).toBe('has');
    expect(extractErrSuggestedReplacement('read书', '中英文混杂，建议改为「读书」')).toBe('读书');
    expect(extractErrSuggestedReplacement('go', 'Past tense should be "went" here.')).toBe('went');
    expect(extractErrSuggestedReplacement('bad', '表达略显平淡，可以再润色')).toBeUndefined();
    // 真实模型常见中文语法形态措辞（W3-V01 回归）
    expect(extractErrSuggestedReplacement('student', '前面有 more and more 修饰时应使用复数形式 students')).toBe('students');
    expect(extractErrSuggestedReplacement('have', '中心词为单数，谓语应用 has；若主语是 graduates 才用 have')).toBe('has');
    expect(extractErrSuggestedReplacement('government', '此处泛指政府，建议写 the government')).toBe('the government');
    expect(extractErrSuggestedReplacement('go', '全文叙述的是去年发生的事，谓语应使用一般过去时 went；注意时态')).toBe('went');
    expect(extractErrSuggestedReplacement('deep', '修饰动词 moved 应使用副词 deeply，deep 多表示空间深度')).toBe('deeply');
    expect(extractErrSuggestedReplacement('very agree', 'very 不能直接修饰动词 agree；应说 I strongly agree 或 I completely agree')).toBeUndefined();

    const errMarkers: StreamingMarker[] = [
      marker({ type: 'text', content: 'She ' }),
      marker({ type: 'err', content: 'have', errorType: 'agreement', explanation: '第三人称单数谓语应改为 has。' }),
      marker({ type: 'text', content: ' a book.' }),
    ];
    const change = buildSuggestionChange(errMarkers, 1);
    expect(change).not.toBeNull();
    expect(change!.original).toBe('have');
    expect(change!.replacement).toBe('has');
  });
});

describe('提交快照与当前草稿的安全写回', () => {
  const context = '相同上下文'.repeat(6);
  const item = marker({ type: 'replace', oldText: '走了15公里。', newText: '走了15 km。' });
  const repeated = [
    marker({ type: 'text', content: '晨起' + context + item.oldText + context + '夜晚' + context }),
    item, marker({ type: 'text', content: context }),
  ];
  const source = repeated.map(markerOriginalText).join('');
  const change = buildSuggestionChange(repeated, 1)!;
  const applied = new Set([change.key!]);

  it.each(['', '🌕'])('两个方向均按 UTF-16 偏移区分两侧均相同的目标 %s', prefix => {
    const text = prefix + source;
    const at = text.lastIndexOf(change.original);
    const result = applySuggestionToDraft(text, source, change, new Set())!;
    expect(result.index).toBe(at);
    expect(result.text.slice(0, at)).toBe(text.slice(0, at));
    expect(applySuggestionToDraft(result.text, source, change, applied, true)).toEqual({ text, index: at });
  });

  it('补回解析器裁掉的首尾空白，不裁掉实际稿件中的缩进与换行', () => {
    const draft = '  ' + source + '\r\n';
    const result = applySuggestionToDraft(draft, draft, change, new Set())!;
    expect(result.index).toBe(draft.lastIndexOf(change.original));
    expect(applySuggestionToDraft(result.text, draft, change, applied, true)?.text).toBe(draft);
  });

  it('拒绝所有歧义，不因目标被修改后只剩第一处而错写', () => {
    const altered = source.slice(0, source.lastIndexOf(change.original)) + '我走了20公里。' + context;
    expect(applySuggestionToDraft(altered, source, change, new Set())).toBeNull();
    expect(applySuggestionToDraft(source + source, source, change, new Set())).toBeNull();
    expect(applySuggestionToDraft(source, '错轮次' + source, change, new Set())).toBeNull();
    expect(applyAnchoredReplacement(source, change.original, change.replacement, change.before, change.after)).toBeNull();
    expect(applyAnchoredReplacement('abcabc', 'abc', 'def')).toBeNull();
    expect(applyAnchoredReplacement('甲乙甲乙', '', '字', '甲', '乙')).toBeNull();
  });

  it('保留原始编号并支持乱序撤销相邻采纳项和重复接缝的删除', () => {
    const markers = [
      marker({ type: 'text', content: '甲乙甲' }),
      marker({ type: 'del', content: '中间' }),
      marker({ type: 'text', content: '乙' }),
      marker({ type: 'ins', content: '这一项不在原文' }),
      marker({ type: 'replace', oldText: '尾', newText: '结尾' }),
    ];
    const original = '甲乙甲中间乙尾';
    const del = buildSuggestionChange(markers, 1)!;
    const tail = buildSuggestionChange(markers, 4)!;
    const keys = new Set<string>();
    const first = applySuggestionToDraft(original, original, del, keys)!;
    expect(first.text).toBe('甲乙甲乙尾');
    keys.add(del.key!);
    const second = applySuggestionToDraft(first.text, original, tail, keys)!;
    keys.add(tail.key!);
    const undoDel = applySuggestionToDraft(second.text, original, del, keys, true)!;
    expect(undoDel).toEqual({ index: 3, text: '甲乙甲中间乙结尾' });
    keys.delete(del.key!);
    expect(applySuggestionToDraft(undoDel.text, original, tail, keys, true)?.text).toBe(original);
  });

  it('手动改掉已采纳目标后，不撤销原来就存在的同一句', () => {
    const markers = [marker({ type: 'text', content: item.newText! }), item];
    const submitted = markers.map(markerOriginalText).join('');
    const c = buildSuggestionChange(markers, 1)!;
    expect(applySuggestionToDraft(item.newText + '改过了', submitted, c, new Set([c.key!]), true)).toBeNull();
  });

  it('重叠字串不能跳过后一处', () => {
    const markers = [marker({ type: 'text', content: '清晨，人' }), marker({ type: 'replace', oldText: '人人', newText: '都' })];
    const submitted = '清晨，人人人';
    const c = buildSuggestionChange(markers, 1)!;
    expect(applySuggestionToDraft(submitted, submitted, c, new Set())).toEqual({ index: 4, text: '清晨，人都' });
    expect(findAnchoredIndex(submitted, '人人', '人')).toBe(4);
  });
});

describe('普通文本中的列表前缀必须由提交稿逐字验证', () => {
  it.each(['1. 常识\n2. ', '- 第一段写了花木。\n- ', '2026. 清晨 \n', '一、常识\n二、'])('保留 %s 及精确写回位置', prefix => {
    const body = '我在山边的小镇读书，写下那三个';
    const marked = prefix + body + '<replace old="错别字" new="生僻字" reason="意思不符"/>。';
    const source = prefix + body + '错别字。';
    const parsed = parseStreamingContent(marked, true);
    const cachedText = parsed.markers.map(markerOriginalText).join('');
    const verified = reconcileMarkersWithOriginal(parsed.markers, source);
    expect(verified.map(markerOriginalText).join('')).toBe(source);
    expect(parseStreamingContent(marked, true).markers.map(markerOriginalText).join('')).toBe(cachedText);
    for (const stream of [parsed.markers, verified]) {
      const change = buildSuggestionChange(stream, stream.findIndex(m => m.type === 'replace'))!;
      const applied = applySuggestionToDraft(source, source, change, new Set())!;
      expect(applied).toEqual({ text: prefix + body + '生僻字。', index: source.indexOf('错别字') });
      const keys = new Set([change.key!]);
      expect(applySuggestionToDraft(applied.text, source, change, keys, true)?.text).toBe(source);
      expect(applySuggestionToDraft(source.replace('错别字', '另一词'), source, change, new Set())).toBeNull();
    }
  });

  it('同一列表内有多个相同词，用户改掉第二处后不得写到第一行', () => {
    const stream = parseStreamingContent('1. 错别字\n2. <replace old="错别字" new="生僻字" reason="替换"/>', true).markers;
    const source = '1. 错别字\n2. 错别字';
    const change = buildSuggestionChange(stream, stream.findIndex(m => m.type === 'replace'))!;
    expect(applySuggestionToDraft(source, source, change, new Set())?.index).toBe(source.lastIndexOf('错别字'));
    expect(applySuggestionToDraft('1. 错别字\n2. 用户改过', source, change, new Set())).toBeNull();
    const wrongList = '1. 错别字\n3. 错别字';
    expect(applySuggestionToDraft(wrongList, wrongList, change, new Set())).toBeNull();
  });
});
