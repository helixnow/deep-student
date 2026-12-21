/**
 * 增强 Anki 命令的纯逻辑（`src/cmd/enhanced_anki.rs:16-77`）：
 * Cloze 占位符识别与卡片更新前校验。
 */
import type { AnkiCard } from '../../../../contracts/ipc/generated/_shared.ts';
import { extractClozeIndices } from '../../../../contracts/anki-cloze.ts';

/** 与卡面一致，仅有实际答案的挖空允许缺省背面。 */
export function hasValidClozeMarker(text: string): boolean {
  return extractClozeIndices(text).length > 0;
}

/** 仅折叠 ASCII 大小写（Rust `eq_ignore_ascii_case`）。 */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

/** `enhanced_anki.rs:58-64`：`text` 字段、`extra_fields` 中的 `Text`、或 `front`。 */
export function hasValidClozeText(card: Pick<AnkiCard, 'text' | 'extra_fields' | 'front'>): boolean {
  if (card.text !== null && hasValidClozeMarker(card.text)) return true;
  for (const [field, value] of Object.entries(card.extra_fields)) {
    if (asciiLower(field.trim()) === 'text' && hasValidClozeMarker(value)) return true;
  }
  return hasValidClozeMarker(card.front);
}

/**
 * `enhanced_anki.rs:66-77`：Cloze 的 Text 是有效内容时允许空 back；
 * 其余情况必须同时有正反面。返回错误文案（`AppError::validation`），通过返回 null。
 */
export function validateAnkiCardUpdate(card: Pick<AnkiCard, 'text' | 'extra_fields' | 'front' | 'back'>): string | null {
  if (hasValidClozeText(card)) return null;
  if (card.front.trim().length === 0) return '卡片正面不能为空';
  if (card.back.trim().length === 0) return '卡片背面不能为空';
  return null;
}
