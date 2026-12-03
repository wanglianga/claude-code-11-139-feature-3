import type { AnalysisResult } from './stft';

/**
 * 绘图用幅度矩阵：M 帧 × (N/2+1) 个非负频率箱，
 * 存线性幅度 |X[k]|（界面再做对数映射着色），不做任何会改变数据的平滑。
 */
export interface MagnitudeGrid {
  magnitudes: Float32Array;
  frameCount: number;
  binCount: number; // N/2 + 1
  n: number;
  /** 每箱带宽 Hz */
  binHz: number;
  /** 每帧时长 s（= 跳距 / 采样率） */
  frameSeconds: number;
}

export function buildMagnitudeGrid(analysis: AnalysisResult, sampleRate: number): MagnitudeGrid {
  const m = analysis.frames.length;
  const bins = (analysis.n >> 1) + 1;
  const magnitudes = new Float32Array(m * bins);
  for (let f = 0; f < m; f++) {
    const { re, im } = analysis.frames[f];
    const row = f * bins;
    for (let k = 0; k < bins; k++) {
      magnitudes[row + k] = Math.hypot(re[k], im[k]);
    }
  }
  return {
    magnitudes,
    frameCount: m,
    binCount: bins,
    n: analysis.n,
    binHz: sampleRate / analysis.n,
    frameSeconds: analysis.hop / sampleRate,
  };
}

/** 对数着色归一化：把线性幅度压到 [0,1]，固定参考满幅 1 */
export function magnitudeToShade(linear: number, floorDb = -96): number {
  if (linear <= 0) return 0;
  const db = 20 * Math.log10(linear);
  const v = (db - floorDb) / -floorDb;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
