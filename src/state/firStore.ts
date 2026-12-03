import type { PcmSource } from '../dsp/types';
import {
  FIR_SAMPLE_PRESET,
  parseFirCoefficientJson,
  validateFirSpec,
  type FirDesignProgress,
  type FirDesignResult,
  type FirFileDesignMeta,
  type FirGridResponse,
  type FirMetrics,
  type FirSpec,
} from '../dsp/fir';
import type { FirDesignPort } from './firPort';

/**
 * FIR 设计区域的独立状态仓库（与频谱修复 WorkbenchStore 平行、互不影响）：
 *  - spec：用户可拖拽/输入的规格草稿；任何改动立即让旧确认滤波器失效；
 *  - result：最近一次设计运行的完整结果（合格或失败候选）；
 *  - active：当前唯一可用于试听/导出的“已确认合格滤波器”（设计合格或 JSON 重算合格）；
 *  - workbenchSource/Confirmed：由 App 注入的工作台声源引用，换源不改规格；
 *  - JSON 载入状态与错误。
 */

export type FirAuditionKind = 'workbench' | 'pulse' | 'dual';
export type FirPhase = 'idle' | 'designing' | 'qualified' | 'failed' | 'cancelled' | 'invalid';

export interface ActiveFirFilter {
  origin: 'design' | 'json';
  spec: FirSpec;
  h: number[];
  length: number;
  metrics: FirMetrics;
  response: FirGridResponse;
  designMeta: FirFileDesignMeta;
  fileName?: string;
}

export interface FirJsonStatus {
  fileName: string;
  sumH: number;
  violationCount: number;
  window: string;
}

export interface FirState {
  spec: FirSpec;
  specErrors: string[];
  phase: FirPhase;
  progress: FirDesignProgress | null;
  result: FirDesignResult | null;
  active: ActiveFirFilter | null;
  /** 规格相对当前/最近确认是否已被改动（旧确认立即失效） */
  stale: boolean;
  jsonStatus: FirJsonStatus | null;
  jsonErrors: string[] | null;
  designError: string | null;
  workbenchSource: PcmSource | null;
  workbenchConfirmed: Float64Array | null;
  auditionKind: FirAuditionKind;
}

type Listener = () => void;

const specSignature = (s: FirSpec): string =>
  [s.sampleRate, s.fp, s.fs, s.ep, s.es, s.M].join('|');

export class FirStore {
  private port: FirDesignPort;
  private state: FirState = {
    spec: { ...FIR_SAMPLE_PRESET },
    specErrors: [],
    phase: 'idle',
    progress: null,
    result: null,
    active: null,
    stale: false,
    jsonStatus: null,
    jsonErrors: null,
    designError: null,
    workbenchSource: null,
    workbenchConfirmed: null,
    auditionKind: 'workbench',
  };
  private listeners = new Set<Listener>();
  private designSeq = 0;
  private cancelToken: { cancelled: boolean } | null = null;

  constructor(port: FirDesignPort) {
    this.port = port;
  }

  getState(): FirState {
    return this.state;
  }

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private patch(partial: Partial<FirState>): void {
    this.state = { ...this.state, ...partial };
    for (const l of this.listeners) l();
  }

  /** 表单字段编辑：合并规格并立即作废旧确认（拖拽滑块时连续触发） */
  updateSpec(patch: Partial<FirSpec>): void {
    const spec = { ...this.state.spec, ...patch };
    const check = validateFirSpec(spec);
    const ref = this.state.active?.spec ?? this.state.result?.spec ?? null;
    const changed = ref ? specSignature(spec) !== specSignature(ref) : true;
    this.patch({
      spec,
      specErrors: check.ok ? [] : check.errors,
      // 规格一旦偏离已确认/已设计的规格，旧滤波器立即不可用于试听导出
      active: changed && this.state.active ? null : this.state.active,
      stale: changed,
      designError: null,
    });
  }

  /** 预设/JSON 载入直接写入一组确定规格（不触发“编辑失效”逻辑） */
  setSpec(spec: FirSpec): void {
    this.patch({ spec: { ...spec }, specErrors: validateFirSpec(spec).errors });
  }

  setAuditionKind(kind: FirAuditionKind): void {
    this.patch({ auditionKind: kind });
  }

  /** App 在工作台源/确认稿变化时注入引用；刻意不触碰 spec/active（改源保留规格） */
  setWorkbenchSource(source: PcmSource | null, confirmed: Float64Array | null): void {
    this.patch({ workbenchSource: source, workbenchConfirmed: confirmed });
  }

  /** 应用内置预设并立即设计 */
  async applyPreset(spec: FirSpec): Promise<void> {
    this.setSpec(spec);
    await this.startDesign(spec);
  }

  /** 运行设计；specOverride 用于预设直接传参，避免依赖 React 状态刷新 */
  async startDesign(specOverride?: FirSpec): Promise<void> {
    const specInput = specOverride ?? this.state.spec;
    const check = validateFirSpec(specInput);
    if (!check.ok || !check.spec) {
      this.patch({ phase: 'invalid', specErrors: check.errors, designError: null });
      return;
    }
    const spec = check.spec;
    const job = ++this.designSeq;
    this.cancelToken = { cancelled: false };
    this.patch({
      phase: 'designing',
      specErrors: [],
      progress: { triedLength: 0, candidatesEvaluated: 0 },
      designError: null,
      stale: false,
    });
    try {
      const result = await this.port.design(spec, {
        onProgress: (p) => {
          if (job === this.designSeq) this.patch({ progress: p });
        },
        isCancelled: () => this.cancelToken?.cancelled ?? false,
      });
      if (job !== this.designSeq) return; // 被更新的作业取代
      if (result.status === 'cancelled') {
        this.patch({ phase: 'cancelled', result, progress: null });
        return;
      }
      if (result.status === 'qualified' && result.metrics && result.response && result.method) {
        const active = this.toActive(result, 'design');
        this.patch({
          result,
          active,
          phase: 'qualified',
          progress: null,
          stale: false,
          spec: result.spec,
          specErrors: [],
        });
      } else {
        this.patch({ result, active: null, phase: 'failed', progress: null, stale: false });
      }
    } catch (err) {
      if (job === this.designSeq) {
        this.patch({ phase: 'invalid', progress: null, designError: (err as Error).message });
      }
    }
  }

  /** 取消当前设计：进程内靠令牌，Worker 靠取消消息；结果以 cancelled 回状态 */
  cancelDesign(): void {
    if (this.state.phase !== 'designing') return;
    if (this.cancelToken) this.cancelToken.cancelled = true;
    this.port.cancel();
  }

  /** 重读系数 JSON：独立重算通过才成为 active；否则把逐条错误交给界面 */
  loadCoefficientJson(fileName: string, text: string): boolean {
    const loaded = parseFirCoefficientJson(text);
    if (!loaded.ok) {
      this.patch({ jsonErrors: loaded.errors, jsonStatus: null });
      return false;
    }
    const { file, recomputed } = loaded;
    const active: ActiveFirFilter = {
      origin: 'json',
      spec: file.spec,
      h: file.h,
      length: file.h.length,
      metrics: recomputed.metrics,
      response: recomputed.response,
      designMeta: file.design,
      fileName,
    };
    this.patch({
      spec: { ...file.spec },
      specErrors: [],
      active,
      phase: 'qualified',
      stale: false,
      jsonErrors: null,
      jsonStatus: {
        fileName,
        sumH: file.verification.sumH,
        violationCount: file.verification.violationCount,
        window: file.design.window,
      },
    });
    return true;
  }

  clearJsonErrors(): void {
    this.patch({ jsonErrors: null });
  }

  private toActive(result: FirDesignResult, origin: 'design' | 'json'): ActiveFirFilter {
    const method = result.method!;
    const designMeta: FirFileDesignMeta = {
      method: method.family,
      length: result.length,
      window: method.chosenWindow,
      beta: method.chosenBeta,
      cutoffHz: method.chosenCutoffHz,
      candidatesEvaluated: result.candidatesEvaluated,
      gridEvaluations: result.gridEvaluations,
      designMacs: result.designMacs,
      elapsedMs: result.elapsedMs,
    };
    return {
      origin,
      spec: result.spec,
      h: result.h,
      length: result.length,
      metrics: result.metrics!,
      response: result.response!,
      designMeta,
    };
  }
}
