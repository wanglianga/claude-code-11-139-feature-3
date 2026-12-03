import { FRAME_SIZES, type FrameSize } from '../dsp/types';
import type { WorkbenchState } from '../state/store';

interface Props {
  state: WorkbenchState;
  onLoadWav: (file: File) => void;
  onGenerate: (kind: 'dual' | 'pulses' | 'sweep' | 'silence') => void;
  onFrameSize: (n: FrameSize) => void;
  onResolveStale: (action: 'apply' | 'discard') => void;
  onUndo: () => void;
  onSave: () => void;
  onRestore: () => void;
  message: string | null;
}

export function Toolbar(props: Props) {
  const { state } = props;
  return (
    <div className="toolbar">
      <div className="toolbar-group">
        <span className="group-label">声源</span>
        <label className="btn">
          读取 WAV
          <input
            type="file"
            accept=".wav,audio/wav,audio/wave"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) props.onLoadWav(f);
              e.currentTarget.value = '';
            }}
          />
        </label>
        <button className="btn" onClick={() => props.onGenerate('dual')}>双音</button>
        <button className="btn" onClick={() => props.onGenerate('pulses')}>短脉冲</button>
        <button className="btn" onClick={() => props.onGenerate('sweep')}>扫频</button>
        <button className="btn" onClick={() => props.onGenerate('silence')}>全静音</button>
      </div>

      <div className="toolbar-group">
        <span className="group-label">帧长 N（跳距 N/2）</span>
        {FRAME_SIZES.map((n) => (
          <button
            key={n}
            className={`btn ${state.frameSize === n ? 'btn-active' : ''}`}
            disabled={!state.source || state.busy !== 'idle'}
            onClick={() => props.onFrameSize(n)}
          >
            {n}
          </button>
        ))}
        <button className="btn" disabled={state.historyDepth === 0} onClick={props.onUndo}>
          撤销({state.historyDepth})
        </button>
      </div>

      <div className="toolbar-group">
        <button className="btn" disabled={!state.source} onClick={props.onSave}>保存工程</button>
        <button className="btn" onClick={props.onRestore}>恢复上次工程</button>
      </div>

      {state.reconfirm && (
        <div className="reconfirm-banner">
          已从 N={state.reconfirm.oldFrameSize} 切到 N={state.frameSize}：旧掩码共 {state.reconfirm.edits.length} 格，
          新规格下 {state.reconfirm.dropped} 格越界将被跳过。请明确裁决：
          <button className="btn btn-warn" onClick={() => props.onResolveStale('apply')}>沿用旧掩码</button>
          <button className="btn" onClick={() => props.onResolveStale('discard')}>丢弃</button>
        </div>
      )}
      {props.message && <div className="message-banner">{props.message}</div>}
    </div>
  );
}
