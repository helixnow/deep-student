/** JSON scalars are display text in Word and PowerPoint, including numeric zero. */
export function tableCellText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return String(value);
  return '';
}
