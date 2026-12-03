/**
 * 代码生成的测试信号：双音、短脉冲、线性扫频。
 * 均输出 [-1,1] 内的 Float64 样本，随后由 wav.ts 量化为 16 位 PCM WAV，
 * 工作台再按统一入口读回，保证生成与读取走同一条编解码路径。
 */

export interface GeneratedSignal {
  samples: Float64Array;
  sampleRate: number;
  label: string;
}

function secondsToLength(seconds: number, sampleRate: number): number {
  return Math.max(1, Math.round(seconds * sampleRate));
}

/**
 * 双音：两个正弦叠加，模拟持续窄带啸声。
 * 默认 440 Hz 与 3000 Hz，各 0.4 幅值（峰值和 0.8，不超幅）。
 */
export function generateDualTone(
  sampleRate = 44100,
  seconds = 1,
  f1 = 440,
  f2 = 3000,
  amp = 0.4,
): GeneratedSignal {
  const len = secondsToLength(seconds, sampleRate);
  const samples = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    samples[i] = amp * Math.sin(2 * Math.PI * f1 * t) + amp * Math.sin(2 * Math.PI * f2 * t);
  }
  return { samples, sampleRate, label: `双音 ${f1}Hz+${f2}Hz` };
}

/**
 * 短脉冲：在首、尾各放一个单位脉冲（中间留静音），
 * 用于检验帧起点从 -N/2 开始、末帧与源相交时的边界重建。
 */
export function generateShortPulses(
  sampleRate = 44100,
  seconds = 1,
  amp = 0.9,
): GeneratedSignal {
  const len = secondsToLength(seconds, sampleRate);
  const samples = new Float64Array(len);
  samples[0] = amp;
  if (len > 1) samples[len - 1] = amp;
  return { samples, sampleRate, label: '首尾短脉冲' };
}

/**
 * 线性扫频：瞬时频率从 f0 线性变化到 f1。
 * x(t) = sin(2π(f0 t + (f1-f0) t² / (2T)))
 */
export function generateSweep(
  sampleRate = 44100,
  seconds = 1,
  f0 = 200,
  f1 = 8000,
  amp = 0.5,
): GeneratedSignal {
  const len = secondsToLength(seconds, sampleRate);
  const samples = new Float64Array(len);
  const duration = len / sampleRate;
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * duration));
    samples[i] = amp * Math.sin(phase);
  }
  return { samples, sampleRate, label: `扫频 ${f0}→${f1}Hz` };
}

/** 全静音：单独的边界源 */
export function generateSilence(sampleRate = 44100, seconds = 0.5): GeneratedSignal {
  const len = secondsToLength(seconds, sampleRate);
  return { samples: new Float64Array(len), sampleRate, label: '全静音' };
}
