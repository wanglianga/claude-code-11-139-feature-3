/**
 * FIR 设计专用的主线程 ↔ Worker 消息协议。
 * 与频谱修复的 protocol.ts 平行：设计作业带 jobId，支持进度与取消。
 * 结果中含 Float64Array 频响，结构化克隆即可，不做 transfer（体积小）。
 */
import type { FirDesignProgress, FirDesignResult, FirSpec } from '../dsp/fir';

export interface FirDesignRequest {
  type: 'firDesign';
  jobId: number;
  spec: FirSpec;
}

export interface FirCancelRequest {
  type: 'firCancel';
  jobId: number;
}

export type FirWorkerRequest = FirDesignRequest | FirCancelRequest;

export interface FirProgressMessage {
  type: 'firProgress';
  jobId: number;
  progress: FirDesignProgress;
}

export interface FirDoneMessage {
  type: 'firDone';
  jobId: number;
  result: FirDesignResult;
}

export interface FirErrorMessage {
  type: 'firError';
  jobId?: number;
  message: string;
}

export type FirWorkerResponse = FirProgressMessage | FirDoneMessage | FirErrorMessage;
