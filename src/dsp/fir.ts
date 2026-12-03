/**
 * 可复用低通 FIR 设计与核验（纯 TypeScript，无外部依赖）。
 *
 * 设计方法（实现者固定，用户不选算法）：
 *  - 窗函数截断理想低通冲激响应：截止频率取通带/阻带边缘中点，
 *    h_id[n] = sin(ωc (n-m)) / (π (n-m))，再乘窗；
 *  - 只搜索奇长度 L（Type I 对称线性相位，群延迟恰为 (L-1)/2 样本），
 *    长度从 1 逐档到不超过 M 的最大奇数；
 *  - 每档枚举 Hann / Hamming / Blackman 与 Kaiser(β=0..12 步长 0.25)，
 *    并对截止频率做通带-阻带宽度内的小偏移搜索；
 *  - 每个候选都在题定 257 个等距点（含 0 与 Nyquist）上用系数做
 *    真实复数求和 H_k = Σ h[n] e^{-j2π f_k n/Fs}，再按区域核算；
 *  - 选择策略：取满足网格约束且“最差归一化裕量”≤ ROBUST_RATIO 的最短长度
 *    （在规格误差内保留约 3 倍以上裕量，同时压低延迟与乘加代价）；
 *    若没有稳健候选但存在网格合格候选，取网格裕量最大者；
 *    全部候选不合格则 status='failed'，保留最接近候选但绝不盖通过章，
 *    且不声称规格在数学上无解。
 *
 * 重要边界：所有通过判定只针对这 257 个网格点；网格之间的频率未被评估，
 * 不保证网格之间也满足指标（界面与 JSON 均原样声明）。
 */

export const FIR_GRID_POINTS = 257;

/** 稳健裕量策略阈值：max(通带误差/ep, 阻带幅度/es) ≤ 0.35 才视为“稳健达标” */
export const FIR_ROBUST_RATIO = 0.35;

/** Σh 与 1 的允许偏差（设计归一化与 JSON 往返均为双精度，实际偏差 ~1e-15） */
export const FIR_SUM_ONE_TOL = 1e-7;
/** |Σh| 小于该值视为“系数和接近零”的非法候选 */
export const FIR_SUM_NEAR_ZERO = 1e-6;
/** 网格判定的浮点容差（相对限值） */
const GRID_EPS_REL = 1e-12;

export const FIR_GRID_CAVEAT =
  '合规判定仅基于 257 个等距网格点（含 0 与 Nyquist）的真实复数求和；网格之间的频率点未参与评估，不证明网格之间也达标。';

export interface FirSpec {
  /** 设计采样率 Hz；系数只能用于同采样率声源 */
  sampleRate: number;
  /** 通带边缘 Hz，0 < fp */
  fp: number;
  /** 阻带边缘 Hz，fp < fs < sampleRate/2 */
  fs: number;
  /** 通带幅度误差上限，0 < ep < 1，要求 ||H|-1| ≤ ep（通带网格） */
  ep: number;
  /** 阻带幅度上限，0 < es < 1，要求 |H| ≤ es（阻带网格） */
  es: number;
  /** 系数长度正整数上限 M，成品长度 L ≤ M */
  M: number;
}

/** 题目指定的可生成样例：48kHz / fp=6000 / fs=12000 / ep=es=0.05 / M=129 */
export const FIR_SAMPLE_PRESET: FirSpec = {
  sampleRate: 48000,
  fp: 6000,
  fs: 12000,
  ep: 0.05,
  es: 0.05,
  M: 129,
};

/** 故意收紧 M 的失败样例：同一条规格把系数上限压到 11（本实现的搜索找不到合格候选） */
export const FIR_TIGHT_PRESET: FirSpec = {
  ...FIR_SAMPLE_PRESET,
  M: 11,
};

export type FirWindowKind = 'hann' | 'hamming' | 'blackman' | 'kaiser';

export interface FirSpecValidation {
  ok: boolean;
  spec?: FirSpec;
  errors: string[];
}

/** 严格校验题目规格；任何一条不满足都返回中文错误，不做静默修正 */
export function validateFirSpec(input: unknown): FirSpecValidation {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null) {
    return { ok: false, errors: ['规格必须是包含 sampleRate/fp/fs/ep/es/M 的对象'] };
  }
  const s = input as Record<string, unknown>;
  const num = (key: string): number => {
    const v = s[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;
  };
  const sampleRate = num('sampleRate');
  const fp = num('fp');
  const fs = num('fs');
  const ep = num('ep');
  const es = num('es');
  const M = s.M;

  if (!(sampleRate > 0)) errors.push('采样率必须是正有限数（Hz）');
  if (!(fp > 0)) errors.push('通带边缘 fp 必须大于 0');
  if (!(fs > fp)) errors.push('必须满足 fp < fs（通带边缘小于阻带边缘）');
  if (!(fs < sampleRate / 2)) errors.push(`必须满足 fs < 采样率/2（Nyquist=${sampleRate / 2}Hz）`);
  if (!(ep > 0 && ep < 1)) errors.push('通带误差 ep 必须在 (0, 1) 之间');
  if (!(es > 0 && es < 1)) errors.push('阻带上限 es 必须在 (0, 1) 之间');
  if (typeof M !== 'number' || !Number.isInteger(M) || M < 1) {
    errors.push('系数上限 M 必须是正整数');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    spec: { sampleRate, fp, fs, ep, es, M: M as number },
    errors: [],
  };
}

/** 257 个等距频率点：f[k] = k * (Fs/2) / 256，k=0..256，首点 0、末点 Nyquist */
export function firGridFrequencies(sampleRate: number, points: number = FIR_GRID_POINTS): Float64Array {
  const f = new Float64Array(points);
  const nyquist = sampleRate / 2;
  for (let k = 0; k < points; k++) f[k] = (k * nyquist) / (points - 1);
  return f;
}

export interface FirGridResponse {
  /** 各网格点频率 Hz（长度 257） */
  freqs: Float64Array;
  /** 幅度 |H| */
  mag: Float64Array;
  /** 实部 Re H */
  re: Float64Array;
  /** 虚部 Im H */
  im: Float64Array;
  /** 包裹相位 atan2(Im,Re)，弧度 ∈ (-π, π] */
  phase: Float64Array;
  /** 本次真实求和执行的实数乘加数：每点每系数 2 次（cos 支路与 sin 支路） */
  macs: number;
}

/**
 * 由系数做真实复数求和（不经过 FFT、不使用卷积音效）：
 *   H_k = Σ_{n=0}^{L-1} h[n] · (cos(2π f_k n/Fs) − j sin(2π f_k n/Fs))
 * 全部为 Float64 实数运算；macs 按实际乘法/累加对数计数。
 */
export function evaluateFirResponse(
  h: ArrayLike<number>,
  sampleRate: number,
  points: number = FIR_GRID_POINTS,
): FirGridResponse {
  const freqs = firGridFrequencies(sampleRate, points);
  const mag = new Float64Array(points);
  const re = new Float64Array(points);
  const im = new Float64Array(points);
  const phase = new Float64Array(points);
  const L = h.length;
  let macs = 0;
  for (let k = 0; k < points; k++) {
    const omega = (2 * Math.PI * freqs[k]) / sampleRate; // 每样本角频率
    let sr = 0;
    let si = 0;
    for (let n = 0; n < L; n++) {
      const theta = omega * n;
      const hn = h[n];
      sr += hn * Math.cos(theta);
      si += -hn * Math.sin(theta);
      macs += 2; // h[n]·cos 与 h[n]·(−sin) 各一次实数乘加
    }
    re[k] = sr;
    im[k] = si;
    mag[k] = Math.hypot(sr, si);
    phase[k] = Math.atan2(si, sr);
  }
  return { freqs, mag, re, im, phase, macs };
}

export interface FirViolation {
  /** 网格序号 0..256 */
  k: number;
  /** 频率 Hz */
  f: number;
  region: 'pass' | 'stop';
  /** 通带为 ||H|-1|，阻带为 |H| */
  actual: number;
  /** 对应限值 ep / es */
  limit: number;
  /** 该点幅度 |H| */
  mag: number;
}

export interface FirMetrics {
  gridPoints: number;
  /** 通带最后一个网格序号（f ≤ fp） */
  kPassEdge: number;
  /** 阻带第一个网格序号（f ≥ fs） */
  kStopEdge: number;
  maxPassError: number;
  maxPassErrorK: number;
  maxPassErrorHz: number;
  maxStopMag: number;
  maxStopMagK: number;
  maxStopMagHz: number;
  sumH: number;
  sumError: number;
  sumOk: boolean;
  /** 系数和是否接近零的专门标记（非法候选） */
  sumNearZero: boolean;
  violations: FirViolation[];
  /** 仅网格幅度约束是否通过（不含 Σh=1） */
  constraintsOk: boolean;
  /** 综合合格：Σh=1 且网格约束达标 */
  qualified: boolean;
}

/** 在已算出的频响上按题目区域核算全部指标与违规点；同时核算系数和 */
export function computeFirMetrics(spec: FirSpec, resp: FirGridResponse, h?: ArrayLike<number>): FirMetrics {
  const { freqs, mag } = resp;
  let kPassEdge = -1;
  let kStopEdge = freqs.length;
  for (let k = 0; k < freqs.length; k++) {
    if (freqs[k] <= spec.fp + 1e-9) kPassEdge = k;
    if (freqs[k] >= spec.fs - 1e-9 && kStopEdge === freqs.length) kStopEdge = k;
  }
  // 规格合法时两个边缘必然落在网格范围内
  if (kPassEdge < 0) kPassEdge = 0;
  if (kStopEdge >= freqs.length) kStopEdge = freqs.length - 1;

  let maxPassError = -1;
  let maxPassErrorK = 0;
  let maxStopMag = -1;
  let maxStopMagK = kStopEdge;
  const violations: FirViolation[] = [];
  const passTol = spec.ep * GRID_EPS_REL;
  const stopTol = spec.es * GRID_EPS_REL;

  for (let k = 0; k <= kPassEdge; k++) {
    const err = Math.abs(mag[k] - 1);
    if (err > maxPassError) {
      maxPassError = err;
      maxPassErrorK = k;
    }
    if (err > spec.ep + passTol) {
      violations.push({ k, f: freqs[k], region: 'pass', actual: err, limit: spec.ep, mag: mag[k] });
    }
  }
  for (let k = kStopEdge; k < freqs.length; k++) {
    if (mag[k] > maxStopMag) {
      maxStopMag = mag[k];
      maxStopMagK = k;
    }
    if (mag[k] > spec.es + stopTol) {
      violations.push({ k, f: freqs[k], region: 'stop', actual: mag[k], limit: spec.es, mag: mag[k] });
    }
  }

  let sumH = 0;
  if (h) {
    for (let n = 0; n < h.length; n++) sumH += h[n];
  }
  const sumError = Math.abs(sumH - 1);
  const sumNearZero = h ? Math.abs(sumH) < FIR_SUM_NEAR_ZERO : false;
  const sumOk = !!h && !sumNearZero && sumError <= FIR_SUM_ONE_TOL;
  return {
    gridPoints: freqs.length,
    kPassEdge,
    kStopEdge,
    maxPassError,
    maxPassErrorK,
    maxPassErrorHz: freqs[maxPassErrorK],
    maxStopMag,
    maxStopMagK,
    maxStopMagHz: freqs[maxStopMagK],
    sumH,
    sumError,
    sumOk,
    sumNearZero,
    violations,
    constraintsOk: violations.length === 0,
    qualified: sumOk && violations.length === 0,
  };
}

export interface FirVerification {
  metrics: FirMetrics;
  response: FirGridResponse;
}

/** 独立核验一条系数：重算 257 点频响 + 系数和 + 全部指标（JSON 重读也走这里） */
export function verifyFirCoefficients(h: ArrayLike<number>, spec: FirSpec): FirVerification {
  const response = evaluateFirResponse(h, spec.sampleRate);
  const metrics = computeFirMetrics(spec, response, h);
  return { metrics, response };
}

/** 系数是否关于中心对称（本设计器只产出对称系数；JSON 载入的外部系数可能不对称） */
export function isSymmetricCoefficients(h: ArrayLike<number>, tol = 1e-9): boolean {
  const L = h.length;
  for (let i = 0; i < L / 2; i++) {
    if (Math.abs(h[i] - h[L - 1 - i]) > tol) return false;
  }
  return true;
}

/** 对称奇长度 FIR 的理论群延迟（样本）；非对称或偶长度返回 null（偶长度为半样本延迟） */
export function linearPhaseDelaySamples(h: ArrayLike<number>): number | null {
  const L = h.length;
  if (L % 2 === 1 && isSymmetricCoefficients(h)) return (L - 1) / 2;
  if (L % 2 === 0 && isSymmetricCoefficients(h)) return (L - 1) / 2; // 半整数
  return null;
}

/* ---------------- 窗函数与候选设计 ---------------- */

function besselI0(x: number): number {
  // 第一类零阶修正贝塞尔函数 I0，级数递推
  let sum = 1;
  let term = 1;
  for (let i = 1; i < 60; i++) {
    term *= (x * x) / (4 * i * i);
    sum += term;
    if (term < 1e-14 * sum) break;
  }
  return sum;
}

function windowCoefficients(kind: FirWindowKind, L: number, beta: number): Float64Array {
  const w = new Float64Array(L);
  if (L === 1) {
    w[0] = 1;
    return w;
  }
  for (let n = 0; n < L; n++) {
    const x = n / (L - 1); // 0..1
    const c = Math.cos(2 * Math.PI * x);
    if (kind === 'hann') {
      w[n] = 0.5 - 0.5 * c;
    } else if (kind === 'hamming') {
      w[n] = 0.54 - 0.46 * c;
    } else if (kind === 'blackman') {
      w[n] = 0.42 - 0.5 * c + 0.08 * Math.cos(4 * Math.PI * x);
    } else {
      const u = 2 * x - 1; // -1..1
      const root = Math.sqrt(Math.max(0, 1 - u * u));
      w[n] = besselI0(beta * root) / besselI0(beta);
    }
  }
  return w;
}

interface CandidateSpec {
  window: FirWindowKind;
  beta: number | null;
  shiftHz: number;
  label: string;
}

/** 每个长度枚举的候选窗/参数（截止偏移相对中点，范围在过渡带宽度内） */
function candidateSpecs(spec: FirSpec): CandidateSpec[] {
  const tw = spec.fs - spec.fp;
  const shifts = [-0.25 * tw, -0.125 * tw, 0, 0.125 * tw, 0.25 * tw];
  const specs: CandidateSpec[] = [];
  for (const [kind, label] of [
    ['hann', 'Hann'],
    ['hamming', 'Hamming'],
    ['blackman', 'Blackman'],
  ] as Array<[FirWindowKind, string]>) {
    for (const shiftHz of shifts) specs.push({ window: kind, beta: null, shiftHz, label });
  }
  for (let beta = 0; beta <= 12 + 1e-9; beta += 0.25) {
    const b = Math.round(beta * 4) / 4; // 消除浮点累加误差
    for (const shiftHz of shifts) {
      specs.push({ window: 'kaiser', beta: b, shiftHz, label: `Kaiser β=${b.toFixed(2)}` });
    }
  }
  return specs;
}

/** 构造一个归一化到 Σh=1 的窗截断低通候选 */
function buildCandidate(L: number, spec: FirSpec, c: CandidateSpec): Float64Array {
  const fc = (spec.fp + spec.fs) / 2 + c.shiftHz;
  const omegaC = (2 * Math.PI * fc) / spec.sampleRate;
  const m = (L - 1) / 2;
  const w = windowCoefficients(c.window, L, c.beta ?? 0);
  const h = new Float64Array(L);
  let sum = 0;
  for (let n = 0; n < L; n++) {
    const d = n - m;
    const ideal = Math.abs(d) < 1e-12 ? omegaC / Math.PI : Math.sin(omegaC * d) / (Math.PI * d);
    h[n] = ideal * w[n];
    sum += h[n];
  }
  // 归一化使系数和恰为 1（DC 增益 H(0)=Σh=1）
  for (let n = 0; n < L; n++) h[n] /= sum;
  return h;
}

export interface FirDesignProgress {
  /** 当前正在搜索的长度 */
  triedLength: number;
  /** 到目前为止实际求值的候选（257 点频响）数 */
  candidatesEvaluated: number;
}

export interface FirCandidateInfo {
  length: number;
  window: string;
  beta: number | null;
  cutoffShiftHz: number;
  maxPassError: number;
  maxStopMag: number;
  /** max(通带误差/ep, 阻带幅度/es)；≤1 表示网格合格 */
  ratio: number;
  qualified: boolean;
}

export interface FirBestCandidate {
  info: FirCandidateInfo;
  h: number[];
  metrics: FirMetrics;
  response: FirGridResponse;
}

export interface FirMethodInfo {
  family: 'window-sinc-length-search';
  robustRatio: number;
  chosenWindow: string;
  chosenBeta: number | null;
  chosenCutoffHz: number;
  chosenShiftHz: number;
  explanation: string[];
}

export type FirDesignStatus = 'qualified' | 'failed' | 'cancelled';

export interface FirDesignResult {
  status: FirDesignStatus;
  spec: FirSpec;
  /** 采用系数（cancelled 时为空） */
  h: number[];
  length: number;
  method: FirMethodInfo | null;
  metrics: FirMetrics | null;
  response: FirGridResponse | null;
  /** failed 时最接近规格的候选（仅展示，不可采用） */
  bestCandidate: FirBestCandidate | null;
  searchedLengths: number[];
  candidatesEvaluated: number;
  /** 257 点频响实际求值次数（每个候选一次 + 最终独立核验） */
  gridEvaluations: number;
  /** 设计过程中频响求和的实数乘加总数 */
  designMacs: number;
  elapsedMs: number;
  gridOnlyCaveat: string;
  /** 本实现永远不声称规格已被证明无解 */
  claimsInfeasibility: false;
}

export interface FirDesignOptions {
  onProgress?: (p: FirDesignProgress) => void;
  /** 取消令牌：返回 true 时设计在候选边界尽快中止 */
  isCancelled?: () => boolean;
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const YIELD_EVERY_CANDIDATES = 32;

function emptyCancelled(spec: FirSpec, elapsedMs: number, stats: {
  searchedLengths: number[]; candidates: number; gridEvals: number; macs: number;
}): FirDesignResult {
  return {
    status: 'cancelled',
    spec,
    h: [],
    length: 0,
    method: null,
    metrics: null,
    response: null,
    bestCandidate: null,
    searchedLengths: stats.searchedLengths,
    candidatesEvaluated: stats.candidates,
    gridEvaluations: stats.gridEvals,
    designMacs: stats.macs,
    elapsedMs,
    gridOnlyCaveat: FIR_GRID_CAVEAT,
    claimsInfeasibility: false,
  };
}

/**
 * 执行 FIR 设计。确定性、无随机数；可取消、带进度与真实求值计数。
 * 结果中的 qualified/failed 只代表“本搜索在这组 257 网格约束下是否找到合格系数”。
 */
export async function designFir(
  specInput: FirSpec,
  options: FirDesignOptions = {},
): Promise<FirDesignResult> {
  const checked = validateFirSpec(specInput);
  if (!checked.ok || !checked.spec) throw new Error(`FIR 规格非法：${checked.errors.join('；')}`);
  const spec = checked.spec;
  const startedAt = (globalThis.performance ? performance.now() : Date.now());
  const cancelled = () => options.isCancelled?.() === true;

  if (cancelled()) {
    return emptyCancelled(spec, 0, { searchedLengths: [], candidates: 0, gridEvals: 0, macs: 0 });
  }

  const maxOdd = spec.M % 2 === 1 ? spec.M : spec.M - 1;
  const candidateList = candidateSpecs(spec);
  const searchedLengths: number[] = [];
  let candidates = 0;
  let gridEvals = 0;
  let macs = 0;
  let yieldCounter = 0;

  // 每个长度上的最优候选（按归一化裕量 ratio）
  let lengthBest: FirBestCandidate | null = null;
  // 全局最优（失败时展示；合格兜底时选用）
  let globalBest: FirBestCandidate | null = null;
  // 首个达到稳健裕量策略的候选
  let robustChoice: FirBestCandidate | null = null;

  const consider = (L: number, c: CandidateSpec): FirBestCandidate => {
    const hFloat = buildCandidate(L, spec, c);
    const h = Array.from(hFloat);
    const resp = evaluateFirResponse(hFloat, spec.sampleRate);
    gridEvals += 1;
    macs += resp.macs;
    const metrics = computeFirMetrics(spec, resp, hFloat);
    const ratio = Math.max(metrics.maxPassError / spec.ep, metrics.maxStopMag / spec.es);
    const info: FirCandidateInfo = {
      length: L,
      window: c.label,
      beta: c.beta,
      cutoffShiftHz: c.shiftHz,
      maxPassError: metrics.maxPassError,
      maxStopMag: metrics.maxStopMag,
      ratio,
      qualified: metrics.constraintsOk && metrics.sumOk,
    };
    return { info, h, metrics, response: resp };
  };

  for (let L = 1; L <= maxOdd; L += 2) {
    if (cancelled()) {
      return emptyCancelled(spec, (globalThis.performance ? performance.now() : Date.now()) - startedAt, {
        searchedLengths, candidates, gridEvals, macs,
      });
    }
    searchedLengths.push(L);
    lengthBest = null;

    for (const c of candidateList) {
      if (++yieldCounter >= YIELD_EVERY_CANDIDATES) {
        yieldCounter = 0;
        await yieldToEventLoop();
        if (cancelled()) {
          return emptyCancelled(
            spec,
            (globalThis.performance ? performance.now() : Date.now()) - startedAt,
            { searchedLengths, candidates, gridEvals, macs },
          );
        }
      }
      const cand = consider(L, c);
      candidates += 1;
      if (!lengthBest || cand.info.ratio < lengthBest.info.ratio) lengthBest = cand;
      if (!globalBest || cand.info.ratio < globalBest.info.ratio) globalBest = cand;
      if (
        !robustChoice &&
        cand.info.qualified &&
        cand.info.ratio <= FIR_ROBUST_RATIO
      ) {
        robustChoice = cand;
      }
    }

    options.onProgress?.({ triedLength: L, candidatesEvaluated: candidates });

    // 升序长度：本档最优已达到稳健裕量 → 最短稳健长度，立即收工
    if (lengthBest && lengthBest.info.qualified && lengthBest.info.ratio <= FIR_ROBUST_RATIO) {
      robustChoice = lengthBest;
      break;
    }
  }

  const elapsedMs = (globalThis.performance ? performance.now() : Date.now()) - startedAt;

  const finishQualified = (chosen: FirBestCandidate, selectionNote: string): FirDesignResult => {
    // 最终用独立核验路径重算一次，结果指标/频响以核验为准
    const verified = verifyFirCoefficients(chosen.h, spec);
    gridEvals += 1;
    macs += verified.response.macs;
    const cutoffHz = (spec.fp + spec.fs) / 2 + chosen.info.cutoffShiftHz;
    const delay = linearPhaseDelaySamples(chosen.h);
    const explanation = [
      `设计方法：Kaiser/Hann/Hamming/Blackman 窗截断理想低通冲激响应，理想截止取通带/阻带中点 ${((spec.fp + spec.fs) / 2).toFixed(0)}Hz（候选还在过渡带宽度 ±25% 内微调截止），成品系数按 Σh=1 归一，DC 增益 H(0)=1。`,
      `长度搜索：只取奇长度线性相位 FIR，从 L=1 逐档到 M=${spec.M} 的最大奇数 ${maxOdd}；每档枚举 ${candidateList.length} 个窗/参数候选，共实际求值 ${candidates} 个候选、${gridEvals} 次 257 点真实复数求和（设计频响乘加约 ${macs.toLocaleString('en-US')} 次）。`,
      `选择结果：${chosen.info.window}，成品长度 L=${chosen.info.length}（≤ M=${spec.M}）${chosen.info.beta !== null ? `，β=${chosen.info.beta}` : ''}，截止偏移 ${chosen.info.cutoffShiftHz.toFixed(0)}Hz；${selectionNote}`,
      `网格指标：最大通带误差 ${verified.metrics.maxPassError.toExponential(3)}（限值 ep=${spec.ep}），最大阻带幅度 ${verified.metrics.maxStopMag.toExponential(3)}（限值 es=${spec.es}），Σh=${verified.metrics.sumH.toFixed(12)}。`,
      `试听代价：线性卷积输出保留 L_input + L_h − 1 个样本；每输入样本需 ${chosen.info.length} 次乘加，即一段 N 样本声音渲染乘加 N×${chosen.info.length}；对称线性相位群延迟 ${delay ?? (chosen.info.length - 1) / 2} 样本（约 ${(((delay ?? (chosen.info.length - 1) / 2) / spec.sampleRate) * 1000).toFixed(3)}ms @ ${spec.sampleRate}Hz），时间轴按此标注，不做播放头偏移。`,
      FIR_GRID_CAVEAT,
    ];
    const method: FirMethodInfo = {
      family: 'window-sinc-length-search',
      robustRatio: FIR_ROBUST_RATIO,
      chosenWindow: chosen.info.window,
      chosenBeta: chosen.info.beta,
      chosenCutoffHz: cutoffHz,
      chosenShiftHz: chosen.info.cutoffShiftHz,
      explanation,
    };
    return {
      status: 'qualified',
      spec,
      h: chosen.h,
      length: chosen.h.length,
      method,
      metrics: verified.metrics,
      response: verified.response,
      bestCandidate: null,
      searchedLengths,
      candidatesEvaluated: candidates,
      gridEvaluations: gridEvals,
      designMacs: macs,
      elapsedMs,
      gridOnlyCaveat: FIR_GRID_CAVEAT,
      claimsInfeasibility: false,
    };
  };

  if (robustChoice) {
    return finishQualified(robustChoice, '它是升序搜索中第一个最差归一化裕量 ≤ 0.35 的长度，即在题目误差内保留约 3 倍以上裕量，同时长度（延迟与渲染乘加）最小。');
  }
  // 没有稳健候选：若存在任何网格合格候选，取裕量最大者（如实说明裕量偏小）
  if (globalBest && globalBest.info.qualified) {
    return finishQualified(
      globalBest,
      `未找到达到稳健裕量阈值（≤${FIR_ROBUST_RATIO}）的更短设计；采用全部候选中网格裕量最大的合格候选（ratio=${globalBest.info.ratio.toFixed(3)}），其裕量相对较小，请关注网格间表现。`,
    );
  }

  // 全部候选不合格：失败，保留最接近候选，但不盖通过章、不声称无解
  const best = globalBest;
  return {
    status: 'failed',
    spec,
    h: best ? best.h : [],
    length: best ? best.h.length : 0,
    method: null,
    metrics: null,
    response: null,
    bestCandidate: best,
    searchedLengths,
    candidatesEvaluated: candidates,
    gridEvaluations: gridEvals,
    designMacs: macs,
    elapsedMs,
    gridOnlyCaveat: FIR_GRID_CAVEAT,
    claimsInfeasibility: false,
  };
}

/* ---------------- 线性 FIR 卷积（试听/导出共用） ---------------- */

export interface FirConvolutionResult {
  /** 线性卷积输出，长度恰为 input.length + h.length − 1 */
  output: Float64Array;
  /** 实际内层乘加次数，恒等于 input.length * h.length（每对 (x,h) 一次） */
  macCount: number;
  /** 渲染耗时（毫秒，performance.now 实测） */
  elapsedMs: number;
  /** 系数长度 H */
  tapCount: number;
  /** 输入长度 L */
  inputLength: number;
  /** 输出长度 L+H−1 */
  outputLength: number;
}

/**
 * 真实直接型线性 FIR 卷积（零延拓，不使用 Web Audio ConvolverNode）。
 * 完整保留 L+H−1 个样本，包括滤波器群延迟与尾部，不裁不移位。
 */
export function convolveFir(input: ArrayLike<number>, h: ArrayLike<number>): FirConvolutionResult {
  const N = input.length;
  const H = h.length;
  const Y = N + H - 1;
  const output = new Float64Array(Y);
  const startedAt = globalThis.performance ? performance.now() : Date.now();
  let macCount = 0;
  for (let n = 0; n < Y; n++) {
    let acc = 0;
    // y[n] = Σ_k h[k] x[n-k]，仅累加两端都在界内的项
    const kLo = Math.max(0, n - (N - 1));
    const kHi = Math.min(H - 1, n);
    for (let k = kLo; k <= kHi; k++) {
      acc += h[k] * input[n - k];
      macCount += 1;
    }
    output[n] = acc;
  }
  const elapsedMs = (globalThis.performance ? performance.now() : Date.now()) - startedAt;
  return { output, macCount, elapsedMs, tapCount: H, inputLength: N, outputLength: Y };
}

/** 阶跃响应：s[n] = Σ_{k=0}^{n} h[k]，终值趋近 Σh = 1 */
export function stepResponse(h: ArrayLike<number>): Float64Array {
  const s = new Float64Array(h.length);
  let acc = 0;
  for (let n = 0; n < h.length; n++) {
    acc += h[n];
    s[n] = acc;
  }
  return s;
}

/* ---------------- 基准信号（短脉冲 / 长双音，按滤波器采样率生成） ---------------- */

/** 短脉冲：0.5s 窗内首样本放一个单位幅度脉冲（其余为静音），用于观察冲激/延迟 */
export function makeFirPulse(sampleRate: number, seconds = 0.5, amp = 0.9): Float64Array {
  const len = Math.max(1, Math.round(seconds * sampleRate));
  const x = new Float64Array(len);
  x[0] = amp;
  return x;
}

/** 长双音：seconds 秒两个正弦叠加，各 amp（峰值和 2amp，默认 0.8 不超幅） */
export function makeFirLongDualTone(
  sampleRate: number,
  f1: number,
  f2: number,
  seconds = 3,
  amp = 0.4,
): Float64Array {
  const len = Math.max(1, Math.round(seconds * sampleRate));
  const x = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    x[i] = amp * Math.sin(2 * Math.PI * f1 * t) + amp * Math.sin(2 * Math.PI * f2 * t);
  }
  return x;
}

/** 依据规格选两个“深通带/深阻带”测试频率，保证 f1<fp 且 f2>fs */
export function benchmarkTones(spec: FirSpec): { f1: number; f2: number } {
  const f1 = Math.max(50, Math.min(spec.fp * 0.5, spec.fp - Math.max(1, spec.fp * 0.05)));
  const nyquist = spec.sampleRate / 2;
  let f2 = Math.min(spec.fs * 1.5, nyquist - 200);
  if (!(f2 > spec.fs)) f2 = spec.fs + (nyquist - spec.fs) * 0.5;
  f2 = Math.min(f2, nyquist - 1);
  return { f1: Math.round(f1), f2: Math.round(f2) };
}

/** 用真实复数相关测量信号在指定频率的正弦幅度（2/N·|Σ x e^{-jωn}|） */
export function measureToneAmplitude(x: ArrayLike<number>, sampleRate: number, freq: number): number {
  let re = 0;
  let im = 0;
  for (let n = 0; n < x.length; n++) {
    const th = (2 * Math.PI * freq * n) / sampleRate;
    re += x[n] * Math.cos(th);
    im += -x[n] * Math.sin(th);
  }
  return (2 * Math.hypot(re, im)) / Math.max(1, x.length);
}

/** 在脉冲卷积输出中找主峰样本位置（实测响应延迟，应接近线性相位中心） */
export function findPeakSample(y: ArrayLike<number>): { index: number; value: number } {
  let idx = 0;
  let best = -1;
  for (let i = 0; i < y.length; i++) {
    const a = Math.abs(y[i]);
    if (a > best) {
      best = a;
      idx = i;
    }
  }
  return { index: idx, value: y[idx] };
}

/** 采样率一致性闸门：禁止把 A 采样率的设计直接套到 B 采样率声源 */
export function ensureSameSampleRate(filterRate: number, sourceRate: number): void {
  if (filterRate !== sourceRate) {
    throw new Error(
      `采样率不匹配：滤波器按 ${filterRate}Hz 设计，当前声源为 ${sourceRate}Hz。` +
        `不能把 ${filterRate}Hz 的同频规格系数直接冒用为 ${sourceRate}Hz 设计；` +
        `请把 FIR 规格采样率改为 ${sourceRate}Hz 重新设计，或载入 ${filterRate}Hz 声源。`,
    );
  }
}

/* ---------------- 系数 JSON：保存 / 独立重读 / 重算 / 防篡改 ---------------- */

export const FIR_COEFFICIENT_FORMAT = 'fir-lowpass-coefficients';
export const FIR_COEFFICIENT_VERSION = 1;

export interface FirFileVerification {
  gridPoints: number;
  sumH: number;
  maxPassError: number;
  maxPassErrorHz: number;
  maxStopMag: number;
  maxStopMagHz: number;
  violationCount: number;
  qualified: boolean;
  caveat: string;
}

export interface FirFileDesignMeta {
  method: string;
  length: number;
  window: string;
  beta: number | null;
  cutoffHz: number;
  candidatesEvaluated: number;
  gridEvaluations: number;
  designMacs: number;
  elapsedMs: number;
}

export interface FirCoefficientFile {
  format: typeof FIR_COEFFICIENT_FORMAT;
  version: typeof FIR_COEFFICIENT_VERSION;
  savedAt: string;
  sampleRate: number;
  spec: FirSpec;
  h: number[];
  checksum: string;
  verification: FirFileVerification;
  design: FirFileDesignMeta;
}

/** FNV-1a 32 位十六进制（仅作文件改动校验，真正的把关是重读后独立重算频响） */
export function fnv1a32Hex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function canonicalChecksumPayload(f: { sampleRate: number; spec: FirSpec; h: number[] }): string {
  const s = f.spec;
  return [
    FIR_COEFFICIENT_FORMAT,
    FIR_COEFFICIENT_VERSION,
    f.sampleRate,
    s.fp,
    s.fs,
    s.ep,
    s.es,
    s.M,
    f.h.join(','),
  ].join('|');
}

export interface BuildCoefficientFileInput {
  spec: FirSpec;
  h: number[];
  metrics: FirMetrics;
  design: FirFileDesignMeta;
  savedAt?: string;
}

/** 由当前合格滤波器构造带采样率、校验结果与校验和的系数 JSON 对象 */
export function buildFirCoefficientFile(input: BuildCoefficientFileInput): FirCoefficientFile {
  const file: FirCoefficientFile = {
    format: FIR_COEFFICIENT_FORMAT,
    version: FIR_COEFFICIENT_VERSION,
    savedAt: input.savedAt ?? new Date().toISOString(),
    sampleRate: input.spec.sampleRate,
    spec: { ...input.spec },
    h: [...input.h],
    checksum: '',
    verification: {
      gridPoints: FIR_GRID_POINTS,
      sumH: input.metrics.sumH,
      maxPassError: input.metrics.maxPassError,
      maxPassErrorHz: input.metrics.maxPassErrorHz,
      maxStopMag: input.metrics.maxStopMag,
      maxStopMagHz: input.metrics.maxStopMagHz,
      violationCount: input.metrics.violations.length,
      qualified: input.metrics.qualified,
      caveat: FIR_GRID_CAVEAT,
    },
    design: { ...input.design },
  };
  file.checksum = fnv1a32Hex(canonicalChecksumPayload(file));
  return file;
}

export function serializeFirCoefficients(file: FirCoefficientFile): string {
  return JSON.stringify(file, null, 2);
}

export type FirJsonLoadResult =
  | { ok: true; file: FirCoefficientFile; recomputed: FirVerification }
  | { ok: false; errors: string[] };

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 独立重读系数 JSON：结构/规格/长度/系数和/校验和逐项检查，
 * 再用文件内采样率与系数重新做 257 点复数求和，与文件记录的校验结果比对。
 * 任何一项不符都拒绝采用（文件被改、采样率冒用、系数和异常均在此拦截）。
 */
export function parseFirCoefficientJson(text: string): FirJsonLoadResult {
  const errors: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: [`JSON 解析失败：${(err as Error).message}`] };
  }
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['系数文件顶层不是对象'] };
  const r = raw as Record<string, unknown>;

  if (r.format !== FIR_COEFFICIENT_FORMAT) errors.push(`format 必须是 ${FIR_COEFFICIENT_FORMAT}`);
  if (r.version !== FIR_COEFFICIENT_VERSION) errors.push(`version 必须是 ${FIR_COEFFICIENT_VERSION}`);
  if (!isFiniteNumber(r.sampleRate) || r.sampleRate <= 0) errors.push('sampleRate 非法');
  if (!Array.isArray(r.h) || r.h.length === 0) {
    errors.push('h 必须是非空数组');
  } else if (!r.h.every((v) => isFiniteNumber(v))) {
    errors.push('h 中存在非有限数值（文件可能被改坏）');
  }
  const specCheck = validateFirSpec(r.spec);
  if (!specCheck.ok) errors.push(...specCheck.errors.map((e) => `spec.${e}`));
  if (typeof r.checksum !== 'string') errors.push('checksum 必须是字符串');

  if (errors.length > 0 || !Array.isArray(r.h) || !specCheck.spec || typeof r.checksum !== 'string') {
    return { ok: false, errors };
  }

  const spec = specCheck.spec;
  const h = r.h as number[];
  const sampleRate = r.sampleRate as number;
  if (sampleRate !== spec.sampleRate) {
    errors.push(`顶层 sampleRate(${sampleRate}) 与 spec.sampleRate(${spec.sampleRate}) 不一致`);
  }
  if (h.length > spec.M) errors.push(`系数长度 ${h.length} 超过文件规格 M=${spec.M}`);

  // 校验和（覆盖采样率、规格与全部系数）
  const expectedChecksum = fnv1a32Hex(
    canonicalChecksumPayload({ sampleRate, spec, h }),
  );
  if (r.checksum !== expectedChecksum) {
    errors.push(`校验和不匹配（文件内容与 checksum 不一致，系数文件可能被修改）：文件=${r.checksum}，重算=${expectedChecksum}`);
  }

  // 系数和专项：接近零 / 不等于 1
  let sumH = 0;
  for (const v of h) sumH += v;
  if (Math.abs(sumH) < FIR_SUM_NEAR_ZERO) {
    errors.push(`系数和 Σh=${sumH.toExponential(3)} 接近 0：不满足 Σh=1 的低通直流增益要求，拒绝采用`);
  } else if (Math.abs(sumH - 1) > FIR_SUM_ONE_TOL) {
    errors.push(`系数和 Σh=${sumH.toFixed(8)} 不等于 1（偏差 ${Math.abs(sumH - 1).toExponential(2)}），拒绝采用`);
  }

  // 独立重算频响与指标
  const recomputed = verifyFirCoefficients(h, spec);
  const v = r.verification as Record<string, unknown> | undefined;
  if (v && typeof v === 'object') {
    const storedPassErr = v.maxPassError;
    const storedStop = v.maxStopMag;
    if (isFiniteNumber(storedPassErr) && Math.abs(storedPassErr - recomputed.metrics.maxPassError) > 1e-9) {
      errors.push(
        `独立重算的最大通带误差 ${recomputed.metrics.maxPassError.toExponential(3)} 与文件记录 ${Number(storedPassErr).toExponential(3)} 不一致`,
      );
    }
    if (isFiniteNumber(storedStop) && Math.abs(storedStop - recomputed.metrics.maxStopMag) > 1e-9) {
      errors.push(
        `独立重算的最大阻带幅度 ${recomputed.metrics.maxStopMag.toExponential(3)} 与文件记录 ${Number(storedStop).toExponential(3)} 不一致`,
      );
    }
    if (typeof v.qualified === 'boolean' && v.qualified !== recomputed.metrics.qualified) {
      errors.push(`文件记录 qualified=${String(v.qualified)}，但独立重算结果为 ${recomputed.metrics.qualified}（校验结论被篡改或系数已变）`);
    }
  } else {
    errors.push('verification 校验结果块缺失');
  }

  if (!recomputed.metrics.qualified) {
    errors.push('独立重算表明该系数在 257 网格上不满足所存规格（不能作为合格滤波器采用）');
  }

  if (errors.length > 0) return { ok: false, errors };

  const file = raw as FirCoefficientFile;
  return { ok: true, file, recomputed };
}
