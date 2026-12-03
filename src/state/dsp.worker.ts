import { analyze, buildReport, rebuild as rebuildSignal, type AnalysisResult } from '../dsp/stft';
import { buildMagnitudeGrid } from '../dsp/spectrum';
import type { FrameSize } from '../dsp/types';
import { MaskGrid } from '../dsp/mask';
import type {
  AnalyzeResponse,
  RebuildResponse,
  WorkerRequest,
  WorkerResponse,
} from './protocol';

interface HeldSource {
  samples: Float64Array;
  sampleRate: number;
  label: string;
}

const sources = new Map<number, HeldSource>();
/** 按 sourceId:N 缓存分析结果，刷写/确认时避免重复正变换 */
const analysisCache = new Map<string, AnalysisResult>();
const cacheKey = (sourceId: number, n: number) => `${sourceId}:${n}`;

function post(msg: WorkerResponse): void {
  (self as unknown as Worker).postMessage(msg);
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.type === 'loadSource') {
      const samples = new Float64Array(req.ints.length);
      for (let i = 0; i < req.ints.length; i++) {
        samples[i] = req.ints[i] / 32768; // 与 WAV 读取完全一致的解码规则
      }
      sources.set(req.sourceId, { samples, sampleRate: req.sampleRate, label: req.label });
      // 新源使所有缓存分析失效
      for (const key of analysisCache.keys()) {
        if (key.startsWith(`${req.sourceId}:`)) analysisCache.delete(key);
      }
      return;
    }

    if (req.type === 'dispose') {
      sources.delete(req.sourceId);
      for (const key of analysisCache.keys()) {
        if (key.startsWith(`${req.sourceId}:`)) analysisCache.delete(key);
      }
      return;
    }

    const source = sources.get(req.sourceId);
    if (!source) throw new Error(`Worker 中不存在 sourceId=${req.sourceId}`);
    const n = req.frameSize as FrameSize;
    const key = cacheKey(req.sourceId, n);
    let analysis = analysisCache.get(key);
    if (!analysis) {
      analysis = analyze(source.samples, n);
      analysisCache.set(key, analysis);
    }

    if (req.type === 'analyze') {
      const grid0 = buildMagnitudeGrid(analysis, source.sampleRate);
      // 同 N 的逆 FFT 与正 FFT 蝶数/交换/旋转因子操作数完全相同（仅多 1/N 除法），
      // 直接用本次分析的真实计数合成报告，避免再跑一遍完整重建。
      const report = buildReport(
        n,
        source.samples.length,
        analysis.frames.length,
        analysis.counters,
        analysis.counters,
      );
      const res: AnalyzeResponse = {
        type: 'analyzeDone',
        jobId: req.jobId,
        sourceId: req.sourceId,
        frameSize: n,
        grid: {
          magnitudes: grid0.magnitudes,
          frameCount: grid0.frameCount,
          binCount: grid0.binCount,
          n: grid0.n,
          hop: analysis.hop,
          binHz: grid0.binHz,
          frameSeconds: grid0.frameSeconds,
          starts: analysis.starts,
        },
        report,
      };
      (self as unknown as Worker).postMessage(res, { transfer: [res.grid.magnitudes.buffer] });
      return;
    }

    if (req.type === 'rebuild') {
      const mask = MaskGrid.fromEdits(analysis.frames.length, n, req.edits);
      const result = rebuildSignal(source.samples, n, mask);
      const res: RebuildResponse = {
        type: 'rebuildDone',
        jobId: req.jobId,
        sourceId: req.sourceId,
        frameSize: n,
        output: result.output,
        report: result.report,
      };
      (self as unknown as Worker).postMessage(res, { transfer: [res.output.buffer] });
      return;
    }
  } catch (err) {
    post({ type: 'error', jobId: 'jobId' in req ? req.jobId : undefined, message: (err as Error).message });
  }
};
