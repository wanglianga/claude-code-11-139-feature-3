import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GridPayload } from '../state/protocol';
import type { MaskGrid } from '../dsp/mask';
import type { WorkbenchStore } from '../state/store';
import {
  frameSampleSupport,
  fullViewport,
  hitTest,
  playheadX,
  renderBaseLayer,
  renderMaskLayer,
  type CellHit,
  type Viewport,
} from './render';

export type PointerMode = 'brush' | 'pan' | 'loop';

interface Props {
  grid: GridPayload;
  mask: MaskGrid;
  /** 掩码原地修改的版本号，驱动叠加层与画布重绘 */
  maskVersion: number;
  store: WorkbenchStore;
  mode: PointerMode;
  brushFactor: number;
  sampleRate: number;
  sourceLength: number;
  playheadSample: number;
  onHover: (hit: CellHit | null) => void;
  onLoopRange: (startSample: number, endSample: number) => void;
}

interface DragState {
  kind: PointerMode;
  lastX: number;
  lastY: number;
  lastCell: CellHit | null;
  viewAtStart: Viewport;
  /** 循环选区按下时的帧坐标 */
  anchorFrame: number;
}

export function SpectrogramView(props: Props) {
  const { grid, mask, maskVersion, store, mode, brushFactor, sampleRate, sourceLength, playheadSample } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<Viewport>(() => fullViewport(grid));
  const [size, setSize] = useState({ w: 800, h: 420 });
  const dragRef = useRef<DragState | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  const baseLayer = useMemo(() => renderBaseLayer(grid), [grid]);
  const maskLayer = useMemo(() => renderMaskLayer(grid, mask), [grid, mask, maskVersion]);

  // 换新网格（换 N / 换源）时复位视口
  useEffect(() => {
    setView(fullViewport(grid));
  }, [grid]);

  // 容器尺寸
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== size.w * dpr || canvas.height !== size.h * dpr) {
      canvas.width = size.w * dpr;
      canvas.height = size.h * dpr;
    }
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0b0e16';
    ctx.fillRect(0, 0, size.w, size.h);
    ctx.imageSmoothingEnabled = false;

    const v = viewRef.current;
    const sx = size.w / (v.f1 - v.f0);
    const sy = size.h / (v.b1 - v.b0);
    // 源矩形（离屏图层坐标）→ 目标矩形
    ctx.drawImage(baseLayer, v.f0, grid.binCount - 1 - v.b1, v.f1 - v.f0, v.b1 - v.b0, 0, 0, size.w, size.h);
    ctx.globalAlpha = 0.85;
    ctx.drawImage(maskLayer, v.f0, grid.binCount - 1 - v.b1, v.f1 - v.f0, v.b1 - v.b0, 0, 0, size.w, size.h);
    ctx.globalAlpha = 1;
    void sx;
    void sy;

    drawAxes(ctx, size.w, size.h, v, grid, sampleRate);

    // 播放头
    const x = playheadX(playheadSample, grid.hop, size.w, v);
    if (x >= 0 && x <= size.w) {
      ctx.strokeStyle = '#7df9ff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, size.h);
      ctx.stroke();
    }
  }, [baseLayer, maskLayer, grid, size, sampleRate, playheadSample]);

  useEffect(() => {
    draw();
  }, [draw]);

  // 播放头每帧重绘
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      draw();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [draw]);

  const zoomAt = useCallback(
    (px: number, py: number, factor: number) => {
      const v = viewRef.current;
      const fAt = v.f0 + (px / size.w) * (v.f1 - v.f0);
      const bAt = v.b1 - (py / size.h) * (v.b1 - v.b0);
      const nf0 = fAt - (fAt - v.f0) * factor;
      const nf1 = fAt + (v.f1 - fAt) * factor;
      const nb0 = bAt - (bAt - v.b0) * factor;
      const nb1 = bAt + (v.b1 - bAt) * factor;
      setView(clampViewport({ f0: nf0, f1: nf1, b0: nb0, b1: nb1 }, grid));
    },
    [grid, size],
  );

  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault();
      const rect = canvasRef.current!.getBoundingClientRect();
      const factor = e.deltaY > 0 ? 1.25 : 0.8;
      zoomAt(e.clientX - rect.left, e.clientY - rect.top, factor);
    },
    [zoomAt],
  );

  const cellsBetween = (a: CellHit, b: CellHit): CellHit[] => {
    const steps = Math.max(Math.abs(b.frame - a.frame), Math.abs(b.bin - a.bin), 1);
    const out: CellHit[] = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      out.push({
        frame: Math.round(a.frame + (b.frame - a.frame) * t),
        bin: Math.round(a.bin + (b.bin - a.bin) * t),
      });
    }
    return out;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const hit = hitTest(x, y, size.w, size.h, viewRef.current, grid);
    dragRef.current = {
      kind: mode,
      lastX: x,
      lastY: y,
      lastCell: hit,
      viewAtStart: viewRef.current,
      anchorFrame: viewRef.current.f0 + (x / size.w) * (viewRef.current.f1 - viewRef.current.f0),
    };
    if (mode === 'brush' && hit) {
      store.beginStroke();
      store.paint([{ ...hit, factor: brushFactor }]);
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTest(x, y, size.w, size.h, viewRef.current, grid);
    if (!dragRef.current) {
      props.onHover(hit);
      return;
    }
    const drag = dragRef.current;
    if (drag.kind === 'pan') {
      const dv = drag.viewAtStart;
      const df = ((x - drag.lastX) / size.w) * (dv.f1 - dv.f0);
      const db = ((y - drag.lastY) / size.h) * (dv.b1 - dv.b0);
      setView(
        clampViewport({ f0: dv.f0 - df, f1: dv.f1 - df, b0: dv.b0 + db, b1: dv.b1 + db }, grid),
      );
    } else if (drag.kind === 'brush' && hit && drag.lastCell) {
      const path = cellsBetween(drag.lastCell, hit);
      store.paint(path.map((c) => ({ ...c, factor: brushFactor })));
      drag.lastCell = hit;
    } else if (drag.kind === 'loop') {
      const v = viewRef.current;
      const fNow = v.f0 + (x / size.w) * (v.f1 - v.f0);
      const fLo = Math.max(0, Math.min(drag.anchorFrame, fNow));
      const fHi = Math.min(grid.frameCount - 1, Math.max(drag.anchorFrame, fNow));
      const sA = Math.round(fLo * grid.hop);
      const sB = Math.min(sourceLength - 1, Math.round(fHi * grid.hop));
      if (sB > sA) props.onLoopRange(sA, sB);
    }
    props.onHover(hit);
  };

  const onPointerUp = () => {
    dragRef.current = null;
  };

  const onPointerLeave = () => props.onHover(null);

  return (
    <div ref={wrapRef} className="spectrogram-wrap">
      <canvas
        ref={canvasRef}
        className="spectrogram-canvas"
        style={{ width: size.w, height: size.h, cursor: mode === 'pan' ? 'grab' : 'crosshair' }}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerLeave}
      />
    </div>
  );
}

function clampViewport(v: Viewport, grid: GridPayload): Viewport {
  const maxB = grid.binCount - 1;
  let { f0, f1, b0, b1 } = v;
  if (f1 - f0 < 2) {
    const mid = (f0 + f1) / 2;
    f0 = mid - 1;
    f1 = mid + 1;
  }
  if (b1 - b0 < 2) {
    const mid = (b0 + b1) / 2;
    b0 = mid - 1;
    b1 = mid + 1;
  }
  f0 = Math.max(-2, Math.min(grid.frameCount - 2, f0));
  f1 = Math.max(1, Math.min(grid.frameCount - 1 + 2, f1));
  b0 = Math.max(0, Math.min(maxB - 1, b0));
  b1 = Math.max(1, Math.min(maxB, b1));
  return { f0, f1, b0, b1 };
}

function drawAxes(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  v: Viewport,
  grid: GridPayload,
  sampleRate: number,
): void {
  ctx.fillStyle = 'rgba(8,10,16,0.72)';
  ctx.font = '11px ui-monospace, monospace';
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 1;

  // 频率轴（右侧标注，每 70px 一档）
  const yStep = 70;
  for (let y = 0; y <= h; y += yStep) {
    const bin = v.b1 - (y / h) * (v.b1 - v.b0);
    const hz = bin * grid.binHz;
    const label = hz >= 1000 ? `${(hz / 1000).toFixed(2)}k` : `${Math.round(hz)}`;
    ctx.fillText(`${label}Hz`, w - 62, y + 12);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // 时间轴（底部标注）
  const xStep = 90;
  for (let x = 0; x <= w; x += xStep) {
    const frameCoord = v.f0 + (x / w) * (v.f1 - v.f0);
    const seconds = (frameCoord * grid.hop) / sampleRate;
    ctx.fillText(`${seconds.toFixed(3)}s`, x + 4, h - 6);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
}

export { frameSampleSupport };
