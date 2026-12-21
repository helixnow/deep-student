/** Host runtimes may bypass the HTTP adapter. Validate the actual f32 payload
 * before associating it with a chunk, including across request boundaries. */
export function checkedEmbeddingBatch(
  vectors: readonly number[][],
  count: number,
  dimension?: number,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`嵌入数量不匹配: expected ${count}, got ${vectors?.length ?? 0}`);
  }
  let dim = dimension;
  return Array.from(vectors, (vector, index) => {
    if (!Array.isArray(vector) || vector.length === 0) throw new Error('嵌入向量维度无效');
    dim ??= vector.length;
    if (vector.length !== dim) throw new Error(`嵌入维度不一致: 期望 ${dim}, 第 ${index} 个向量为 ${vector.length}`);
    let normSquared = 0;
    const rounded = Array.from(vector, value => {
      if (!Number.isFinite(value)) throw new Error('嵌入向量包含无效数值');
      const coordinate = Math.fround(value);
      normSquared += coordinate * coordinate;
      return coordinate;
    });
    if (normSquared <= 1e-16 || !Number.isFinite(Math.fround(normSquared))) {
      throw new Error('嵌入向量范数无效');
    }
    return rounded;
  });
}
