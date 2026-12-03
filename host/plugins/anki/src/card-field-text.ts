const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  apos: "'", quot: '"', nbsp: ' ', amp: '&', lt: '<', gt: '>',
};

// Match math first so tag-like text and escapes inside a formula stay intact.
const FIELD_TOKEN = /(?<![\\$])(?:\$\$(?:[^\\$]|\\[\s\S]|\$(?!\$))*\$\$|\$(?!\$)(?:[^\\$\r\n]|\\[^\r\n])+\$)|\\\((?:[^\\]|\\[^()])*\\\)|<\/?(em|i|b|strong|u|span|br|p|div)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>|&(#x[0-9a-f]+|#\d+|apos|quot|nbsp|amp|lt|gt);|<(?<hidden>style|script)(?=[\s>])(?:[^<>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\k<hidden>\s*>|$)/gi;

function decodeEntity(entity: string, reference: string): string {
  if (!entity.startsWith('#')) return NAMED_ENTITIES[entity.toLowerCase()] ?? reference;
  const hex = entity[1]?.toLowerCase() === 'x';
  const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
  if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return reference;
  return codePoint === 160 ? ' ' : String.fromCodePoint(codePoint);
}

/** Plain-text projection of common Anki formatting, with cloze markers intact. */
export function ankiCardFieldPlainText(value: string): string {
  if (!/[<&]/.test(value)) return value;
  let output = '';
  let end = 0;
  let blockBreak = false;
  const append = (text: string): void => {
    if (blockBreak) text = text.trimStart();
    if (text === '') return;
    if (blockBreak && output !== '' && !output.endsWith('\n')) output += '\n';
    output += text;
    blockBreak = false;
  };
  for (const match of value.matchAll(FIELD_TOKEN)) {
    const [token, tag, entity] = match;
    append(value.slice(end, match.index));
    switch (tag?.toLowerCase()) {
      case 'br':
        output += '\n';
        blockBreak = false;
        break;
      case 'p':
      case 'div':
        blockBreak = true;
        break;
      case undefined:
        if (!match.groups?.hidden) append(entity === undefined ? token : decodeEntity(entity, token));
        break;
    }
    end = match.index + token.length;
  }
  append(value.slice(end));
  return output;
}

const UUID_VALUE = /^(?:urn:uuid:)?(?:\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const ANSWER_FIELDS = [
  'back', 'answer', '答案', 'definition', '定义', '释义', 'meaning', 'translation', '翻译', 'gloss', 'detail',
];

function answerFieldRank(name: string): number {
  const key = name.toLowerCase().replace(/[\s_-]/g, '').replace(/\d+$/, '');
  const rank = ANSWER_FIELDS.indexOf(key);
  return rank >= 0 ? rank : ANSWER_FIELDS.indexOf(key.replace(/s$/, ''));
}

export function isAnkiAnswerField(name: string): boolean {
  return answerFieldRank(name) >= 0;
}

export function isAnkiPlaceholder(value: string): boolean {
  const text = ankiCardFieldPlainText(value).trim();
  return text === '' || UUID_VALUE.test(text);
}

/** An unmapped model may use field order. A mapped but empty answer must stay empty. */
export function namedAnkiAnswer(fields: Iterable<readonly [string, string]>): string | undefined {
  let best: string | undefined;
  let bestRank = ANSWER_FIELDS.length;
  for (const [name, value] of fields) {
    const rank = answerFieldRank(name);
    if (rank < 0 || rank >= bestRank) continue;
    best ??= '';
    if (isAnkiPlaceholder(value)) continue;
    best = value;
    bestRank = rank;
    if (rank === 0) break;
  }
  return best;
}

export function readableAnkiBack(back: string, fields: Iterable<readonly [string, string]>): string {
  return isAnkiPlaceholder(back) ? namedAnkiAnswer(fields) ?? '' : back;
}
