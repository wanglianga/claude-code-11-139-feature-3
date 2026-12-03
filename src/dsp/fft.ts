import type { FftCounters } from './types';

/**
 * 迭代版基 2 Cooley–Tukey FFT，原地作用于分离的 re/im 数组。
 *
 * 正变换（inverse=false）为未归一的负指数 DFT：
 *   X[k] = Σ_j x[j] · e^(-i 2π k j / N)
 * 逆变换（inverse=true）使用正指数，并在末尾对每个元素除以 N：
 *   x[j] = (1/N) Σ_k X[k] · e^(+i 2π k j / N)
 *
 * N 必须是 2 的幂且 >= 2。计数对象可选，用于向用户呈现真实计算量。
 */
export function fftRadix2(
  re: Float64Array,
  im: Float64Array,
  inverse: boolean,
  counters?: FftCounters,
): void {
  const n = re.length;
  if (n !== im.length) throw new Error('re/im 长度不一致');
  if (n < 2 || (n & (n - 1)) !== 0) {
    throw new Error(`基 2 FFT 要求长度为 2 的幂，收到 N=${n}`);
  }

  // —— 准备工作 1：位反转置换 ——
  let swaps = 0;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
      swaps++;
    }
  }

  // 负指数取 -1，逆变换取 +1
  const sign = inverse ? 1 : -1;
  let butterflies = 0;
  let twiddleMultiplies = 0;

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    // 准备工作 2：本级主旋转因子 wLen = e^(±i2π/len)
    const wLenRe = Math.cos(angle);
    const wLenIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      // 旋转因子从 1 开始递推：w ← w · wLen
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = i + k + half;

        // t = w · X[b]（1 次复数乘法）
        const tRe = wRe * re[b] - wIm * im[b];
        const tIm = wRe * im[b] + wIm * re[b];

        // 蝶式分流（2 次复数加法：一加一减）
        re[b] = re[a] - tRe;
        im[b] = im[a] - tIm;
        re[a] = re[a] + tRe;
        im[a] = im[a] + tIm;
        butterflies++;

        // 递推下一个旋转因子（准备工作的复数乘法）
        const nextRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextRe;
        twiddleMultiplies++;
      }
    }
  }

  if (inverse) {
    // 逆变换统一除以 N
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }

  if (counters) {
    counters.bitReversalSwaps += swaps;
    counters.butterflies += butterflies;
    counters.complexMultiplies += butterflies;
    counters.complexAdds += butterflies * 2;
    counters.twiddleMultiplies += twiddleMultiplies;
  }
}

/** 新建一个全零计数对象 */
export function zeroCounters(): FftCounters {
  return {
    butterflies: 0,
    complexMultiplies: 0,
    complexAdds: 0,
    bitReversalSwaps: 0,
    twiddleMultiplies: 0,
  };
}

/**
 * 逐项 DFT（O(N²)），仅用于测试中与 FFT 结果交叉校验，
 * 不作为工作台的实际变换路径。
 */
export function dftDirect(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  const outRe = new Float64Array(n);
  const outIm = new Float64Array(n);
  const sign = inverse ? 1 : -1;
  for (let k = 0; k < n; k++) {
    let sumRe = 0;
    let sumIm = 0;
    for (let j = 0; j < n; j++) {
      const angle = (sign * 2 * Math.PI * k * j) / n;
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      sumRe += re[j] * c - im[j] * s;
      sumIm += re[j] * s + im[j] * c;
    }
    if (inverse) {
      sumRe /= n;
      sumIm /= n;
    }
    outRe[k] = sumRe;
    outIm[k] = sumIm;
  }
  re.set(outRe);
  im.set(outIm);
}
