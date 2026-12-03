/**
 * 全局共享类型。
 *
 * 约定：
 * - 源样本一律使用 Float64Array 保存，解码规则为有符号 16 位整数 / 32768。
 * - 频谱帧使用分离的实部/虚部 Float64Array（长度均为 N）。
 */

export const FRAME_SIZES = [256, 512, 1024, 2048] as const;
export type FrameSize = (typeof FRAME_SIZES)[number];

export interface PcmSource {
  /** 源采样率（Hz），工程全程保留，不重采样 */
  sampleRate: number;
  /** 单声道样本，Int16 解码值 / 32768，长度即源长度 L */
  samples: Float64Array;
  /** 量化前的有符号 16 位原值，工程持久化时无损保存 */
  ints: Int16Array;
  /** 来源描述（生成信号类型或 WAV 文件名），仅用于界面展示 */
  label: string;
}

export interface ComplexFrame {
  re: Float64Array;
  im: Float64Array;
}

/** 一次正/逆变换实际发生的复数运算计数（基 2 FFT） */
export interface FftCounters {
  /** 蝶式运算次数；每个蝶式含 1 次复数乘法与 2 次复数加法 */
  butterflies: number;
  /** 蝶式中的复数乘法次数（== butterflies） */
  complexMultiplies: number;
  /** 蝶式中的复数加法次数（== 2 * butterflies） */
  complexAdds: number;
  /** 位反转交换次数 */
  bitReversalSwaps: number;
  /** 旋转因子递推所做的复数乘法次数（准备工作） */
  twiddleMultiplies: number;
}

export interface WorkArrayInfo {
  name: string;
  /** 占用的双精度（8 字节）元素个数 */
  elements: number;
  bytes: number;
}

/** 呈现给用户的计算量报告：复数乘加、准备工作、峰值工作数组 */
export interface ComputeReport {
  algorithm: 'fft-radix2-cooley-tukey';
  N: number;
  hop: number;
  frameCount: number;
  sourceLength: number;
  /** 正变换 + 逆变换合计的复数乘加（蝶式）次数 */
  totalButterflies: number;
  totalComplexMultiplies: number;
  totalComplexAdds: number;
  totalBitReversalSwaps: number;
  totalTwiddleMultiplies: number;
  /** 加窗、1/N 归一、重叠相加等实数运算量（准备/收尾工作） */
  windowMultiplies: number;
  inverseScaling: number;
  overlapAdds: number;
  /** 文字版准备工作清单 */
  preparations: string[];
  /** 峰值时刻同时存活的工作数组 */
  peakWorkArrays: WorkArrayInfo[];
  peakBytes: number;
  /** 若改用逐项 DFT，单帧需要的复数乘加数 N^2，仅作对照 */
  directDftMacsPerFrame: number;
}
