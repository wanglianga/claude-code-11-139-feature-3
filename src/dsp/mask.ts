/**
 * 频谱掩码：帧号 × 非负频率箱网格上的线性幅值倍率。
 *
 * 关键规则：
 * - 倍率是 0..1 的线性值，绝不是分贝值。
 * - 多笔刷写以相乘累积（同一格新倍率 = 旧倍率 × 本次倍率）。
 * - 界面只编辑非负频率箱 k ∈ [0, N/2]；应用到完整谱时，
 *   负频率箱 N-k 必须写入同一倍率以保持共轭对称（实信号约束）。
 * - 直流 k=0 与 Nyquist k=N/2 只写一次，不做镜像。
 *
 * 存储采用 Map，键为 `frame:bin`，未出现的格视为倍率 1（原样保留）。
 */
export class MaskGrid {
  readonly frameCount: number;
  readonly halfBins: number; // N/2，非负频率箱上界（含）
  private readonly cells = new Map<number, number>();

  constructor(frameCount: number, n: number) {
    this.frameCount = frameCount;
    this.halfBins = n >> 1;
  }

  private static key(frame: number, bin: number): number {
    // bin 最大 1024、frame 可能上千，用乘法避免字符串开销
    return frame * 4096 + bin;
  }

  /** 读取某格当前倍率，缺省为 1 */
  get(frame: number, bin: number): number {
    this.checkBounds(frame, bin);
    return this.cells.get(MaskGrid.key(frame, bin)) ?? 1;
  }

  /**
   * 刷写一笔：目标格倍率 *= factor。
   * factor 必须落在 [0,1]；结果截断到 [0,1] 防止浮点漂移越界。
   */
  paint(frame: number, bin: number, factor: number): void {
    this.checkBounds(frame, bin);
    if (!(factor >= 0 && factor <= 1) || !Number.isFinite(factor)) {
      throw new Error(`倍率必须是 [0,1] 内的有限线性值，收到 ${factor}`);
    }
    const k = MaskGrid.key(frame, bin);
    const next = (this.cells.get(k) ?? 1) * factor;
    this.cells.set(k, next > 1 ? 1 : next < 0 ? 0 : next);
  }

  /** 矩形区域刷写（拖拽覆盖的连续格） */
  paintRect(
    f0: number,
    f1: number,
    b0: number,
    b1: number,
    factor: number,
  ): void {
    const flo = Math.max(0, Math.min(f0, f1));
    const fhi = Math.min(this.frameCount - 1, Math.max(f0, f1));
    const blo = Math.max(0, Math.min(b0, b1));
    const bhi = Math.min(this.halfBins, Math.max(b0, b1));
    for (let f = flo; f <= fhi; f++) {
      for (let b = blo; b <= bhi; b++) {
        this.paint(f, b, factor);
      }
    }
  }

  /** 被修改过（倍率 != 1）的格数量 */
  editedCellCount(): number {
    let count = 0;
    for (const v of this.cells.values()) {
      if (v !== 1) count++;
    }
    return count;
  }

  /** 导出稀疏编辑列表，供工程持久化 */
  toEdits(): MaskEdit[] {
    const edits: MaskEdit[] = [];
    for (const [key, factor] of this.cells) {
      if (factor === 1) continue;
      edits.push({ frame: Math.floor(key / 4096), bin: key % 4096, factor });
    }
    return edits;
  }

  /** 从稀疏编辑列表重建（换 N 后重新确认旧掩码时使用） */
  static fromEdits(frameCount: number, n: number, edits: MaskEdit[]): MaskGrid {
    const mask = new MaskGrid(frameCount, n);
    for (const e of edits) {
      // 旧规格的箱号在新规格下可能越界，跳过而不是静默改写
      if (e.frame < frameCount && e.bin <= mask.halfBins) {
        mask.paint(e.frame, e.bin, e.factor);
      }
    }
    return mask;
  }

  clone(): MaskGrid {
    const copy = new MaskGrid(this.frameCount, this.halfBins * 2);
    for (const [k, v] of this.cells) copy.cells.set(k, v);
    return copy;
  }

  private checkBounds(frame: number, bin: number): void {
    if (frame < 0 || frame >= this.frameCount) {
      throw new Error(`帧号越界: ${frame} / [0,${this.frameCount})`);
    }
    if (bin < 0 || bin > this.halfBins) {
      throw new Error(`频率箱越界: ${bin} / [0,${this.halfBins}]`);
    }
  }
}

export interface MaskEdit {
  frame: number;
  bin: number;
  factor: number;
}

/**
 * 把非负频率箱上的倍率应用到完整一帧的复数谱（长度 N）。
 *
 * 对 k ∈ [1, N/2-1]：X[k] 与 X[N-k] 乘同一倍率 → 共轭对称被保持，
 * IDFT 结果严格为实数（虚部只剩浮点误差）。
 * k=0 与 k=N/2 只乘一次。
 */
export function applyMaskToFrame(
  re: Float64Array,
  im: Float64Array,
  frame: number,
  mask: MaskGrid,
): void {
  const n = re.length;
  const half = n >> 1;
  // 直流只写一次
  const dc = mask.get(frame, 0);
  re[0] *= dc;
  im[0] *= dc;
  for (let k = 1; k < half; k++) {
    const g = mask.get(frame, k);
    re[k] *= g;
    im[k] *= g;
    re[n - k] *= g;
    im[n - k] *= g;
  }
  // Nyquist 只写一次
  const nyq = mask.get(frame, half);
  re[half] *= nyq;
  im[half] *= nyq;
}
