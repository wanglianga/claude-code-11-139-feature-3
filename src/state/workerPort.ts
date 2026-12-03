import type { FrameSize } from '../dsp/types';
import type { MaskEdit } from '../dsp/mask';
import type {
  AnalyzeResponse,
  RebuildResponse,
  WorkerResponse,
} from './protocol';
import type { AnalyzeOutcome, DspPort, RebuildOutcome } from './ports';

/**
 * 浏览器 Worker 端口：把请求转成消息，按 jobId 匹配响应。
 * Store 另有单调令牌做过期防护，这里只负责传输与 Promise 配对。
 */
export class WorkerDspPort implements DspPort {
  private worker: Worker;
  private nextJob = 1;
  private pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();

  constructor() {
    this.worker = new Worker(new URL('./dsp.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      if (msg.type === 'error') {
        if (msg.jobId !== undefined) {
          this.pending.get(msg.jobId)?.reject(new Error(msg.message));
          this.pending.delete(msg.jobId);
        }
        return;
      }
      const jobId = msg.jobId;
      const waiter = this.pending.get(jobId);
      if (!waiter) return; // 无人等待（可能已被 Store 判过期）
      this.pending.delete(jobId);
      waiter.resolve(msg as never);
    };
    this.worker.onerror = (ev) => {
      for (const { reject } of this.pending.values()) reject(new Error(ev.message));
      this.pending.clear();
    };
  }

  private call<T>(msg: Record<string, unknown>, transfer?: Transferable[]): Promise<T> {
    const jobId = this.nextJob++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(jobId, { resolve: resolve as (v: never) => void, reject });
      this.worker.postMessage(
        { ...msg, jobId },
        transfer ? { transfer } : undefined,
      );
    });
  }

  async loadSource(sourceId: number, ints: Int16Array, sampleRate: number, label: string): Promise<void> {
    // postMessage 保证按序送达，loadSource 必先于后续 analyze/rebuild 处理，无需 ack
    const buffer = ints.buffer.slice(ints.byteOffset, ints.byteOffset + ints.byteLength);
    this.worker.postMessage(
      { type: 'loadSource', sourceId, sampleRate, label, ints: new Int16Array(buffer) },
      { transfer: [buffer] },
    );
  }

  analyze(sourceId: number, frameSize: FrameSize): Promise<AnalyzeOutcome> {
    return this.call<AnalyzeResponse>({ type: 'analyze', sourceId, frameSize }).then((r) => ({
      grid: r.grid,
      report: r.report,
    }));
  }

  rebuild(sourceId: number, frameSize: FrameSize, edits: MaskEdit[]): Promise<RebuildOutcome> {
    return this.call<RebuildResponse>({ type: 'rebuild', sourceId, frameSize, edits }).then((r) => ({
      output: r.output,
      report: r.report,
    }));
  }

  async dispose(sourceId: number): Promise<void> {
    this.worker.postMessage({ type: 'dispose', sourceId });
  }
}
