import {
  designFir,
  type FirDesignProgress,
  type FirDesignResult,
  type FirSpec,
} from '../dsp/fir';
import type { FirWorkerResponse } from './firProtocol';

/**
 * FIR 设计端口：浏览器走 Worker（WorkerFirDesignPort），
 * 单元测试与 Worker 不可用的回退走进程内同算法（InProcessFirDesignPort）。
 * 取消由 Store 持有的令牌 + 端口 cancel() 共同完成：
 * 进程内路径读 opts.isCancelled（Store 令牌），Worker 路径发 firCancel 消息。
 */
export interface FirDesignPort {
  design(
    spec: FirSpec,
    options?: {
      onProgress?: (p: FirDesignProgress) => void;
      isCancelled?: () => boolean;
    },
  ): Promise<FirDesignResult>;
  cancel(): void;
}

/** 进程内端口：直接调用 designFir；cancel 由调用方传入的 isCancelled 令牌生效 */
export class InProcessFirDesignPort implements FirDesignPort {
  async design(
    spec: FirSpec,
    options: { onProgress?: (p: FirDesignProgress) => void; isCancelled?: () => boolean } = {},
  ): Promise<FirDesignResult> {
    return designFir(spec, options);
  }

  cancel(): void {
    // 取消令牌由 FirStore 传入的 isCancelled 闭包持有，这里无需额外状态
  }
}

/** Worker 端口：消息配对 jobId，转发进度，cancel 发取消消息 */
export class WorkerFirDesignPort implements FirDesignPort {
  private worker: Worker;
  private nextJob = 1;
  private pending = new Map<number, { resolve: (v: FirDesignResult) => void; reject: (e: Error) => void }>();
  private progressHandlers = new Map<number, (p: FirDesignProgress) => void>();
  private currentJob = 0;

  constructor() {
    this.worker = new Worker(new URL('./fir.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev: MessageEvent<FirWorkerResponse>) => {
      const msg = ev.data;
      if (msg.type === 'firProgress') {
        this.progressHandlers.get(msg.jobId)?.(msg.progress);
        return;
      }
      if (msg.type === 'firError') {
        if (msg.jobId !== undefined) {
          this.pending.get(msg.jobId)?.reject(new Error(msg.message));
          this.pending.delete(msg.jobId);
          this.progressHandlers.delete(msg.jobId);
        }
        return;
      }
      const waiter = this.pending.get(msg.jobId);
      if (!waiter) return;
      this.pending.delete(msg.jobId);
      this.progressHandlers.delete(msg.jobId);
      waiter.resolve(msg.result);
    };
    this.worker.onerror = (ev) => {
      for (const { reject } of this.pending.values()) reject(new Error(ev.message));
      this.pending.clear();
      this.progressHandlers.clear();
    };
  }

  design(
    spec: FirSpec,
    options: { onProgress?: (p: FirDesignProgress) => void; isCancelled?: () => boolean } = {},
  ): Promise<FirDesignResult> {
    const jobId = this.nextJob++;
    this.currentJob = jobId;
    if (options.onProgress) this.progressHandlers.set(jobId, options.onProgress);
    return new Promise<FirDesignResult>((resolve, reject) => {
      this.pending.set(jobId, { resolve, reject });
      this.worker.postMessage({ type: 'firDesign', jobId, spec });
    });
  }

  cancel(): void {
    if (this.currentJob > 0) {
      this.worker.postMessage({ type: 'firCancel', jobId: this.currentJob });
    }
  }
}
