import type { FrameSize } from '../dsp/types';
import type { MaskEdit } from '../dsp/mask';
import type { AnalyzeOutcome, DspPort, RebuildOutcome } from './ports';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * 可控端口：所有 analyze/rebuild 调用挂起，由测试手动放行，
 * 专门验证“旧分析或逆变换晚到不得覆盖新稿”。
 */
export class ControlledDspPort implements DspPort {
  readonly analyzeCalls: Array<{ sourceId: number; frameSize: FrameSize }> = [];
  readonly rebuildCalls: Array<{ sourceId: number; frameSize: FrameSize; edits: MaskEdit[] }> = [];
  private pendingAnalyze: Array<Deferred<AnalyzeOutcome>> = [];
  private pendingRebuild: Array<Deferred<RebuildOutcome>> = [];
  readonly loads: Array<{ sourceId: number; ints: Int16Array }> = [];
  private frameCountFor = (n: number) => 40 + n; // 任意可区分的值
  private grid(n: FrameSize): AnalyzeOutcome['grid'] {
    const bins = n / 2 + 1;
    const m = this.frameCountFor(n);
    return {
      magnitudes: new Float32Array(m * bins).fill(0.01),
      frameCount: m,
      binCount: bins,
      n,
      hop: n / 2,
      binHz: 44100 / n,
      frameSeconds: n / 2 / 44100,
      starts: new Int32Array(m),
    };
  }
  private report(n: FrameSize) {
    return {
      algorithm: 'fft-radix2-cooley-tukey' as const,
      N: n,
      hop: n / 2,
      frameCount: this.frameCountFor(n),
      sourceLength: 1000,
      totalButterflies: 1,
      totalComplexMultiplies: 1,
      totalComplexAdds: 2,
      totalBitReversalSwaps: 0,
      totalTwiddleMultiplies: 0,
      windowMultiplies: 0,
      inverseScaling: 0,
      overlapAdds: 0,
      preparations: [],
      peakWorkArrays: [],
      peakBytes: 0,
      directDftMacsPerFrame: n * n,
    };
  }

  async loadSource(sourceId: number, ints: Int16Array): Promise<void> {
    this.loads.push({ sourceId, ints });
  }

  analyze(sourceId: number, frameSize: FrameSize): Promise<AnalyzeOutcome> {
    this.analyzeCalls.push({ sourceId, frameSize });
    const d = deferred<AnalyzeOutcome>();
    this.pendingAnalyze.push(d);
    return d.promise;
  }

  rebuild(sourceId: number, frameSize: FrameSize, edits: MaskEdit[]): Promise<RebuildOutcome> {
    this.rebuildCalls.push({ sourceId, frameSize, edits });
    const d = deferred<RebuildOutcome>();
    this.pendingRebuild.push(d);
    return d.promise;
  }

  async dispose(): Promise<void> {}

  resolveAnalyze(index = 0): void {
    const call = this.analyzeCalls[index];
    this.pendingAnalyze[index].resolve({ grid: this.grid(call.frameSize), report: this.report(call.frameSize) });
  }

  resolveRebuild(index = 0, output?: Float64Array): void {
    const call = this.rebuildCalls[index];
    this.pendingRebuild[index].resolve({
      output: output ?? new Float64Array(1000).fill(0.5),
      report: this.report(call.frameSize),
    });
  }

  get pendingAnalyzeCount(): number {
    return this.pendingAnalyze.length;
  }
  get pendingRebuildCount(): number {
    return this.pendingRebuild.length;
  }
}
