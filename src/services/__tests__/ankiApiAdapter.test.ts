import { expect, it, vi } from 'vitest';
import { ankiApiAdapter } from '../ankiApiAdapter';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

it('saves edited template fields together with original per-card provenance', async () => {
  const uri = 'ds-anchor://v1/media/sound?t=5200&end=6400';
  await ankiApiAdapter.saveAnkiCards({
    cards: [{
      front: 'Q', back: 'A', tags: [], images: [],
      fields: { Front: 'Q', Back: 'A', _source_anchor: '' },
      extra_fields: { _source_anchor: uri, Back: 'old', Extra: 'hint' },
    }],
  });
  expect(invoke).toHaveBeenCalledWith('save_anki_cards', {
    request: expect.objectContaining({ cards: [expect.objectContaining({
      fields: { Front: 'Q', Back: 'A', Extra: 'hint', _source_anchor: uri },
    })] }),
  });
});
