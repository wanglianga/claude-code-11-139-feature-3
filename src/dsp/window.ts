/**
 * 分析与合成共用的 sin² 窗：
 *   w[j] = sin²(π (j + 0.5) / N),  j = 0 .. N-1
 *
 * 注意该窗在 50% 跳距下并非严格 COLA（w² 之和不为常数），
 * 因此合成端按每个输出位置实际的 Σw² 逐样本归一化来保证精确重建。
 */
export function sineSquaredWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    const s = Math.sin((Math.PI * (j + 0.5)) / n);
    w[j] = s * s;
  }
  return w;
}
