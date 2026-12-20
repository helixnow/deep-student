/** The host can return a translation key followed by a native error detail. */
export function formatChatAnkiError(error: string, translate: (key: string) => string): string {
  if (!error.startsWith('blocks.ankiCards.errors.')) return error;
  const separator = error.indexOf(': ');
  const key = separator < 0 ? error : error.slice(0, separator);
  const label = translate(key);
  if (!label || label === key) return error;
  return separator < 0 ? label : label + error.slice(separator);
}
