import { designFir, type FirDesignProgress } from '../dsp/fir';
import type { FirWorkerRequest, FirWorkerResponse } from './firProtocol';

/**
 * FIR 设计 Worker：直接复用纯函数 designFir（与进程内端口同一套算法）。
 * 每个设计作业持有取消令牌；收到 firCancel 后在候选边界中止并回 cancelled。
 */
const tokens = new Map<number, { cancelled: boolean }>();

function post(msg: FirWorkerResponse): void {
  (self as unknown as Worker).postMessage(msg);
}

self.onmessage = (ev: MessageEvent<FirWorkerRequest>) => {
  const req = ev.data;
  if (req.type === 'firCancel') {
    const token = tokens.get(req.jobId);
    if (token) token.cancelled = true;
    return;
  }

  const jobId = req.jobId;
  const token = { cancelled: false };
  tokens.set(jobId, token);

  void designFir(req.spec, {
    isCancelled: () => token.cancelled,
    onProgress: (progress: FirDesignProgress) => post({ type: 'firProgress', jobId, progress }),
  })
    .then((result) => post({ type: 'firDone', jobId, result }))
    .catch((err: unknown) =>
      post({ type: 'firError', jobId, message: (err as Error).message ?? String(err) }),
    )
    .finally(() => {
      tokens.delete(jobId);
    });
};
