import type { MouseEvent as ReactMouseEvent } from 'react';
import {
  type FirGridResponse,
  type FirMetrics,
  type FirSpec,
  stepResponse,
} from '../../dsp/fir';

/** Hz 格式化：6000 → 6k，48000 → 48k，93.75 之类保留一位 */
export function formatHz(f: number): string {
  if (f >= 1000) {
    const k = f / 1000;
    return `${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return `${Math.round(f)}`;
}

const W = 620;
const MAG_H = 260;
const PHASE_H = 170;
const STEM_H = 180;
const M = { l: 54, r: 16, t: 16, b: 32 };

interface XY {
  x: (f: number) => number;
  y: (v: number) => number;
  plotW: number;
  plotH: number;
}

function makeScales(spec: FirSpec, height: number, yMin: number, yMax: number): XY {
  const plotW = W - M.l - M.r;
  const plotH = height - M.t - M.b;
  const nyquist = spec.sampleRate / 2;
  return {
    plotW,
    plotH,
    x: (f) => M.l + (Math.max(0, Math.min(nyquist, f)) / nyquist) * plotW,
    y: (v) => M.t + (1 - (v - yMin) / (yMax - yMin)) * plotH,
  };
}

/** 把 SVG 内点击坐标换算成网格序号（0..256） */
function clickToGridK(
  svg: SVGSVGElement,
  ev: ReactMouseEvent<SVGSVGElement>,
  spec: FirSpec,
  height: number,
): number | null {
  const pt = svg.createSVGPoint();
  pt.x = ev.clientX;
  pt.y = ev.clientY;
  const ctm = svg.getScreenCTM();
  if (!ctm) return null;
  const p = pt.matrixTransform(ctm.inverse());
  const plotW = W - M.l - M.r;
  const plotH = height - M.t - M.b;
  if (p.x < M.l || p.x > M.l + plotW || p.y < M.t || p.y > M.t + plotH) return null;
  const nyquist = spec.sampleRate / 2;
  const f = ((p.x - M.l) / plotW) * nyquist;
  const k = Math.round((f / nyquist) * 256);
  return Math.max(0, Math.min(256, k));
}

function xTicks(spec: FirSpec): Array<{ f: number; label: string }> {
  return [
    { f: 0, label: '0' },
    { f: spec.fp, label: `fp ${formatHz(spec.fp)}` },
    { f: spec.fs, label: `fs ${formatHz(spec.fs)}` },
    { f: spec.sampleRate / 2, label: `Nyq ${formatHz(spec.sampleRate / 2)}` },
  ];
}

interface ResponsePlotProps {
  resp: FirGridResponse;
  spec: FirSpec;
  /** 仅幅度图需要（违规点） */
  metrics?: FirMetrics;
  selectedK: number | null;
  onSelectK: (k: number) => void;
  /** 旧结果失效时整体降透明度 */
  dim?: boolean;
}

/** 幅度响应：规格带、257 网格曲线、可点击违规红点与选中光标 */
export function MagnitudePlot({ resp, spec, metrics, selectedK, onSelectK, dim }: ResponsePlotProps) {
  const yMax = Math.min(4, Math.max(1.12, 1 + spec.ep + 0.08, spec.es + 0.08));
  const sc = makeScales(spec, MAG_H, 0, yMax);
  const line = Array.from(resp.mag, (m, k) => `${sc.x(resp.freqs[k]).toFixed(1)},${sc.y(m).toFixed(1)}`).join(' ');
  const ticks = xTicks(spec);
  const handleClick = (ev: ReactMouseEvent<SVGSVGElement>) => {
    const k = clickToGridK(ev.currentTarget, ev, spec, MAG_H);
    if (k !== null) onSelectK(k);
  };
  const selF = selectedK !== null ? resp.freqs[selectedK] : null;

  return (
    <svg
      viewBox={`0 0 ${W} ${MAG_H}`}
      className="fir-svg"
      style={{ opacity: dim ? 0.45 : 1 }}
      onClick={handleClick}
      role="img"
      aria-label="FIR 幅度响应"
    >
      {/* 通带/阻带区域底色 */}
      <rect x={sc.x(0)} y={M.t} width={sc.x(spec.fp) - sc.x(0)} height={sc.plotH} fill="rgba(70,211,154,0.07)" />
      <rect x={sc.x(spec.fs)} y={M.t} width={sc.x(spec.sampleRate / 2) - sc.x(spec.fs)} height={sc.plotH} fill="rgba(255,85,119,0.06)" />
      {/* 通带允许带 [1-ep, 1+ep] */}
      <rect
        x={sc.x(0)}
        y={sc.y(1 + spec.ep)}
        width={sc.x(spec.fp) - sc.x(0)}
        height={Math.max(0, sc.y(1 - spec.ep) - sc.y(1 + spec.ep))}
        fill="rgba(70,211,154,0.14)"
        stroke="rgba(70,211,154,0.6)"
        strokeDasharray="4 3"
        strokeWidth={1}
      />
      {/* 阻带上限 es */}
      <line x1={sc.x(spec.fs)} y1={sc.y(spec.es)} x2={sc.x(spec.sampleRate / 2)} y2={sc.y(spec.es)} stroke="var(--danger)" strokeDasharray="5 3" strokeWidth={1.2} />
      {/* 边缘竖线 */}
      <line x1={sc.x(spec.fp)} y1={M.t} x2={sc.x(spec.fp)} y2={M.t + sc.plotH} stroke="var(--warn)" strokeWidth={1} strokeDasharray="2 3" />
      <line x1={sc.x(spec.fs)} y1={M.t} x2={sc.x(spec.fs)} y2={M.t + sc.plotH} stroke="var(--warn)" strokeWidth={1} strokeDasharray="2 3" />
      {/* 坐标轴 */}
      <line x1={M.l} y1={M.t + sc.plotH} x2={W - M.r} y2={M.t + sc.plotH} stroke="var(--border)" />
      <line x1={M.l} y1={M.t} x2={M.l} y2={M.t + sc.plotH} stroke="var(--border)" />
      {[0, 0.5, 1].map((v) => (
        <g key={v}>
          <line x1={M.l - 4} y1={sc.y(v)} x2={M.l} y2={sc.y(v)} stroke="var(--border)" />
          <text x={M.l - 8} y={sc.y(v) + 3} textAnchor="end" className="fir-axis-text">{v.toFixed(1)}</text>
        </g>
      ))}
      <text x={M.l - 8} y={sc.y(1) - 4} textAnchor="end" className="fir-axis-text fir-label-ok">1.0</text>
      {ticks.map((t) => (
        <g key={t.label}>
          <line x1={sc.x(t.f)} y1={M.t + sc.plotH} x2={sc.x(t.f)} y2={M.t + sc.plotH + 4} stroke="var(--border)" />
          <text x={sc.x(t.f)} y={MAG_H - 10} textAnchor="middle" className="fir-axis-text">{t.label}</text>
        </g>
      ))}
      <text x={M.l} y={12} className="fir-axis-title">|H(f)|（257 网格真实复数求和）</text>
      <text x={W - M.r} y={12} textAnchor="end" className="fir-axis-title">f / Hz</text>
      {/* 响应曲线 */}
      <polyline points={line} fill="none" stroke="var(--accent-2)" strokeWidth={1.6} strokeLinejoin="round" />
      {/* 选中光标 */}
      {selectedK !== null && selF !== null && (
        <line x1={sc.x(selF)} y1={M.t} x2={sc.x(selF)} y2={M.t + sc.plotH} stroke="var(--accent)" strokeWidth={1} />
      )}
      {/* 违规点（可点击定位频率） */}
      {(metrics?.violations ?? []).map((v) => (
        <circle
          key={`v${v.k}`}
          cx={sc.x(v.f)}
          cy={sc.y(v.mag)}
          r={5}
          fill="var(--danger)"
          stroke="#fff"
          strokeWidth={1.2}
          className="fir-violation-dot"
          onClick={(e) => {
            e.stopPropagation();
            onSelectK(v.k);
          }}
        >
          <title>{`违规点 k=${v.k} f=${v.f.toFixed(1)}Hz：${v.region === 'pass' ? '||H|-1|' : '|H|'}=${v.actual.toFixed(4)} > 限值 ${v.limit}`}</title>
        </circle>
      ))}
      {selectedK !== null && (
        <circle cx={sc.x(resp.freqs[selectedK])} cy={sc.y(resp.mag[selectedK])} r={4} fill="var(--accent)" stroke="#fff" strokeWidth={1} pointerEvents="none" />
      )}
    </svg>
  );
}

/** 相位响应（包裹到 [-180,180] 度；线性相位表现为斜率 + π 跳变） */
export function PhasePlot({ resp, spec, selectedK, onSelectK, dim }: ResponsePlotProps) {
  const sc = makeScales(spec, PHASE_H, -180, 180);
  const deg = Array.from(resp.phase, (p) => (p * 180) / Math.PI);
  const line = deg.map((d, k) => `${sc.x(resp.freqs[k]).toFixed(1)},${sc.y(d).toFixed(1)}`).join(' ');
  const handleClick = (ev: ReactMouseEvent<SVGSVGElement>) => {
    const k = clickToGridK(ev.currentTarget, ev, spec, PHASE_H);
    if (k !== null) onSelectK(k);
  };
  return (
    <svg
      viewBox={`0 0 ${W} ${PHASE_H}`}
      className="fir-svg"
      style={{ opacity: dim ? 0.45 : 1 }}
      onClick={handleClick}
      role="img"
      aria-label="FIR 相位响应"
    >
      <line x1={M.l} y1={sc.y(0)} x2={W - M.r} y2={sc.y(0)} stroke="var(--border)" />
      <line x1={sc.x(spec.fp)} y1={M.t} x2={sc.x(spec.fp)} y2={M.t + sc.plotH} stroke="var(--warn)" strokeDasharray="2 3" />
      <line x1={sc.x(spec.fs)} y1={M.t} x2={sc.x(spec.fs)} y2={M.t + sc.plotH} stroke="var(--warn)" strokeDasharray="2 3" />
      <line x1={M.l} y1={M.t + sc.plotH} x2={W - M.r} y2={M.t + sc.plotH} stroke="var(--border)" />
      <line x1={M.l} y1={M.t} x2={M.l} y2={M.t + sc.plotH} stroke="var(--border)" />
      {[-180, -90, 0, 90, 180].map((v) => (
        <text key={v} x={M.l - 8} y={sc.y(v) + 3} textAnchor="end" className="fir-axis-text">{v}°</text>
      ))}
      {xTicks(spec).map((t) => (
        <text key={t.label} x={sc.x(t.f)} y={PHASE_H - 8} textAnchor="middle" className="fir-axis-text">{formatHz(t.f)}</text>
      ))}
      <text x={M.l} y={12} className="fir-axis-title">相位（包裹）</text>
      <polyline points={line} fill="none" stroke="var(--accent)" strokeWidth={1.4} strokeLinejoin="round" />
      {selectedK !== null && (
        <>
          <line x1={sc.x(resp.freqs[selectedK])} y1={M.t} x2={sc.x(resp.freqs[selectedK])} y2={M.t + sc.plotH} stroke="var(--accent-2)" strokeWidth={1} />
          <circle cx={sc.x(resp.freqs[selectedK])} cy={sc.y(deg[selectedK])} r={4} fill="var(--accent-2)" stroke="#fff" strokeWidth={1} pointerEvents="none" />
        </>
      )}
    </svg>
  );
}

interface StemPlotProps {
  h: ArrayLike<number>;
  /** 中心延迟样本（对称系数） */
  centerDelay?: number | null;
}

/** 冲激响应 = 系数 h 的茎状图，标注线性相位中心（可测延迟位置） */
export function ImpulsePlot({ h, centerDelay }: StemPlotProps) {
  const L = h.length;
  let maxAbs = 1e-9;
  for (let i = 0; i < L; i++) maxAbs = Math.max(maxAbs, Math.abs(h[i]));
  const yMax = maxAbs * 1.15;
  // 茎状图按样本序号布局（不使用频率尺度）
  const plotW = W - M.l - M.r;
  const plotH = STEM_H - M.t - M.b;
  const xAt = (n: number) => M.l + (L <= 1 ? 0 : (n / (L - 1)) * plotW);
  const yZero = M.t + plotH / 2;
  const yAt = (v: number) => yZero - (v / yMax) * (plotH / 2);
  const center = centerDelay ?? (L - 1) / 2;
  return (
    <svg viewBox={`0 0 ${W} ${STEM_H}`} className="fir-svg" role="img" aria-label="冲激响应">
      <line x1={M.l} y1={yZero} x2={W - M.r} y2={yZero} stroke="var(--border)" />
      <line x1={M.l} y1={M.t} x2={M.l} y2={M.t + plotH} stroke="var(--border)" />
      {[yMax, 0, -yMax].map((v) => (
        <text key={v} x={M.l - 8} y={yAt(v) + 3} textAnchor="end" className="fir-axis-text">{v.toFixed(2)}</text>
      ))}
      {L > 1 && (
        <line x1={xAt(center)} y1={M.t} x2={xAt(center)} y2={M.t + plotH} stroke="var(--warn)" strokeDasharray="3 3" />
      )}
      {Array.from({ length: L }, (_, n) => (
        <g key={n}>
          <line x1={xAt(n)} y1={yZero} x2={xAt(n)} y2={yAt(h[n])} stroke="var(--accent-2)" strokeWidth={1.4} />
          <circle cx={xAt(n)} cy={yAt(h[n])} r={L > 64 ? 1.6 : 2.6} fill="var(--accent-2)" />
        </g>
      ))}
      <text x={M.l} y={12} className="fir-axis-title">冲激响应 h[n]（长度 L={L}）</text>
      <text x={W - M.r} y={12} textAnchor="end" className="fir-axis-title">
        中心 m={Number.isInteger(center) ? center : center.toFixed(1)} 样本
      </text>
      <text x={xAt(0)} y={STEM_H - 8} textAnchor="middle" className="fir-axis-text">n=0</text>
      <text x={xAt(L - 1)} y={STEM_H - 8} textAnchor="middle" className="fir-axis-text">n={L - 1}</text>
    </svg>
  );
}

/** 阶跃响应：s[n]=Σ_{k≤n}h[k]，应收敛到 Σh≈1 */
export function StepPlot({ h }: StemPlotProps) {
  const s = stepResponse(h);
  const L = s.length;
  let lo = 0;
  let hi = 1.05;
  for (let i = 0; i < L; i++) {
    lo = Math.min(lo, s[i] - 0.05);
    hi = Math.max(hi, s[i] + 0.05);
  }
  const sc = makeScales({ sampleRate: 1, fp: 0, fs: 0.5, ep: 0.1, es: 0.1, M: 1 } as FirSpec, STEM_H, lo, hi);
  const plotW = W - M.l - M.r;
  const xAt = (n: number) => M.l + (L <= 1 ? 0 : (n / (L - 1)) * plotW);
  const line = Array.from(s, (v, n) => `${xAt(n).toFixed(1)},${sc.y(v).toFixed(1)}`).join(' ');
  const last = s[L - 1];
  return (
    <svg viewBox={`0 0 ${W} ${STEM_H}`} className="fir-svg" role="img" aria-label="阶跃响应">
      <line x1={M.l} y1={sc.y(1)} x2={W - M.r} y2={sc.y(1)} stroke="var(--ok)" strokeDasharray="5 3" strokeWidth={1.1} />
      <line x1={M.l} y1={M.t + sc.plotH} x2={W - M.r} y2={M.t + sc.plotH} stroke="var(--border)" />
      <line x1={M.l} y1={M.t} x2={M.l} y2={M.t + sc.plotH} stroke="var(--border)" />
      {[0, 0.5, 1].map((v) => (
        <text key={v} x={M.l - 8} y={sc.y(v) + 3} textAnchor="end" className="fir-axis-text">{v.toFixed(1)}</text>
      ))}
      <polyline points={line} fill="none" stroke="var(--accent)" strokeWidth={1.8} strokeLinejoin="round" />
      <circle cx={xAt(L - 1)} cy={sc.y(last)} r={4} fill="var(--ok)" stroke="#fff" strokeWidth={1} />
      <text x={M.l} y={12} className="fir-axis-title">阶跃响应 s[n]=Σh（终值 {last.toFixed(6)}）</text>
      <text x={xAt(L - 1)} y={STEM_H - 8} textAnchor="end" className="fir-axis-text">n={L - 1}</text>
    </svg>
  );
}
