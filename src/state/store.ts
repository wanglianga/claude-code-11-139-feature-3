import type { PcmSource, FrameSize, ComputeReport } from '../dsp/types';
import type { MaskEdit } from '../dsp/mask';
import { MaskGrid } from '../dsp/mask';
import type { GridPayload } from './protocol';
import type { DspPort } from './ports';

/**
 * 四类状态严格分组，互不混入：
 * 1. 源（source）：采样率与 16 位原值，全程保留
 * 2. 帧规格（frameSize）：N ∈ {256,512,1024,2048}，跳距固定 N/2
 * 3. 掩码（draftMask + 待重确认的旧掩码）
 * 4. 确认稿（confirmed）：播放/循环/导出共同引用的唯一处理声
 */

export interface ConfirmedDraft {
  sourceId: number;
  frameSize: FrameSize;
  edits: MaskEdit[];
  output: Float64Array;
  report: ComputeReport;
  confirmedAt: number;
}

export interface ReconfirmNotice {
  oldFrameSize: FrameSize;
  edits: MaskEdit[];
  /** 沿用时在新规格下被跳过的编辑数（箱号/帧号越界） */
  dropped: number;
}

interface HistorySnapshot {
  frameSize: FrameSize;
  edits: MaskEdit[];
}

export interface WorkbenchState {
  phase: 'empty' | 'loading' | 'ready' | 'error';
  errorMessage: string | null;
  source: PcmSource | null;
  sourceId: number;
  frameSize: FrameSize;
  draftMask: MaskGrid | null;
  reconfirm: ReconfirmNotice | null;
  grid: GridPayload | null;
  report: ComputeReport | null;
  busy: 'idle' | 'analyzing' | 'rebuilding';
  confirmed: ConfirmedDraft | null;
  /** 草稿相对确认稿是否有未确认改动 */
  dirty: boolean;
  gain: number;
  historyDepth: number;
  /** 掩码每次被原地修改都递增，驱动 Canvas 叠加层重绘 */
  maskVersion: number;
}

type Listener = () => void;

export class WorkbenchStore {
  private port: DspPort;
  private state: WorkbenchState = {
    phase: 'empty',
    errorMessage: null,
    source: null,
    sourceId: 0,
    frameSize: 1024,
    draftMask: null,
    reconfirm: null,
    grid: null,
    report: null,
    busy: 'idle',
    confirmed: null,
    dirty: false,
    gain: 1,
    historyDepth: 0,
    maskVersion: 0,
  };
  private listeners = new Set<Listener>();
  private history: HistorySnapshot[] = [];
  /** 单调作业令牌：晚到的旧结果一律拒绝 */
  private analyzeSeq = 0;
  private rebuildSeq = 0;
  /** 换源代号：旧 sourceId 的任何响应都不得覆盖新源 */
  private loadSeq = 0;

  constructor(port: DspPort) {
    this.port = port;
  }

  getState(): WorkbenchState {
    return this.state;
  }

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private patch(partial: Partial<WorkbenchState>): void {
    this.state = { ...this.state, ...partial };
    for (const l of this.listeners) l();
  }

  /** 载入新源；变换途中换源时，旧作业凭 loadSeq/sourceId 被整体作废 */
  async loadSource(source: PcmSource, frameSize: FrameSize = 1024): Promise<void> {
    const loadToken = ++this.loadSeq;
    const sourceId = this.state.sourceId + 1;
    const previousSourceId = this.state.sourceId;
    this.history = [];
    this.patch({
      phase: 'loading',
      errorMessage: null,
      source,
      sourceId,
      frameSize,
      draftMask: null,
      reconfirm: null,
      grid: null,
      report: null,
      confirmed: null,
      dirty: false,
      gain: 1,
      busy: 'analyzing',
      historyDepth: 0,
    });
    await this.port.loadSource(sourceId, source.ints, source.sampleRate, source.label);
    if (previousSourceId > 0) void this.port.dispose(previousSourceId);
    if (loadToken !== this.loadSeq) return; // 载入期间又换了源
    await this.runAnalyze(sourceId, frameSize, loadToken);
  }

  private async runAnalyze(sourceId: number, frameSize: FrameSize, loadToken: number): Promise<void> {
    const jobId = ++this.analyzeSeq;
    this.patch({ busy: 'analyzing' });
    try {
      const outcome = await this.port.analyze(sourceId, frameSize);
      // 过期防护：换源、换 N、再次分析都会使令牌失效
      if (loadToken !== this.loadSeq || sourceId !== this.state.sourceId || jobId !== this.analyzeSeq) {
        return;
      }
      const draft = new MaskGrid(outcome.grid.frameCount, frameSize);
      const next: Partial<WorkbenchState> = {
        phase: 'ready',
        busy: 'idle',
        grid: outcome.grid,
        report: outcome.report,
      };
      if (!this.state.draftMask) next.draftMask = draft;
      // 换 N 分析完成后，算出旧掩码在新规格下会被跳过多少格
      if (this.state.reconfirm) {
        const probe = MaskGrid.fromEdits(outcome.grid.frameCount, frameSize, this.state.reconfirm.edits);
        next.reconfirm = {
          ...this.state.reconfirm,
          dropped: this.state.reconfirm.edits.length - probe.editedCellCount(),
        };
      }
      this.patch(next);
      this.refreshDirty();
    } catch (err) {
      if (jobId === this.analyzeSeq) this.patch({ busy: 'idle', phase: 'error', errorMessage: (err as Error).message });
    }
  }

  /**
   * 切换 N：旧规格与旧掩码进入待重确认状态，草稿先清空；
   * 必须由用户显式“沿用/丢弃”后才消除提示。
   */
  async setFrameSize(next: FrameSize): Promise<void> {
    if (next === this.state.frameSize || !this.state.source) return;
    this.pushHistory();
    const oldEdits = this.state.draftMask ? this.state.draftMask.toEdits() : [];
    this.patch({
      frameSize: next,
      draftMask: null,
      grid: null,
      reconfirm: { oldFrameSize: this.state.frameSize, edits: oldEdits, dropped: 0 },
      dirty: true,
    });
    await this.runAnalyze(this.state.sourceId, next, this.loadSeq);
  }

  /** 换 N 后对旧掩码的显式裁决 */
  resolveStaleMask(action: 'apply' | 'discard'): void {
    const notice = this.state.reconfirm;
    if (!notice || !this.state.draftMask) return;
    this.pushHistory();
    if (action === 'apply') {
      const restored = MaskGrid.fromEdits(
        this.state.draftMask.frameCount,
        this.state.frameSize,
        notice.edits,
      );
      this.patch({ draftMask: restored, reconfirm: null, dirty: true });
    } else {
      this.patch({
        reconfirm: null,
        draftMask: new MaskGrid(this.state.draftMask.frameCount, this.state.frameSize),
        dirty: true,
      });
    }
  }

  /** 矩形区域刷写便捷方法（仍按多笔相乘累积） */
  paintRect(f0: number, f1: number, b0: number, b1: number, factor: number): void {
    const mask = this.state.draftMask;
    if (!mask) return;
    mask.paintRect(f0, f1, b0, b1, factor);
    this.bumpMask();
  }

  private bumpMask(): void {
    this.refreshDirty();
    this.patch({ maskVersion: this.state.maskVersion + 1 });
  }

  /** 一笔开始（指针按下）：先把当前规格+掩码压栈，再刷写 */
  beginStroke(): void {
    this.pushHistory();
  }

  /** 刷写过程中实时调用（多笔相乘） */
  paint(cells: Array<{ frame: number; bin: number; factor: number }>): void {
    const mask = this.state.draftMask;
    if (!mask) return;
    for (const c of cells) mask.paint(c.frame, c.bin, c.factor);
    this.bumpMask();
  }

  /** 撤销：恢复到上一个规格+掩码组合；跨 N 时重新发起分析 */
  async undo(): Promise<void> {
    const snap = this.history.pop();
    if (!snap || !this.state.source) return;
    this.patch({ reconfirm: null, historyDepth: this.history.length });
    if (snap.frameSize === this.state.frameSize && this.state.grid) {
      const mask = MaskGrid.fromEdits(this.state.grid.frameCount, snap.frameSize, snap.edits);
      this.patch({ draftMask: mask, dirty: true });
      return;
    }
    this.patch({ frameSize: snap.frameSize, draftMask: null, grid: null, busy: 'analyzing' });
    const jobId = ++this.analyzeSeq;
    const sourceId = this.state.sourceId;
    const outcome = await this.port.analyze(sourceId, snap.frameSize);
    if (jobId !== this.analyzeSeq || sourceId !== this.state.sourceId) return;
    const mask = MaskGrid.fromEdits(outcome.grid.frameCount, snap.frameSize, snap.edits);
    this.patch({ grid: outcome.grid, report: outcome.report, busy: 'idle', phase: 'ready', draftMask: mask, dirty: true });
  }

  /** 确认当前草稿 → 重建；确认稿是播放/循环/导出的唯一引用 */
  async confirmDraft(): Promise<ConfirmedDraft> {
    const { sourceId, frameSize, draftMask, source } = this.state;
    if (!source || !draftMask) throw new Error('尚无可用草稿');
    const edits = draftMask.toEdits();
    const jobId = ++this.rebuildSeq;
    this.patch({ busy: 'rebuilding' });
    const outcome = await this.port.rebuild(sourceId, frameSize, edits);
    if (jobId !== this.rebuildSeq || sourceId !== this.state.sourceId) {
      // 旧逆变换晚到：拒绝覆盖新稿
      throw new StaleJobError('该重建结果已过期，已丢弃');
    }
    const confirmed: ConfirmedDraft = {
      sourceId,
      frameSize,
      edits,
      output: outcome.output,
      report: outcome.report,
      confirmedAt: Date.now(),
    };
    this.patch({ confirmed, busy: 'idle', dirty: false, report: outcome.report });
    return confirmed;
  }

  /** 工程恢复时直接写入持久化掩码（此时网格已分析完成） */
  restoreEdits(edits: MaskEdit[]): void {
    if (!this.state.draftMask) throw new Error('恢复掩码前需完成分析');
    this.patch({
      draftMask: MaskGrid.fromEdits(this.state.draftMask.frameCount, this.state.frameSize, edits),
      dirty: true,
    });
  }

  setGain(gain: number): void {
    if (!(gain > 0) || !Number.isFinite(gain)) throw new Error('增益必须为正有限值');
    this.patch({ gain });
  }

  private pushHistory(): void {
    const mask = this.state.draftMask;
    this.history.push({
      frameSize: this.state.frameSize,
      edits: mask ? mask.toEdits() : [],
    });
    this.patch({ historyDepth: this.history.length });
  }

  private refreshDirty(): void {
    const { confirmed, draftMask, frameSize, sourceId } = this.state;
    if (!confirmed) {
      this.patch({ dirty: (draftMask?.editedCellCount() ?? 0) > 0 });
      return;
    }
    const sameSpec = confirmed.frameSize === frameSize && confirmed.sourceId === sourceId;
    const sameEdits = sameSpec && JSON.stringify(confirmed.edits) === JSON.stringify(draftMask?.toEdits() ?? []);
    this.patch({ dirty: !sameEdits });
  }
}

export class StaleJobError extends Error {}
