import type { ComputeReport, FrameSize } from '../dsp/types';
import type { GridPayload } from './protocol';
import type { MaskEdit } from '../dsp/mask';

export interface AnalyzeOutcome {
  grid: GridPayload;
  report: ComputeReport;
}

export interface RebuildOutcome {
  output: Float64Array;
  report: ComputeReport;
}

/**
 * DSP 计算端口：浏览器由 Worker 实现，测试由进程内同算法实现。
 * 端口不做过期判断——过期防护在 Store 的 JobTracker 中完成。
 */
export interface DspPort {
  loadSource(sourceId: number, ints: Int16Array, sampleRate: number, label: string): Promise<void>;
  analyze(sourceId: number, frameSize: FrameSize): Promise<AnalyzeOutcome>;
  rebuild(
    sourceId: number,
    frameSize: FrameSize,
    edits: MaskEdit[],
  ): Promise<RebuildOutcome>;
  dispose(sourceId: number): Promise<void>;
}
