import { expect, it, vi } from 'vitest';
import { filterExportableCards, validateCardsForExport, type ExportableCardLike } from '../exportNormalize';

vi.mock('@/utils/i18n', () => ({ t: (key: string) => key }));

it('does not count bookkeeping as APKG content and keeps custom fields and image occlusion', () => {
  const cards: ExportableCardLike[] = [
    { id: 'metadata', extra_fields: { _source_origin: 'manual', _deck: '词汇', _anki_guid: 'id', AnkiNoteId: '32', AnkiCardOrd: '0', AnkiFsrs: '{}' } },
    { id: 'schedule', fields: { ankischeDType: '2', AnkiDue: '3', Front: '  ' } },
    { id: 'custom', fields: { AnkiExample: '译文' } },
    { id: 'mask', extra_fields: { _occlusion: JSON.stringify({ imageRef: 'vfs://mask', boxes: [{ x: 0, y: 0, w: 1, h: 1 }] }) } },
    { id: 'extra', extra_fields: { Extra: 'a hint' } },
    { id: 'cloze', text: '{{c2::雪}}', extra_fields: { _occlusion_target: '2' } },
  ];
  const result = validateCardsForExport(cards);
  expect(filterExportableCards(cards, result).map(card => card.id)).toEqual(['custom', 'mask', 'extra', 'cloze']);
  expect(result.issues.filter(i => i.code === 'empty_card').map(i => i.cardId)).toEqual(['metadata', 'schedule']);
});
