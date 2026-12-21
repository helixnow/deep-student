import { normalizeReviewBackPunctuation } from '../reviewCardEditFields';
import { describe, expect, it } from 'vitest';
import builtinTemplates from '@/data/anki/builtin-templates.json';
import { TemplateRenderService } from '@/services/templateRenderService';
import type { CustomAnkiTemplate } from '@/types';
import {
  acceptsManualCard,
  restoreLibraryTemplateFields,
  applyReviewCardEdit,
  getReviewCardEditValues,
  toRenderableReviewCard,
  type EditableReviewCard,
} from '../reviewCardEditFields';
import { cardDisplayBack, cardDisplayFront } from '../cardDisplay';

function builtinTemplate(id: string): CustomAnkiTemplate {
  const raw = builtinTemplates.find((candidate) => candidate.id === id);
  if (!raw) throw new Error(`Missing builtin template: ${id}`);
  return {
    ...raw,
    fields: JSON.parse(raw.fields_json) as string[],
    field_extraction_rules: JSON.parse(raw.field_extraction_rules_json),
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    is_active: true,
    is_built_in: true,
  };
}

describe('manual card templates', () => {
  it('does not offer cloze or multi-input templates for a two-sided question', () => {
    expect(acceptsManualCard(builtinTemplate('design-exam'), 'basic')).toBe(false);
    expect(acceptsManualCard(builtinTemplate('design-lab'), 'basic')).toBe(false);
    expect(acceptsManualCard(builtinTemplate('design-footnote'), 'cloze')).toBe(false);
    expect(acceptsManualCard(builtinTemplate('design-exam'), 'cloze')).toBe(true);
    expect(acceptsManualCard(builtinTemplate('design-seminar'), 'basic')).toBe(true);
  });

  it('recovers earlier manual notes without overwriting a populated or unrelated field', () => {
    const template = builtinTemplate('design-seminar');
    const card = {
      front: '试验要随机分配吗？', back: '降低基线差异。',
      extraFields: { _source_origin: 'manual', Question: '为什么要随机分配？', Step1: '', Step2: '另一条说明' },
    };
    expect(toRenderableReviewCard(card, template).extra_fields).toMatchObject({
      Question: '为什么要随机分配？', Step1: card.back, Step2: '另一条说明',
    });
    expect(card.extraFields.Step1).toBe('');
  });

  it('falls back to a usable basic face for an earlier question saved with a cloze model', () => {
    const template = builtinTemplate('design-exam');
    const card = { front: '问', back: '答', extraFields: { _source_origin: 'manual' }, templateId: template.id };
    expect(toRenderableReviewCard(card, template)).toMatchObject({ front: '问', back: '答', template_id: null });
    expect(toRenderableReviewCard({ ...card, front: '这是{{c3::答}}。' }, template).template_id).toBe(template.id);
  });

  it('restores imported mirrors stored in core columns when the APKG installed the template itself', () => {
    const template = { ...builtinTemplate('design-footnote'), fields: ['Question', 'Answer', 'Source', 'Back', 'Front'] };
    const imported = {
      front: '随机抽样的目的', back: '提高样本代表性', templateId: template.id,
      extraFields: { Question: '', Answer: '', _anki_fields: JSON.stringify(template.fields) },
    };
    expect(toRenderableReviewCard(imported, template).extra_fields).toMatchObject({
      Question: imported.front, Answer: imported.back,
    });
    const edited = applyReviewCardEdit(imported, { front: '新的问题', back: '新的答案' }, template);
    expect(edited.extraFields).toMatchObject({ Question: '新的问题', Answer: '新的答案' });
    expect(toRenderableReviewCard({ ...imported, extraFields: { ...imported.extraFields, _anki_reversed: '1' } }, template)
      .extra_fields?.Answer).toBe('');
  });

  it('recovers a legacy package containing only generic mirrors, including the named fields used on export', () => {
    const card = {
      front: '问', back: '答', tags: [], images: [],
      extra_fields: { Front: '问', Back: '答', Question: '', Answer: '', Source: '原文' },
    };
    const restored = restoreLibraryTemplateFields(card, builtinTemplate('design-footnote'));
    expect(restored.extra_fields).toMatchObject({ Question: '问', Answer: '答', Source: '原文' });
    expect(card.extra_fields.Answer).toBe('');
  });
});

describe('review card template-aware editing', () => {
  it.each([
    ['0', 'C3', '三碳化合物'],
    ['1', '三碳化合物', 'C3'],
  ])('keeps imported question direction and Source independent for card %s', (ord, front, back) => {
    const extraFields = {
      AnkiCardOrd: ord, _anki_fields: '["Front","Back","Source"]', Source: '植物生理 第 7 页',
      ...(ord === '1' ? { _anki_reversed: '1' } : {}),
    };
    const card = { front, back, extraFields };
    const values = getReviewCardEditValues(card);
    expect(values).toEqual({ front, back });
    expect(applyReviewCardEdit(card, values)).toEqual(card);

    const legacy = { ...card, extraFields: { ...extraFields, Front: 'C3', Back: '三碳化合物' } };
    expect(getReviewCardEditValues(legacy)).toEqual({ front, back });
    const revised = { front: front + '（修订）', back: back + '（修订）' };
    const edited = applyReviewCardEdit(legacy, revised);
    expect(edited).toEqual({ ...revised, extraFields });
    expect(getReviewCardEditValues(edited)).toEqual(revised);
    expect(cardDisplayFront(edited)).toBe(revised.front);
    expect(cardDisplayBack(edited)).toBe(revised.back);
  });

  it('reads and writes design-lab Question/explanation while preserving other fields', () => {
    const template = builtinTemplate('design-lab');
    const card: EditableReviewCard = {
      front: 'stale core question',
      back: 'stale core answer',
      extraFields: {
        Subject: 'Biology',
        Question: 'Actual question',
        Front: 'Legacy injected front',
        optiona: 'A',
        optionb: 'B',
        optionc: 'C',
        optiond: 'D',
        correct: 'A',
        explanation: 'Actual explanation',
        Back: 'Legacy injected back',
        CustomNote: 'keep me',
      },
    };

    expect(getReviewCardEditValues(card, template)).toEqual({
      front: 'Actual question',
      back: 'Actual explanation',
    });

    const edited = applyReviewCardEdit(card, {
      front: 'Edited question',
      back: 'Edited explanation',
    }, template);
    expect(edited.front).toBe('Edited question');
    expect(edited.back).toBe('Edited explanation');
    expect(edited.extraFields.Question).toBe('Edited question');
    expect(edited.extraFields.explanation).toBe('Edited explanation');
    expect(edited.extraFields.Front).toBe('Legacy injected front');
    expect(edited.extraFields.Back).toBe('Legacy injected back');
    expect(edited.extraFields.Subject).toBe('Biology');
    expect(edited.extraFields.CustomNote).toBe('keep me');
  });

  it('keeps distinct Unicode template fields and updates the declared Chinese front/back fields', () => {
    const template = { fields: ['问题', '答案'], note_type: 'Basic' };
    const card: EditableReviewCard = {
      front: '旧 core 正面',
      back: '旧 core 背面',
      extraFields: {
        问题: '真实问题',
        答案: '真实答案',
        来源: '教材',
      },
    };

    expect(getReviewCardEditValues(card, template)).toEqual({
      front: '真实问题',
      back: '真实答案',
    });
    expect(applyReviewCardEdit(card, {
      front: '新问题',
      back: '新答案',
    }, template).extraFields).toEqual({
      问题: '新问题',
      答案: '新答案',
      来源: '教材',
    });
  });

  it('uses design-swiss Front/BackDetail aliases instead of stale core values', () => {
    const template = builtinTemplate('design-swiss');
    const card: EditableReviewCard = {
      front: 'old core front',
      back: 'old core back',
      extraFields: {
        Front: 'Swiss front',
        Author: 'Author',
        BackTitle: 'Definition',
        BackDetail: 'Swiss detail',
      },
    };
    expect(getReviewCardEditValues(card, template)).toEqual({
      front: 'Swiss front',
      back: 'Swiss detail',
    });

    const edited = applyReviewCardEdit(card, { front: 'New term', back: 'New detail' }, template);
    expect(edited.extraFields).toEqual({
      Front: 'New term',
      Author: 'Author',
      BackTitle: 'Definition',
      BackDetail: 'New detail',
    });
  });

  it('re-renders design-lab with the edited primary fields through TemplateRenderService', () => {
    const template = builtinTemplate('design-lab');
    const card: EditableReviewCard = {
      front: 'stale core',
      back: 'stale core',
      extraFields: {
        Subject: 'Physics',
        Question: 'Old rendered question',
        optiona: 'One',
        optionb: 'Two',
        optionc: 'Three',
        optiond: 'Four',
        correct: 'A',
        explanation: 'Old rendered explanation',
      },
    };
    const before = TemplateRenderService.renderCard(toRenderableReviewCard(card), template);
    const edit = applyReviewCardEdit(card, {
      front: 'New rendered question',
      back: 'New rendered explanation',
    }, template);
    const after = TemplateRenderService.renderCard(
      toRenderableReviewCard({ ...card, ...edit }),
      template,
    );

    expect(before.front).toContain('Old rendered question');
    expect(after.front).toContain('New rendered question');
    expect(after.front).not.toContain('Old rendered question');
    expect(after.back).toContain('New rendered explanation');
    expect(after.back).not.toContain('Old rendered explanation');
  });

  it('syncs Cloze text/Text/Extra and re-renders design-redaction with the edited deletion', () => {
    const template = builtinTemplate('design-redaction');
    const card: EditableReviewCard = {
      front: 'stale core front',
      back: 'stale core back',
      text: 'Old context has {{c1::old answer}}.',
      extraFields: {
        Header: 'CONFIDENTIAL',
        Text: 'Old context has {{c1::old answer}}.',
        text: 'Old context has {{c1::old answer}}.',
        Extra: 'Old note',
        Untouched: 'keep me',
      },
    };
    expect(getReviewCardEditValues(card, template)).toEqual({
      front: 'Old context has {{c1::old answer}}.',
      back: 'Old note',
    });

    const before = TemplateRenderService.renderCard(toRenderableReviewCard(card), template);
    const edit = applyReviewCardEdit(card, {
      front: 'New context has {{c1::new answer}}.',
      back: 'New note',
    }, template);
    expect(edit.text).toBe('New context has {{c1::new answer}}.');
    expect(edit.extraFields.Text).toBe('New context has {{c1::new answer}}.');
    expect(edit.extraFields.text).toBe('New context has {{c1::new answer}}.');
    expect(edit.extraFields.Extra).toBe('New note');
    expect(edit.extraFields.Untouched).toBe('keep me');

    const after = TemplateRenderService.renderCard(
      toRenderableReviewCard({ ...card, ...edit }),
      template,
    );
    expect(after.front).not.toBe(before.front);
    expect(after.back).not.toBe(before.back);
    expect(after.front).toContain('New context has');
    expect(after.back).toContain('new answer');
    expect(after.back).toContain('New note');
    expect(after.back).not.toContain('old answer');
  });

  it('allows an empty optional Cloze Extra without synthesizing core back content', () => {
    const template = builtinTemplate('design-redaction');
    const card: EditableReviewCard = {
      front: 'stale core',
      back: '',
      text: 'Earth {{c1::orbits}} the Sun.',
      extraFields: {
        Header: 'SPACE',
        Text: 'Earth {{c1::orbits}} the Sun.',
        Extra: '',
      },
    };

    expect(getReviewCardEditValues(card, template)).toEqual({
      front: 'Earth {{c1::orbits}} the Sun.',
      back: '',
    });
    const edited = applyReviewCardEdit(card, {
      front: 'Mars {{c1::orbits}} the Sun.',
      back: '',
    }, template);
    expect(edited.extraFields.Extra).toBe('');
    expect(edited.back).toBe('');
  });

  it('Bug 1: strips legacy Front/Back mirrors on Cloze edit and updates cardDisplayFront/cardDisplayBack', () => {
    const legacyClozeCard: EditableReviewCard = {
      front: '旧正面 {{c1::旧答案}}',
      back: '旧补充',
      text: '旧正面 {{c1::旧答案}}',
      extraFields: {
        Text: '旧正面 {{c1::旧答案}}',
        Extra: '旧补充',
        Front: '旧正面 {{c1::旧答案}}',
        Back: '旧补充',
      },
    };
    const edited = applyReviewCardEdit(legacyClozeCard, {
      front: '新正面 {{c1::新答案}}',
      back: '新补充说明',
    });
    expect(edited.extraFields.Text).toBe('新正面 {{c1::新答案}}');
    expect(edited.extraFields.Extra).toBe('新补充说明');
    expect(edited.extraFields.Front).toBeUndefined();
    expect(edited.extraFields.Back).toBeUndefined();

    const updatedCard = {
      front: edited.front,
      back: edited.back,
      text: edited.text,
      extra_fields: edited.extraFields,
    };
    expect(cardDisplayFront(updatedCard)).toBe('新正面 […]');
    expect(cardDisplayBack(updatedCard)).toBe('新补充说明');
  });

  it('writes edits to the original Anki Back Extra field, including an intentional blank', () => {
    const front = '光反应生成{{c1::ATP}}和{{c2::NADPH}}';
    const card: EditableReviewCard = {
      front, text: front, back: '产物',
      extraFields: { 'Back Extra': '产物', AnkiCardOrd: '1', AnkiModelId: '100', _anki_fields: '["Text","Back Extra"]' },
    };
    const edited = applyReviewCardEdit(card, { front, back: '光反应的两种产物' });
    expect(edited.extraFields).toMatchObject({ Text: front, 'Back Extra': '光反应的两种产物' });
    expect(edited.extraFields.Extra).toBeUndefined();
    expect(getReviewCardEditValues(edited)).toEqual({ front, back: '光反应的两种产物' });
    const cleared = applyReviewCardEdit(edited, { front, back: '' });
    expect(cleared.extraFields['Back Extra']).toBe('');
    expect(getReviewCardEditValues(cleared)).toEqual({ front, back: '' });
  });

  it('keeps all deletions on a collapsed APKG note when editing the prompt', () => {
    const text = '{{C02::甲}} 和 {{c7::乙}}';
    const front = text.replace('和', '或');
    const edited = applyReviewCardEdit({
      front: text, text, back: '', extraFields: { AnkiCardOrd: '1', AnkiCardScope: 'note', Text: text },
    }, { front, back: '' });
    expect(edited).toMatchObject({ front, text: front, extraFields: { Text: front } });
    expect(cardDisplayFront(edited)).toBe('[…] 或 […]');
  });

  it('re-focuses front/text by AnkiCardOrd when editing multi-ordinal Cloze siblings to prevent unique constraint collisions', () => {
    const editedFullNote = '{{c1::Mitochondria}} generates {{c2::ATP}} via oxidative phosphorylation.';
    const sibling0: EditableReviewCard = {
      ankiCardId: 'cloze-sib-0',
      front: '{{c1::Mitochondria}} produces ATP.',
      back: 'Old extra',
      text: '{{c1::Mitochondria}} produces ATP.',
      extraFields: {
        Text: '{{c1::Mitochondria}} produces {{c2::ATP}}.',
        Extra: 'Old extra',
        AnkiCardOrd: '0',
        _note_key: 'cloze_note_1',
      },
    };
    const sibling1: EditableReviewCard = {
      ankiCardId: 'cloze-sib-1',
      front: 'Mitochondria produces {{c2::ATP}}.',
      back: 'Old extra',
      text: 'Mitochondria produces {{c2::ATP}}.',
      extraFields: {
        Text: '{{c1::Mitochondria}} produces {{c2::ATP}}.',
        Extra: 'Old extra',
        AnkiCardOrd: '1',
        _note_key: 'cloze_note_1',
      },
    };

    const edit0 = applyReviewCardEdit(sibling0, { front: editedFullNote, back: 'Updated extra' });
    const edit1 = applyReviewCardEdit(sibling1, { front: editedFullNote, back: 'Updated extra' });

    expect(edit0.front).toBe('{{c1::Mitochondria}} generates ATP via oxidative phosphorylation.');
    expect(edit0.text).toBe(edit0.front);
    expect(edit0.extraFields.Text).toBe(editedFullNote);

    expect(edit1.front).toBe('Mitochondria generates {{c2::ATP}} via oxidative phosphorylation.');
    expect(edit1.text).toBe(edit1.front);
    expect(edit1.extraFields.Text).toBe(editedFullNote);

    expect(edit0.front).not.toBe(edit1.front);
  });
});

it('removes a sentence stop immediately before a Chinese list separator', () => {
  expect(normalizeReviewBackPunctuation('第一段。；第二段. ；3.5；最后一段。')).toBe('第一段；第二段；3.5；最后一段。');
});
