import type { ComputeReport, FrameSize } from '../dsp/types';
import type { MaskEdit } from '../dsp/mask';

/**
 * 主线程 ↔ DSP Worker 消息协议。
 * 所有请求带单调递增 jobId；响应原样带回，主线程凭 jobId 丢弃过期结果，
 * 保证“旧分析或逆变换晚到不得覆盖新稿”。
 */

export interface LoadSourceRequest {
  type: 'loadSource';
  sourceId: number;
  sampleRate: number;
  label: string;
  /** 有符号 16 位原值，所有权转移进 Worker */
  ints: Int16Array;
}

export interface AnalyzeRequest {
  type: 'analyze';
  jobId: number;
  sourceId: number;
  frameSize: FrameSize;
}

export interface RebuildRequest {
  type: 'rebuild';
  jobId: number;
  sourceId: number;
  frameSize: FrameSize;
  /** 稀疏掩码编辑；空数组表示旁路 */
  edits: MaskEdit[];
}

export interface DisposeRequest {
  type: 'dispose';
  sourceId: number;
}

export type WorkerRequest = LoadSourceRequest | AnalyzeRequest | RebuildRequest | DisposeRequest;

export interface GridPayload {
  magnitudes: Float32Array;
  frameCount: number;
  binCount: number;
  n: number;
  hop: number;
  binHz: number;
  frameSeconds: number;
  starts: Int32Array;
}

export interface AnalyzeResponse {
  type: 'analyzeDone';
  jobId: number;
  sourceId: number;
  frameSize: FrameSize;
  grid: GridPayload;
  report: ComputeReport;
}

export interface RebuildResponse {
  type: 'rebuildDone';
  jobId: number;
  sourceId: number;
  frameSize: FrameSize;
  output: Float64Array;
  report: ComputeReport;
}

export interface ErrorResponse {
  type: 'error';
  jobId?: number;
  message: string;
}

export type WorkerResponse = AnalyzeResponse | RebuildResponse | ErrorResponse;
