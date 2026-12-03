import { useState } from 'react';
import type { ConfirmedDraft } from '../state/store';
import { checkExportable, encodeMono16BitWav } from '../dsp/wav';

interface Props {
  confirmed: ConfirmedDraft | null;
  sampleRate: number;
  gain: number;
  onGain: (g: number) => void;
}

/**
 * 导出面板：先做非有限值与 [-1,1] 幅值检查，
 * 超幅只提示调整整体增益，绝不暗中截顶。
 */
export function ExportPanel({ confirmed, sampleRate, gain, onGain }: Props) {
  const [check, setCheck] = useState<ReturnType<typeof checkExportable> | null>(null);

  const runCheck = () => {
    if (!confirmed) return;
    const scaled = new Float64Array(confirmed.output.length);
    for (let i = 0; i < scaled.length; i++) scaled[i] = confirmed.output[i] * gain;
    setCheck(checkExportable(scaled));
  };

  const doExport = () => {
    if (!confirmed) return;
    const scaled = new Float64Array(confirmed.output.length);
    for (let i = 0; i < scaled.length; i++) scaled[i] = confirmed.output[i] * gain;
    const result = checkExportable(scaled);
    setCheck(result);
    if (!result.ok) return; // 超幅：拒绝导出，等待用户调增益
    const blob = encodeMono16BitWav(scaled, sampleRate);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `repaired-n${confirmed.frameSize}.wav`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="info-panel">
      <h3>导出 WAV（单声道 16bit PCM）</h3>
      {!confirmed ? (
        <p className="muted">先在下方“确认处理稿”后才能导出。播放、循环与导出引用同一确认稿。</p>
      ) : (
        <>
          <label className="gain-row">
            整体线性增益
            <input
              type="number"
              step={0.05}
              min={0.01}
              value={gain}
              onChange={(e) => onGain(Number(e.target.value))}
            />
            <span>×（线性，非分贝）</span>
          </label>
          <div className="btn-row">
            <button className="btn" onClick={runCheck}>导出前检查</button>
            <button className="btn btn-primary" onClick={doExport}>检查并导出</button>
          </div>
          {check && (
            <div className={check.ok ? 'check-ok' : 'check-bad'}>
              {check.ok
                ? `通过：峰值 ${check.peak.toFixed(5)}，全部有限且在 [-1,1] 内`
                : `拒绝导出：${check.reason}`}
            </div>
          )}
          <p className="muted small">
            量化规则：×32768 → 最近整数（半点远离零）→ 限制到 [-32768,32767]，读回误差 ≤ 1/32768。
          </p>
        </>
      )}
    </div>
  );
}
