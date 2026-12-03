import type { CellHit } from '../canvas/render';
import { frameSampleSupport } from '../canvas/render';
import type { GridPayload } from '../state/protocol';
import type { MaskGrid } from '../dsp/mask';
import type { WorkbenchState } from '../state/store';

interface Props {
  hover: CellHit | null;
  grid: GridPayload | null;
  mask: MaskGrid | null;
  state: WorkbenchState;
}

/**
 * 显示当前指向/圈中的实际频箱、时间支撑范围与修改倍率，
 * 并明确提示谱格边界不是完全无影响的音频边界。
 */
export function InfoPanel({ hover, grid, mask, state }: Props) {
  if (!hover || !grid || !mask || !state.source) {
    return (
      <div className="info-panel">
        <h3>选区信息</h3>
        <p className="muted">将指针移到频谱上查看频箱、时间支撑与倍率。</p>
      </div>
    );
  }
  const [s0, s1] = frameSampleSupport(hover.frame, grid.starts, grid.n, state.source!.samples.length);
  const factor = mask.get(hover.frame, hover.bin);
  const hz = hover.bin * grid.binHz;
  const t0 = s0 / state.source!.sampleRate;
  const t1 = s1 / state.source!.sampleRate;
  return (
    <div className="info-panel">
      <h3>选区信息</h3>
      <table>
        <tbody>
          <tr><td>帧号 m</td><td>{hover.frame} / {grid.frameCount - 1}</td></tr>
          <tr><td>实际频箱 k</td><td>{hover.bin} / {grid.binCount - 1}（{hz.toFixed(1)} Hz）</td></tr>
          <tr><td>窗起点样本</td><td>{grid.starts[hover.frame]}（源外补零）</td></tr>
          <tr><td>时间支撑样本</td><td>[{s0}, {s1}]，共 {s1 - s0 + 1} 点</td></tr>
          <tr><td>时间支撑秒</td><td>{t0.toFixed(4)}s – {t1.toFixed(4)}s</td></tr>
          <tr><td>当前倍率</td><td className={factor === 1 ? '' : 'edited'}>{factor.toFixed(4)}（线性，非分贝）</td></tr>
        </tbody>
      </table>
      <p className="warn-text">
        注意：单格修改经 sin² 窗与 50% 重叠合成，会影响该帧支撑内的相邻时间样本，
        谱格边界不是完全无影响的音频边界。
      </p>
    </div>
  );
}
