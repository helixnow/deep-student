const INTERNAL_CARD_BOOKKEEPING_KEYS = new Set([
  'ankicardord',
  'ankinoteid',
  'ankicardid',
  'ankimodelid',
  'ankicardscope',
  'ankiivl',
  'ankireps',
  'ankischedtype',
  'ankilapses',
  'ankifactor',
  'ankidue',
  'ankiqueue',
  'ankileft',
  'sourcenodeid',
  'sourcemindmapid',
  'sourcedocumentid',
  'sourcesessionid',
  'sourcemessageid',
  'sourceanchor',
  'sourceanchoruri',
  'sourceblockid',
]);

/** 过滤内部元数据字段（`_qa_flags` / `_original_generation` / `_deck` 等下划线字段，以及大小写不敏感的 Anki 调度与内部溯源键）。 */
export function isInternalCardField(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed || trimmed.startsWith('_')) return true;
  return INTERNAL_CARD_BOOKKEEPING_KEYS.has(trimmed.toLowerCase());
}
