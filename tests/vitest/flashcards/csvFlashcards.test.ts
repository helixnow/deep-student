import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  countCsvCardsByDeck,
  csvReviewSlots,
  parseFlashcardsFromCsv,
  serializeFlashcardsToCsv,
} from '@/features/flashcards/library/csvFlashcards';

const exportMocks = vi.hoisted(() => ({
  listAnkiLibraryCards: vi.fn(),
  saveTextFile: vi.fn(),
}));

vi.mock('@/utils/chatApi', () => ({
  listAnkiLibraryCards: exportMocks.listAnkiLibraryCards,
}));

vi.mock('@/utils/fileManager', () => ({
  fileManager: {
    saveTextFile: exportMocks.saveTextFile,
  },
}));

import { exportLibraryCsv } from '@/features/flashcards/library/exportLibrary';

describe('csvFlashcards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serializes UTF-8 BOM + RFC 4180 CRLF with quotes, newlines, and Cloze cards, and round-trips cleanly', () => {
    const csv = serializeFlashcardsToCsv(
      [
        {
          front: 'What is "OS", really?\nLine 2',
          back: 'Operating, System\nCore layer',
          tags: ['os', 'core'],
          deckName: 'CS::Systems',
        },
        {
          front: 'Mitochondria is the powerhouse',
          back: 'Produces ATP',
          text: '{{c1::Mitochondria}} is the powerhouse',
          extra_fields: {
            Text: '{{c1::Mitochondria}} is the powerhouse',
            Extra: 'Produces ATP',
          },
          tags: ['bio'],
          deckName: 'Biology',
        },
      ],
      { defaultDeck: 'Fallback' },
    );

    expect(csv.startsWith('\uFEFFFront,Back,Tags,Deck,Type\r\n')).toBe(true);
    expect(csv).toContain('"What is ""OS"", really?\nLine 2","Operating, System\nCore layer",os core,CS::Systems,Basic\r\n');
    expect(csv).toContain('{{c1::Mitochondria}} is the powerhouse,Produces ATP,bio,Biology,Cloze\r\n');

    const parsed = parseFlashcardsFromCsv(csv);
    expect(parsed.headerDetected).toBe(true);
    expect(parsed.delimiter).toBe(',');
    expect(parsed.skippedRows).toBe(0);
    expect(parsed.cards).toEqual([
      {
        front: 'What is "OS", really?\nLine 2',
        back: 'Operating, System\nCore layer',
        tags: ['os', 'core'],
        deck: 'CS::Systems',
        noteType: 'Basic',
      },
      {
        front: '{{c1::Mitochondria}} is the powerhouse',
        back: 'Produces ATP',
        tags: ['bio'],
        deck: 'Biology',
        noteType: 'Cloze',
      },
    ]);
  });

  it('preserves multiline answers and field boundaries through the last card of a large deck', () => {
    const answer = '先比较两边的系数，再将结果代回原式。'.repeat(32);
    const rows = Array.from({ length: 5_100 }, (_, i) =>
      `题目 ${i},  "${answer},""验算""\r\n结果 ${i}",,数学`);
    const parsed = parseFlashcardsFromCsv(['Front,Back,Tags,Deck', ...rows].join('\r\n'));
    expect(parsed.skippedRows).toBe(0);
    expect(parsed.cards).toHaveLength(rows.length);
    expect(parsed.cards.every((card, i) =>
      card.front === `题目 ${i}` && card.back === `${answer},"验算"\r\n结果 ${i}`
      && card.tags.length === 0 && card.deck === '数学')).toBe(true);
  });

  it('keeps literal quotes and rejects a truncated final field at its physical source line', () => {
    const csv = 'Front,Back\r\n12" ruler,"a ""foot""\r\nof length"';
    expect(parseFlashcardsFromCsv(csv).cards).toMatchObject([
      { front: '12" ruler', back: 'a "foot"\r\nof length' },
    ]);
    expect(parseFlashcardsFromCsv(csv + '\r\nQ, "a""b')).toMatchObject({ cards: [], unclosedQuoteLine: 4 });
  });

  it('parses Anki #separator:, #deck:, #notetype:, and #columns: directives', () => {
    const tsv = [
      '\uFEFF#separator:tab',
      '#html:true',
      '#deck:Medicine::Anatomy',
      '#notetype:Cloze',
      '#columns:Front\tBack\tTags',
      'The {{c1::femur}} is the thigh bone\tLongest bone\tanatomy high-yield',
      'What is the {{c1::aorta}}?\t\tcardio;vascular',
    ].join('\n');

    const parsed = parseFlashcardsFromCsv(tsv);
    expect(parsed.delimiter).toBe('\t');
    expect(parsed.headerDetected).toBe(false);
    expect(parsed.skippedRows).toBe(0);
    expect(parsed.cards).toEqual([
      {
        front: 'The {{c1::femur}} is the thigh bone',
        back: 'Longest bone',
        tags: ['anatomy', 'high-yield'],
        deck: 'Medicine::Anatomy',
        noteType: 'Cloze',
      },
      {
        front: 'What is the {{c1::aorta}}?',
        back: '',
        tags: ['cardio', 'vascular'],
        deck: 'Medicine::Anatomy',
        noteType: 'Cloze',
      },
    ]);
  });

  it('keeps numbered content and optional fields after a short first record', () => {
    const parsed = parseFlashcardsFromCsv('#1: Define osmosis,water moves\napple,苹果,fruit,Study', false);
    expect(parsed.cards).toMatchObject([
      { front: '#1: Define osmosis', back: 'water moves' },
      { front: 'apple', back: '苹果', tags: ['fruit'], deck: 'Study' },
    ]);
    expect(parsed.skippedRows).toBe(0);
  });

  it('reserves Anki metadata columns before allocating front and back', () => {
    const parsed = parseFlashcardsFromCsv('#separator:Tab\n#deck column:1\nDeck1\tHello\tWorld');
    expect(parsed).toMatchObject({
      frontColumn: 2, backColumn: 3,
      cards: [{ front: 'Hello', back: 'World', deck: 'Deck1', tags: [] }],
    });
    const mixed = parseFlashcardsFromCsv('#tags column:2\n#notetype column:1\nBasic,fruit,apple,苹果');
    expect(mixed.cards).toMatchObject([{ front: 'apple', back: '苹果', tags: ['fruit'] }]);
    const header = parseFlashcardsFromCsv('Front,Translation,Tags\napple,苹果,fruit');
    expect(header.cards).toMatchObject([{ front: 'apple', back: '苹果', tags: ['fruit'] }]);
    const columns = parseFlashcardsFromCsv('#columns:Front,Back\nword,definition\napple,苹果');
    expect(columns.cards.map((card) => card.front)).toEqual(['word', 'apple']);
  });

  it('counts each distinct cloze number once per row in each deck preview', () => {
    const parsed = parseFlashcardsFromCsv([
      'Front,Back,Deck',
      '{{c1::Paris}} in {{c2::France}},places,A',
      '{{c1::X}} or {{c1::Y}},logic,B',
      'Question,Answer,A',
    ].join('\n'));
    expect([...countCsvCardsByDeck(parsed.cards)]).toEqual([['A', 3], ['B', 1]]);
  });

  it('reads quoted #columns in file order and reports unclosed header quotes at the source line', () => {
    const parsed = parseFlashcardsFromCsv([
      '\uFEFF#separator:Comma',
      '#deck column:3',
      '#tags column:2',
      '#columns:"背面","标签","牌组","备注,选填","正面"',
      '"苹\r\n果",词汇,英语,,"#1: ""apple"""',
    ].join('\r\n'));
    expect(parsed).toMatchObject({
      headerDetected: false, skippedRows: 0, frontColumn: 5, backColumn: 1,
      cards: [{ front: '#1: "apple"', back: '苹\r\n果', tags: ['词汇'], deck: '英语' }],
    });
    const bad = parseFlashcardsFromCsv('\uFEFF#separator:Comma\r\n#columns:"Front","Back\r\nQ1,A1');
    expect(bad).toMatchObject({ cards: [], unclosedQuoteLine: 2 });
  });

  it('does not infer a front header from the first tag in a declared tags column', () => {
    const parsed = parseFlashcardsFromCsv('#deck column:1\n#tags column:2\nDeck,word,apple,苹果\nEnglish,Fruit,banana,香蕉');
    expect(parsed.headerDetected).toBe(false);
    expect(parsed.cards).toMatchObject([
      { deck: 'Deck', tags: ['word'], front: 'apple', back: '苹果' },
      { deck: 'English', tags: ['Fruit'], front: 'banana', back: '香蕉' },
    ]);
  });

  it('places field-only #columns around numbered metadata without shifting explicit placeholders', () => {
    for (const columns of ['Back\tFront', '\tBack\t\tFront']) {
      const parsed = parseFlashcardsFromCsv([
        '#separator:Tab', '#deck column:1', '#tags column:3',
        `#columns:${columns}`, '英语\t苹果\t水果\tapple',
      ].join('\n'));
      expect(parsed.cards).toMatchObject([{ front: 'apple', back: '苹果', deck: '英语', tags: ['水果'] }]);
    }
  });

  it('distinguishes literal punctuation from delimiters using later records', () => {
    const semicolon = parseFlashcardsFromCsv('apple;苹果,水果;词汇\nbanana;香蕉;词汇');
    expect(semicolon.delimiter).toBe(';');
    expect(semicolon.cards.map((card) => card.back)).toEqual(['苹果,水果', '香蕉']);
    const comma = parseFlashcardsFromCsv('apple,苹果,fruit;food\nbanana,香蕉,fruit');
    expect(comma.delimiter).toBe(',');
    expect(comma.cards[0].tags).toEqual(['fruit', 'food']);
    expect(parseFlashcardsFromCsv('apple\t"苹果\n未闭合')).toMatchObject({ delimiter: '\t', unclosedQuoteLine: 1 });
  });

  it('matches the host for mixed-case, zero-padded, repeated and empty cloze markers', () => {
    const parsed = parseFlashcardsFromCsv([
      'Front,Back,Deck',
      '{{C01::西安}}在{{C2::陕西}}，又称{{c1::长安}},,城市',
      '{{c1::}}在{{c2::江苏}},省份,地理',
      '{{C3::北京}}和{{C03::上海}},,城市',
    ].join('\n'));
    expect(parsed.skippedRows).toBe(0);
    expect(parsed.cards[0].front).toBe('{{c1::西安}}在{{c2::陕西}}，又称{{c1::长安}}');
    expect([...countCsvCardsByDeck(parsed.cards)]).toEqual([['城市', 3], ['地理', 2]]);
  });

  it('retains full text, the selected ordinal and file-local sibling groups, including empty legacy slots', () => {
    const Text = '{{c1::}}在{{c2::江苏}}';
    const cards = ['0', '1'].map((AnkiCardOrd) => ({
      front: AnkiCardOrd === '0' ? '{{c1::}}在江苏' : '在{{c2::江苏}}',
      extra_fields: { Text, AnkiCardOrd, _deck: '地理', _note_key: 'internal-key' },
    }));
    const csv = serializeFlashcardsToCsv([...cards, { ...cards[1], task_id: 'an unrelated task' }]);
    expect(csv).not.toContain('internal-key');
    expect(csv).not.toContain('an unrelated task');
    const result = parseFlashcardsFromCsv(csv);
    expect(result.cards.map((card) => card.front)).toEqual([Text, Text, Text]);
    expect(result.cards.map((card) => card.clozeIndex)).toEqual([1, 2, 2]);
    expect(result.cards.map((card) => card.noteGroup)).toEqual(['1', '1', '2']);
    expect(result.cards.flatMap(csvReviewSlots)).toEqual([false, true, true]);
    expect([...countCsvCardsByDeck(result.cards)]).toEqual([['地理', 3]]);
    const partial = parseFlashcardsFromCsv(serializeFlashcardsToCsv(cards.slice(0, 1)));
    expect(partial.cards.flatMap(csvReviewSlots)).toEqual([false]);
  });

  it('skips rows with no answer and unknown ordinals, and respects a collapsed note', () => {
    const parsed = parseFlashcardsFromCsv([
      'Front,Back,Type,AnkiCardOrd,AnkiCardScope',
      '{{c1::}},,Cloze,,',
      '{{c1::{{c2::}}}},hint,Cloze,,',
      '{{c3::abc}} {{c4::def}},,Cloze,8,card',
      '{{c3::abc}} {{c4::def}},,Cloze,,note',
    ].join('\n'));
    expect(parsed.skippedRows).toBe(3);
    expect(parsed.cards[0].clozeIndex).toBe('note');
    expect(parsed.cards.flatMap(csvReviewSlots)).toEqual([true]);
  });

  it('auto-detects tab vs comma delimiter even when commas appear inside quoted TSV cells', () => {
    const tsv = [
      'Question\tAnswer\tTags',
      '"A, B, or C?"\t"A, because X"\ttag1 tag2',
    ].join('\n');

    const parsed = parseFlashcardsFromCsv(tsv);
    expect(parsed.delimiter).toBe('\t');
    expect(parsed.headerDetected).toBe(true);
    expect(parsed.cards).toEqual([
      {
        front: 'A, B, or C?',
        back: 'A, because X',
        tags: ['tag1', 'tag2'],
        deck: '',
        noteType: 'Basic',
      },
    ]);
  });

  it('supports Chinese column headers, positional fallback, and tracks skipped invalid rows', () => {
    const zhCsv = [
      '标签,背面,正面,类型,牌组',
      '高数,函数在某点极限存在,什么是连续函数？,Basic,数学::微积分',
      ',,,Basic,数学',
      '生物,,{{c1::叶绿体}}进行光合作用,填空,生物',
    ].join('\r\n');

    const parsed = parseFlashcardsFromCsv(zhCsv);
    expect(parsed.headerDetected).toBe(true);
    expect(parsed.skippedRows).toBe(1);
    expect(parsed.cards).toEqual([
      {
        front: '什么是连续函数？',
        back: '函数在某点极限存在',
        tags: ['高数'],
        deck: '数学::微积分',
        noteType: 'Basic',
      },
      {
        front: '{{c1::叶绿体}}进行光合作用',
        back: '',
        tags: ['生物'],
        deck: '生物',
        noteType: 'Cloze',
      },
    ]);

    const headless = parseFlashcardsFromCsv('Apple,苹果,fruit\nInvalidOnlyFront,');
    expect(headless.headerDetected).toBe(false);
    expect(headless.skippedRows).toBe(1);
    expect(headless.cards).toEqual([
      {
        front: 'Apple',
        back: '苹果',
        tags: ['fruit'],
        deck: '',
        noteType: 'Basic',
      },
    ]);
  });

  it('exports whole library via exportLibraryCsv when nothing is selected and skips backend APKG calls', async () => {
    exportMocks.listAnkiLibraryCards.mockResolvedValue({
      items: [
        {
          id: 'c-1',
          task_id: 't-1',
          front: 'F1',
          back: 'B1',
          tags: ['tag1'],
          images: [],
          created_at: '2026-07-14T00:00:00Z',
          updated_at: '2026-07-14T00:00:00Z',
          suspended: false,
          enqueued: true,
          isDue: false,
        },
      ],
      total: 1,
    });
    exportMocks.saveTextFile.mockResolvedValue({ canceled: false, path: '/tmp/library.csv' });

    const outcome = await exportLibraryCsv([], {
      defaultDeck: 'DeepStudent',
      fileName: 'flashcards.csv',
      title: 'Export Flashcards as CSV',
    });

    expect(exportMocks.listAnkiLibraryCards).toHaveBeenCalledWith({ page: 1, page_size: 200 });
    expect(exportMocks.saveTextFile).toHaveBeenCalledWith({
      title: 'Export Flashcards as CSV',
      defaultFileName: 'flashcards.csv',
      content: '\uFEFFFront,Back,Tags,Deck,Type\r\nF1,B1,tag1,DeepStudent,Basic\r\n',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    expect(outcome).toEqual({
      status: 'exported',
      count: 1,
      filePath: '/tmp/library.csv',
      missingMedia: 0,
    });
  });
});
