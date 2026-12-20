/** 编辑器和模板库都按字段名读取对象。数组、标量和 null 不能作为预览字段。 */
export function parseTemplatePreviewData(source?: string): Record<string, unknown> | null {
  if (!source) return null;
  try {
    const parsed: unknown = JSON.parse(source);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}
