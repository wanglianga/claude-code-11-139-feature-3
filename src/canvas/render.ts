import type { GridPayload } from '../state/protocol';
import type { MaskGrid } from '../dsp/mask';
import { magnitudeToShade } from '../dsp/spectrum';

/** 视口：连续帧坐标与频率箱范围（含端点） */
export interface Viewport {
  f0: number;
  f1: number;
  b0: number;
  b1: number;
}

export function fullViewport(grid: GridPayload): Viewport {
  return { f0: 0, f1: Math.max(1, grid.frameCount - 1), b0: 0, b1: grid.binCount - 1 };
}

/** 幅度底图：每个谱格 1 像素，着色一次后反复 drawImage 缩放 */
export function renderBaseLayer(grid: GridPayload): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = grid.frameCount;
  canvas.height = grid.binCount;
  const ctx = canvas.getContext('2d')!;
  const image = ctx.createImageData(grid.frameCount, grid.binCount);
  const { magnitudes, binCount } = grid;
  for (let f = 0; f < grid.frameCount; f++) {
    for (let b = 0; b < binCount; b++) {
      const shade = magnitudeToShade(magnitudes[f * binCount + b]);
      // 深蓝底 → 暖黄顶的简单渐变
      const r = Math.round(20 + shade * 235);
      const g = Math.round(24 + shade * 180);
      const bl = Math.round(48 + shade * 40);
      const p = ((binCount - 1 - b) * grid.frameCount + f) * 4; // bin 0 位于底部
      image.data[p] = r;
      image.data[p + 1] = g;
      image.data[p + 2] = bl;
      image.data[p + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/** 掩码叠加层：被衰减格按 (1-倍率) 着红色，倍率 0 为纯红 */
export function renderMaskLayer(grid: GridPayload, mask: MaskGrid | null): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = grid.frameCount;
  canvas.height = grid.binCount;
  const ctx = canvas.getContext('2d')!;
  const image = ctx.createImageData(grid.frameCount, grid.binCount);
  if (mask) {
    for (let f = 0; f < grid.frameCount; f++) {
      for (let b = 0; b < grid.binCount; b++) {
        const factor = mask.get(f, b);
        if (factor === 1) continue;
        const strength = 1 - factor;
        const p = ((grid.binCount - 1 - b) * grid.frameCount + f) * 4;
        image.data[p] = 255;
        image.data[p + 1] = 45;
        image.data[p + 2] = 85;
        image.data[p + 3] = Math.round(255 * strength);
      }
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

export interface CellHit {
  frame: number;
  bin: number;
}

/** 像素坐标 → 帧/箱（箱号按自下而上递增） */
export function hitTest(
  x: number,
  y: number,
  width: number,
  height: number,
  view: Viewport,
  grid: GridPayload,
): CellHit | null {
  const fx = view.f0 + (x / width) * (view.f1 - view.f0);
  const by = view.b1 - (y / height) * (view.b1 - view.b0);
  const frame = Math.round(fx);
  const bin = Math.round(by);
  if (frame < 0 || frame >= grid.frameCount || bin < 0 || bin >= grid.binCount) return null;
  return { frame, bin };
}

/** 播放头样本位置 → 像素 x（窗中心位于样本 m·hop，故连续帧坐标 = sample/hop） */
export function playheadX(sample: number, hop: number, width: number, view: Viewport): number {
  const frameCoord = sample / hop;
  return ((frameCoord - view.f0) / (view.f1 - view.f0)) * width;
}

/** 帧 m 的实际样本支撑，用于界面明确“谱格不是音频硬边界” */
export function frameSampleSupport(
  m: number,
  starts: Int32Array,
  n: number,
  sourceLength: number,
): [number, number] {
  const s = starts[m];
  return [Math.max(0, s), Math.min(sourceLength - 1, s + n - 1)];
}
