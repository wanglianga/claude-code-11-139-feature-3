import { analyze, buildReport, rebuild } from '../dsp/stft';
import { buildMagnitudeGrid } from '../dsp/spectrum';
import { MaskGrid, type MaskEdit } from '../dsp/mask';
import type { FrameSize } from '../dsp/types';
import type { AnalyzeOutcome, DspPort, RebuildOutcome } from './ports';

interface Held {
  samples: Float64Array;
  sampleRate: number;
}

/**
 * 进程内端口：直接调用 DSP 模块。
 * 供单元测试使用，也作为 Worker 不可用时的回退路径；
 * 与 dsp.worker.ts 保持同一套算法与解码规则。
 */
export class InProcessDspPort implements DspPort {
  private sources = new Map<number, Held>();

  async loadSource(sourceId: number, ints: Int16Array, sampleRate: number): Promise<void> {
    const samples = new Float64Array(ints.length);
    for (let i = 0; i < ints.length; i++) samples[i] = ints[i] / 32768;
    this.sources.set(sourceId, { samples, sampleRate });
  }

  async analyze(sourceId: number, frameSize: FrameSize): Promise<AnalyzeOutcome> {
    const held = this.require(sourceId);
    const analysis = analyze(held.samples, frameSize);
    const mag = buildMagnitudeGrid(analysis, held.sampleRate);
    // 同 N 正/逆 FFT 操作数相同，用分析计数合成报告，避免重复完整重建
    const report = buildReport(
      frameSize,
      held.samples.length,
      analysis.frames.length,
      analysis.counters,
      analysis.counters,
    );
    return {
      grid: {
        magnitudes: mag.magnitudes,
        frameCount: mag.frameCount,
        binCount: mag.binCount,
        n: mag.n,
        hop: analysis.hop,
        binHz: mag.binHz,
        frameSeconds: mag.frameSeconds,
        starts: analysis.starts,
      },
      report,
    };
  }

  async rebuild(sourceId: number, frameSize: FrameSize, edits: MaskEdit[]): Promise<RebuildOutcome> {
    const held = this.require(sourceId);
    const analysis = analyze(held.samples, frameSize);
    const mask = MaskGrid.fromEdits(analysis.frames.length, frameSize, edits);
    const result = rebuild(held.samples, frameSize, mask);
    return { output: result.output, report: result.report };
  }

  async dispose(sourceId: number): Promise<void> {
    this.sources.delete(sourceId);
  }

  private require(id: number): Held {
    const held = this.sources.get(id);
    if (!held) throw new Error(`未知 sourceId=${id}`);
    return held;
  }
}
