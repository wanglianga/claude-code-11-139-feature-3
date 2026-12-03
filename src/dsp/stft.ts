import { fftRadix2, zeroCounters } from './fft';
import type { ComplexFrame, ComputeReport, FftCounters, WorkArrayInfo } from './types';
import { sineSquaredWindow } from './window';
import { applyMaskToFrame, type MaskGrid } from './mask';

/**
 * 帧起点序列：从 -N/2 开始，按跳距 h=N/2 递增，
 * 最后一个起点仍与源区间 [0, L) 相交（即 s <= L-1），源外补零。
 */
export function frameStartsFor(length: number, n: number): Int32Array {
  const hop = n >> 1;
  if (length <= 0) return new Int32Array(0);
  const lastM = Math.floor((length - 1 + hop) / hop);
  const starts = new Int32Array(lastM + 1);
  for (let m = 0; m <= lastM; m++) {
    starts[m] = -hop + m * hop;
  }
  return starts;
}

export interface AnalysisResult {
  n: number;
  hop: number;
  sourceLength: number;
  starts: Int32Array;
  window: Float64Array;
  /** 全部帧的完整复数谱（含负频率箱），M 帧 × N */
  frames: ComplexFrame[];
  counters: FftCounters;
}

/**
 * STFT 分析：逐帧取源（源外补零）→ 乘 sin² 窗 → 未归一负指数 DFT。
 */
export function analyze(samples: Float64Array, n: number): AnalysisResult {
  const hop = n >> 1;
  const starts = frameStartsFor(samples.length, n);
  const w = sineSquaredWindow(n);
  const counters = zeroCounters();
  const frames: ComplexFrame[] = new Array(starts.length);

  for (let m = 0; m < starts.length; m++) {
    const s = starts[m];
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let j = 0; j < n; j++) {
      const idx = s + j;
      if (idx >= 0 && idx < samples.length) {
        re[j] = samples[idx] * w[j]; // 加窗是准备阶段的实数乘法
      }
    }
    fftRadix2(re, im, false, counters);
    frames[m] = { re, im };
  }

  return { n, hop, sourceLength: samples.length, starts, window: w, frames, counters };
}

export interface SynthesisResult {
  /** 裁回原长 L 的重建样本 */
  output: Float64Array;
  counters: FftCounters;
  /** 合成端实际使用的每位置 Σw²（裁剪前全长），诊断用 */
  w2Sum: Float64Array;
}

/**
 * WOLA 合成：
 * 每帧 IDFT（内部已除 N）→ 乘 w → 重叠相加；
 * 同时累计每位置的 Σw²，最后逐样本除以该值，再裁回原长 L。
 *
 * 输入帧会被原地修改（合成即消费），调用方如需保留分析稿请先复制。
 */
export function synthesize(
  frames: ComplexFrame[],
  starts: Int32Array,
  w: Float64Array,
  n: number,
  sourceLength: number,
): SynthesisResult {
  const counters = zeroCounters();
  const acc = new Float64Array(sourceLength + n);
  const w2Sum = new Float64Array(sourceLength + n);
  const w2 = new Float64Array(n);
  for (let j = 0; j < n; j++) w2[j] = w[j] * w[j];

  for (let m = 0; m < frames.length; m++) {
    const s = starts[m];
    const { re, im } = frames[m];
    fftRadix2(re, im, true, counters); // 逆变换，内部完成 1/N
    for (let j = 0; j < n; j++) {
      const idx = s + j;
      if (idx < 0) continue;
      acc[idx] += re[j] * w[j];
      w2Sum[idx] += w2[j];
    }
  }

  const output = new Float64Array(sourceLength);
  for (let i = 0; i < sourceLength; i++) {
    // 每个被源覆盖的位置至少有一帧相交，w2Sum 必为正
    output[i] = acc[i] / w2Sum[i];
  }
  return { output, counters, w2Sum };
}

export interface RebuildResult {
  output: Float64Array;
  analysis: AnalysisResult;
  forwardCounters: FftCounters;
  inverseCounters: FftCounters;
  report: ComputeReport;
}

/**
 * 一条完整链路：分析 → 按掩码复制并修改谱格 → 合成。
 * 掩码全为 1 时即旁路重建。
 */
export function rebuild(
  samples: Float64Array,
  n: number,
  mask: MaskGrid | null,
): RebuildResult {
  const analysis = analyze(samples, n);
  const { frames, starts, window, sourceLength, counters: forwardCounters } = analysis;

  const edited: ComplexFrame[] = new Array(frames.length);
  for (let m = 0; m < frames.length; m++) {
    const re = new Float64Array(frames[m].re);
    const im = new Float64Array(frames[m].im);
    if (mask) applyMaskToFrame(re, im, m, mask);
    edited[m] = { re, im };
  }

  const synth = synthesize(edited, starts, window, n, sourceLength);
  const inverseCounters = synth.counters;

  return {
    output: synth.output,
    analysis,
    forwardCounters,
    inverseCounters,
    report: buildReport(n, samples.length, starts.length, forwardCounters, inverseCounters),
  };
}

/**
 * 由真实计数与实际存活数组构造计算量报告。
 * 呈现复数乘加、准备工作与峰值工作数组，而非绘图帧率。
 */
export function buildReport(
  n: number,
  sourceLength: number,
  frameCount: number,
  fwd: FftCounters,
  inv: FftCounters,
): ComputeReport {
  const hop = n >> 1;
  const totalButterflies = fwd.butterflies + inv.butterflies;
  const totalComplexMultiplies = fwd.complexMultiplies + inv.complexMultiplies;
  const totalComplexAdds = fwd.complexAdds + inv.complexAdds;
  const totalSwaps = fwd.bitReversalSwaps + inv.bitReversalSwaps;
  const totalTwiddle = fwd.twiddleMultiplies + inv.twiddleMultiplies;
  const log2n = Math.log2(n);

  const peakWorkArrays: WorkArrayInfo[] = [
    { name: '分析谱存储 re/im（全部帧）', elements: frameCount * 2 * n, bytes: frameCount * 2 * n * 8 },
    { name: '重叠累加器 acc', elements: sourceLength + n, bytes: (sourceLength + n) * 8 },
    { name: '窗平方和 w2Sum', elements: sourceLength + n, bytes: (sourceLength + n) * 8 },
    { name: 'sin² 窗 w 与 w²', elements: 2 * n, bytes: 2 * n * 8 },
    { name: '单帧工作数组 re/im', elements: 2 * n, bytes: 2 * n * 8 },
  ];
  const peakBytes = peakWorkArrays.reduce((s, a) => s + a.bytes, 0);

  return {
    algorithm: 'fft-radix2-cooley-tukey',
    N: n,
    hop,
    frameCount,
    sourceLength,
    totalButterflies,
    totalComplexMultiplies,
    totalComplexAdds,
    totalBitReversalSwaps: totalSwaps,
    totalTwiddleMultiplies: totalTwiddle,
    windowMultiplies: frameCount * n,
    inverseScaling: frameCount * n,
    overlapAdds: frameCount * n,
    preparations: [
      `预计算 sin² 窗 w[j]=sin²(π(j+0.5)/N)，共 ${n} 个实数`,
      `帧起点从 -N/2=${-hop} 起、跳距 ${hop}，共 ${frameCount} 帧，源外位置补零`,
      '每帧 FFT 前做位反转置换（实测交换 ' + totalSwaps + ' 次）',
      '旋转因子不预存表，按 w ← w·e^(±i2π/len) 逐蝶递推（实测递推乘法 ' + totalTwiddle + ' 次）',
      `每蝶 1 次复数乘法 + 2 次复数加法；单 FFT 蝶数 N/2·log₂N = ${(n >> 1) * log2n}`,
      `逆变换末尾逐元素除以 N，共 ${frameCount * n} 次实数除法`,
      `合成端累计 Σw² 并逐样本归一，最后裁回原长 ${sourceLength}`,
    ],
    peakWorkArrays,
    peakBytes,
    directDftMacsPerFrame: n * n,
  };
}

/** 帧 m 在源样本坐标下的实际支撑（相交区间），用于界面提示谱格不是音频硬边界 */
export function frameSupport(m: number, starts: Int32Array, n: number, length: number): [number, number] {
  const s = starts[m];
  return [Math.max(0, s), Math.min(length - 1, s + n - 1)];
}
