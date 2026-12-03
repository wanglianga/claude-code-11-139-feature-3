import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { PcmSource } from '../../dsp/types';
import { checkExportable, encodeMono16BitWav } from '../../dsp/wav';
import {
  FIR_SAMPLE_PRESET,
  FIR_TIGHT_PRESET,
  benchmarkTones,
  buildFirCoefficientFile,
  convolveFir,
  findPeakSample,
  linearPhaseDelaySamples,
  makeFirLongDualTone,
  makeFirPulse,
  measureToneAmplitude,
  serializeFirCoefficients,
  type FirConvolutionResult,
  type FirGridResponse,
  type FirMetrics,
  type FirSpec,
} from '../../dsp/fir';
import { FirStore, type FirAuditionKind } from '../../state/firStore';
import { FirAuditionPlayer, type FirAuditionMode } from '../../audio/firPlayer';
import { ImpulsePlot, MagnitudePlot, PhasePlot, StepPlot, formatHz } from './FirPlots';

interface Props {
  store: FirStore;
  source: PcmSource | null;
  confirmedOutput: Float64Array | null;
  onGoRepair: () => void;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const fmtMs = (n: number) => `${n.toFixed(2)} ms`;
const fmtMac = (n: number) => n.toLocaleString('en-US');

export function FirStudio({ store, source, confirmedOutput, onGoRepair }: Props) {
  const state = useSyncExternalStore(
    store.subscribe,
    () => store.getState(),
    () => store.getState(),
  );
  const playerRef = useRef<FirAuditionPlayer | null>(null);
  if (!playerRef.current) playerRef.current = new FirAuditionPlayer();
  const player = playerRef.current;

  const [playhead, setPlayhead] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [mode, setMode] = useState<FirAuditionMode>('bypass');
  const [gain, setGain] = useState(1);
  const [exportCheck, setExportCheck] = useState<ReturnType<typeof checkExportable> | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedK, setSelectedK] = useState<number | null>(null);
  const jsonInputRef = useRef<HTMLInputElement>(null);

  const active = state.active;
  const spec = state.spec;
  const nyquist = spec.sampleRate / 2;

  useEffect(() => {
    store.setWorkbenchSource(source, confirmedOutput);
  }, [store, source, confirmedOutput]);

  // 尚无工作台声源时，合格滤波器产生后自动切到内置短脉冲，保证样例可立即试听
  useEffect(() => {
    if (active && state.auditionKind === 'workbench' && !state.workbenchSource) {
      store.setAuditionKind('pulse');
    }
  }, [active, state.auditionKind, state.workbenchSource, store]);

  useEffect(() => player.onPlayhead((s) => setPlayhead(s)), [player]);
  useEffect(() => {
    const id = window.setInterval(() => setPlaying(player.isPlaying()), 200);
    return () => window.clearInterval(id);
  }, [player]);
  useEffect(() => () => player.dispose(), [player]);
  useEffect(() => setSelectedK(null), [state.result, state.active]);

  const notify = (text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice(null), 4500);
  };

  /* ---------- 基准信号与同系数渲染（短脉冲 / 长双音） ---------- */
  const pulseSignal = useMemo(
    () => (active ? makeFirPulse(active.spec.sampleRate) : null),
    [active],
  );
  const dualInfo = useMemo(() => {
    if (!active) return null;
    const tones = benchmarkTones(active.spec);
    return { tones, signal: makeFirLongDualTone(active.spec.sampleRate, tones.f1, tones.f2, 3) };
  }, [active]);

  const benchmarks = useMemo(() => {
    if (!active || !pulseSignal || !dualInfo) return null;
    const pulseRender = convolveFir(pulseSignal, active.h);
    const dualRender = convolveFir(dualInfo.signal, active.h);
    const peak = findPeakSample(pulseRender.output);
    const delay = linearPhaseDelaySamples(active.h);
    const a1In = measureToneAmplitude(dualInfo.signal, active.spec.sampleRate, dualInfo.tones.f1);
    const a2In = measureToneAmplitude(dualInfo.signal, active.spec.sampleRate, dualInfo.tones.f2);
    const a1Out = measureToneAmplitude(dualRender.output, active.spec.sampleRate, dualInfo.tones.f1);
    const a2Out = measureToneAmplitude(dualRender.output, active.spec.sampleRate, dualInfo.tones.f2);
    return {
      pulse: { dry: pulseSignal, render: pulseRender, peak, delay },
      dual: { ...dualInfo, render: dualRender, a1In, a2In, a1Out, a2Out },
    };
  }, [active, pulseSignal, dualInfo]);

  /* ---------- 当前试听输入 ---------- */
  const audition = useMemo(() => {
    const kind: FirAuditionKind = state.auditionKind;
    if (kind === 'pulse') {
      if (!benchmarks) return null;
      return {
        dry: benchmarks.pulse.dry,
        rate: active!.spec.sampleRate,
        label: '内置短脉冲（按滤波器采样率生成）',
        render: benchmarks.pulse.render as FirConvolutionResult | null,
      };
    }
    if (kind === 'dual') {
      if (!benchmarks) return null;
      return {
        dry: benchmarks.dual.signal,
        rate: active!.spec.sampleRate,
        label: `内置长双音 ${benchmarks.dual.tones.f1}Hz + ${benchmarks.dual.tones.f2}Hz（3s）`,
        render: benchmarks.dual.render as FirConvolutionResult | null,
      };
    }
    const src = state.workbenchSource;
    const samples = state.workbenchConfirmed ?? src?.samples ?? null;
    if (!samples || !src) return null;
    return {
      dry: samples,
      rate: src.sampleRate,
      label: state.workbenchConfirmed
        ? `工作台确认声（基础确认声）· ${src.label}`
        : `工作台基础声 · ${src.label}`,
      render: null as FirConvolutionResult | null,
    };
  }, [state.auditionKind, state.workbenchSource, state.workbenchConfirmed, benchmarks, active]);

  const workbenchWet = useMemo(() => {
    if (!active || state.auditionKind !== 'workbench' || !audition) return null;
    if (audition.rate !== active.spec.sampleRate) return { mismatch: true as const };
    return { mismatch: false as const, render: convolveFir(audition.dry, active.h) };
  }, [active, state.auditionKind, audition]);

  const currentWet: FirConvolutionResult | null =
    audition?.render ?? (workbenchWet && !workbenchWet.mismatch ? workbenchWet.render : null);
  const rateMismatch = state.auditionKind === 'workbench' && workbenchWet?.mismatch === true;

  /* 把干/湿声交给播放器；切换到基准信号时默认进 FIR 模式，工作台源默认旁路 */
  useEffect(() => {
    if (!audition) {
      player.setBuffers(null);
      return;
    }
    player.setBuffers({
      dry: audition.dry,
      dryRate: audition.rate,
      wet: currentWet ? currentWet.output : null,
      wetRate: active?.spec.sampleRate ?? audition.rate,
      delaySamples: active ? linearPhaseDelaySamples(active.h) ?? (active.length - 1) / 2 : 0,
    });
    if (currentWet && (state.auditionKind === 'pulse' || state.auditionKind === 'dual')) {
      player.setMode('fir');
      setMode('fir');
    } else if (!currentWet) {
      player.setMode('bypass');
      setMode('bypass');
    } else {
      player.setMode('bypass');
      setMode('bypass');
    }
    // 仅在输入/滤波器渲染变化时重建缓冲；模式切换不触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player, audition, currentWet, active]);

  const switchMode = (m: FirAuditionMode) => {
    if (m === 'fir' && !currentWet) {
      notify(rateMismatch
        ? `采样率不匹配：滤波器 ${active?.spec.sampleRate}Hz vs 声源 ${audition?.rate}Hz，不能直接套用`
        : '尚无合格滤波器，FIR 试听不可用');
      return;
    }
    player.setMode(m);
    setMode(m);
  };

  const selectKind = (kind: FirAuditionKind) => {
    store.setAuditionKind(kind);
  };

  /* ---------- 时间轴 / 延迟标注 ---------- */
  const delaySamples = active ? linearPhaseDelaySamples(active.h) ?? (active.length - 1) / 2 : 0;
  const wetLength = currentWet?.output.length ?? 0;
  const dryLength = audition?.dry.length ?? 0;
  const activeLength = mode === 'fir' && currentWet ? wetLength : dryLength;
  const activeRate = mode === 'fir' ? active?.spec.sampleRate ?? audition?.rate ?? 48000 : audition?.rate ?? 48000;
  const sliderValue = Math.min(playhead, Math.max(0, activeLength - 1));
  const delayMarkerPct = wetLength > 1 ? (delaySamples / (wetLength - 1)) * 100 : 0;

  /* ---------- 导出（与试听同系数、同量化规则） ---------- */
  const scaleWet = (): Float64Array | null => {
    if (!currentWet) return null;
    const scaled = new Float64Array(currentWet.output.length);
    for (let i = 0; i < scaled.length; i++) scaled[i] = currentWet.output[i] * gain;
    return scaled;
  };
  const onExportCheck = () => {
    const scaled = scaleWet();
    if (!scaled) return;
    setExportCheck(checkExportable(scaled));
  };
  const onExport = () => {
    const scaled = scaleWet();
    if (!scaled || !active) return;
    const check = checkExportable(scaled);
    setExportCheck(check);
    if (!check.ok) return; // 超幅/非有限：拒绝，不暗中截顶
    const blob = encodeMono16BitWav(scaled, active.spec.sampleRate);
    downloadBlob(blob, `fir-lowpass-L${active.length}-${active.spec.sampleRate}hz.wav`);
    notify(`已导出 FIR 声音：${active.spec.sampleRate}Hz / L=${active.length}，16bit PCM（与试听共用同一系数）`);
  };

  /* ---------- 系数 JSON ---------- */
  const onSaveJson = () => {
    if (!active) return;
    const file = buildFirCoefficientFile({
      spec: active.spec,
      h: active.h,
      metrics: active.metrics,
      design: active.designMeta,
    });
    downloadBlob(
      new Blob([serializeFirCoefficients(file)], { type: 'application/json' }),
      `fir-coeff-${active.spec.sampleRate}hz-L${active.length}.json`,
    );
    notify('系数 JSON 已保存：含采样率、规格、257 点校验结果与 FNV 校验和');
  };
  const onJsonFile = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.currentTarget.value = '';
    if (!file) return;
    const text = await file.text();
    const ok = store.loadCoefficientJson(file.name, text);
    if (ok) notify(`已独立重读 ${file.name} 并重算 257 点频响，系数合格并采用`);
    else notify('系数文件未通过重读校验，已拒绝采用（错误见 JSON 面板）');
  };

  /* ---------- 绘图数据源（每条结果自带其所属规格，避免旧曲线配新坐标轴） ---------- */
  const plotSource:
    | { resp: FirGridResponse; metrics: FirMetrics; spec: FirSpec; dim: boolean; failed: boolean }
    | null = active
    ? { resp: active.response, metrics: active.metrics, spec: active.spec, dim: false, failed: false }
    : state.result
      ? state.result.status === 'failed' && state.result.bestCandidate
        ? { resp: state.result.bestCandidate.response, metrics: state.result.bestCandidate.metrics, spec: state.result.spec, dim: false, failed: true }
        : state.result.response && state.result.metrics
          ? { resp: state.result.response, metrics: state.result.metrics, spec: state.result.spec, dim: state.stale, failed: false }
          : null
      : null;

  const selectedPoint =
    selectedK !== null && plotSource ? plotSource.resp.freqs[selectedK] : null;

  const designing = state.phase === 'designing';
  const progressPct = state.progress ? Math.min(100, (state.progress.triedLength / Math.max(1, spec.M % 2 === 1 ? spec.M : spec.M - 1)) * 100) : 0;

  return (
    <section className="fir-view">
      {notice && <div className="message-banner fir-notice">{notice}</div>}

      <div className="fir-layout">
        {/* ============ 左列：规格 / JSON / 试听 / 导出 ============ */}
        <div className="fir-left">
          <div className="info-panel">
            <h3>① FIR 低通规格（程序固定设计方法，无需选算法）</h3>
            <div className="fir-preset-row">
              <button className="btn btn-primary" disabled={designing} onClick={() => void store.applyPreset(FIR_SAMPLE_PRESET)}>
                载入题目样例并设计<br /><span className="small">48k · fp6k · fs12k · ep=es0.05 · M=129</span>
              </button>
              <button className="btn btn-warn" disabled={designing} onClick={() => void store.applyPreset(FIR_TIGHT_PRESET)}>
                故意收紧 M<br /><span className="small">同规格 · M=11（预期失败）</span>
              </button>
            </div>

            <fieldset className="fir-spec-fields" disabled={designing}>
            <div className="fir-field">
              <label>采样率 Fs（Hz）</label>
              <input
                type="number"
                min={1}
                step={100}
                value={Number.isFinite(spec.sampleRate) ? spec.sampleRate : ''}
                onChange={(e) => store.updateSpec({ sampleRate: Number(e.target.value) })}
              />
              <span className="muted small">系数只对同采样率声源有效</span>
            </div>

            <div className="fir-field fir-slider-field">
              <label>通带边缘 fp <strong>{spec.fp.toLocaleString()} Hz</strong></label>
              <input type="range" min={0} max={nyquist} step={10} value={Math.min(spec.fp, nyquist)}
                onChange={(e) => store.updateSpec({ fp: Number(e.target.value) })} />
              <input type="number" min={0} max={nyquist} value={spec.fp}
                onChange={(e) => store.updateSpec({ fp: Number(e.target.value) })} />
            </div>
            <div className="fir-field fir-slider-field">
              <label>阻带边缘 fs <strong>{spec.fs.toLocaleString()} Hz</strong>（&lt; Nyquist {nyquist.toLocaleString()}）</label>
              <input type="range" min={0} max={nyquist} step={10} value={Math.min(spec.fs, nyquist)}
                onChange={(e) => store.updateSpec({ fs: Number(e.target.value) })} />
              <input type="number" min={0} max={nyquist} value={spec.fs}
                onChange={(e) => store.updateSpec({ fs: Number(e.target.value) })} />
            </div>
            <div className="fir-field fir-slider-field">
              <label>通带误差 ep <strong>{spec.ep}</strong>（||H|-1| ≤ ep）</label>
              <input type="range" min={0.01} max={0.99} step={0.01} value={spec.ep}
                onChange={(e) => store.updateSpec({ ep: Number(e.target.value) })} />
              <input type="number" min={0.001} max={0.999} step={0.005} value={spec.ep}
                onChange={(e) => store.updateSpec({ ep: Number(e.target.value) })} />
            </div>
            <div className="fir-field fir-slider-field">
              <label>阻带上限 es <strong>{spec.es}</strong>（|H| ≤ es）</label>
              <input type="range" min={0.01} max={0.99} step={0.01} value={spec.es}
                onChange={(e) => store.updateSpec({ es: Number(e.target.value) })} />
              <input type="number" min={0.001} max={0.999} step={0.005} value={spec.es}
                onChange={(e) => store.updateSpec({ es: Number(e.target.value) })} />
            </div>
            <div className="fir-field">
              <label>系数长度上限 M（正整数）</label>
              <input type="number" min={1} step={1} value={spec.M}
                onChange={(e) => store.updateSpec({ M: Number(e.target.value) })} />
            </div>
            </fieldset>

            {state.specErrors.length > 0 && (
              <div className="check-bad fir-errors">
                {state.specErrors.map((e, i) => <div key={i}>· {e}</div>)}
              </div>
            )}

            <div className="btn-row">
              <button className="btn btn-primary" disabled={designing || state.specErrors.length > 0}
                onClick={() => void store.startDesign()}>
                {designing ? '设计中…' : '开始设计 FIR'}
              </button>
              <button className="btn btn-warn" disabled={!designing} onClick={() => store.cancelDesign()}>
                取消设计
              </button>
            </div>
            {designing && (
              <div className="fir-progress">
                <div className="fir-progress-bar"><div style={{ width: `${progressPct}%` }} /></div>
                <span className="small muted">
                  正在搜索 L≤{spec.M}：当前 L={state.progress?.triedLength ?? '—'}，
                  已实际求值 {state.progress?.candidatesEvaluated ?? 0} 个候选（每个=257 点复数求和）
                </span>
              </div>
            )}
            {state.designError && <div className="check-bad">设计异常：{state.designError}</div>}
            <p className="muted small">
              拖动任一规格后，上一次合格滤波器的确认立即失效（试听/导出停用），需重新设计或重读 JSON。
            </p>
          </div>

          <div className="info-panel">
            <h3>② 系数 JSON（采样率 + 校验结果）</h3>
            <div className="btn-row">
              <button className="btn" disabled={!active} onClick={onSaveJson}>保存系数 JSON</button>
              <button className="btn" onClick={() => jsonInputRef.current?.click()}>独立重读 JSON</button>
              <input ref={jsonInputRef} type="file" accept=".json,application/json" hidden onChange={onJsonFile} />
            </div>
            {state.jsonStatus && (
              <div className="check-ok">
                已载入 {state.jsonStatus.fileName}：{state.jsonStatus.window}，Σh={state.jsonStatus.sumH.toFixed(8)}，
                记录违规 {state.jsonStatus.violationCount} 个；已按文件采样率独立重算 257 点频响并通过。
              </div>
            )}
            {state.jsonErrors && (
              <div className="check-bad fir-errors">
                <strong>系数文件被拒（{state.jsonErrors.length} 项）：</strong>
                {state.jsonErrors.map((e, i) => <div key={i}>· {e}</div>)}
              </div>
            )}
            <p className="muted small">
              JSON 含 sampleRate、规格、h、257 点校验指标与 FNV 校验和；重读后用系数真实重算频响并比对。
              48kHz 设计不会被当作另一采样率的同频规格套用。
            </p>
          </div>

          <div className="info-panel">
            <h3>③ 试听（真实线性 FIR，非卷积音效）</h3>
            <div className="fir-kind-row">
              <button className={`btn ${state.auditionKind === 'workbench' ? 'btn-active' : ''}`}
                onClick={() => selectKind('workbench')}>工作台基础声</button>
              <button className={`btn ${state.auditionKind === 'pulse' ? 'btn-active' : ''}`}
                disabled={!active} onClick={() => selectKind('pulse')}>短脉冲</button>
              <button className={`btn ${state.auditionKind === 'dual' ? 'btn-active' : ''}`}
                disabled={!active} onClick={() => selectKind('dual')}>长双音</button>
            </div>
            <div className="fir-source-label">
              {audition ? `输入：${audition.label}（${audition.rate}Hz，${dryLength} 样本）` : '请先在工作台载入声源，或先设计合格滤波器'}
              {state.auditionKind === 'workbench' && !source && (
                <button className="btn btn-small" onClick={onGoRepair}>去频谱修复页载入/生成声源</button>
              )}
            </div>
            {rateMismatch && (
              <div className="check-bad">
                采样率不匹配：滤波器按 {active?.spec.sampleRate}Hz 设计，当前工作台声源为 {audition?.rate}Hz。
                已禁止 FIR 套用；可在规格中把 Fs 改为 {audition?.rate} 重新设计，或载入同率声源。旁路仍可试听干声。
              </div>
            )}

            <div className="fir-audio-bar">
              <button className="btn" onClick={() => (playing ? player.pause() : player.play())}>
                {playing ? '暂停' : '播放'}
              </button>
              <button className="btn" onClick={() => player.stop()}>停止</button>
              <div className="mode-switch">
                <button className={`btn ${mode === 'bypass' ? 'btn-active' : ''}`} onClick={() => switchMode('bypass')}>旁路</button>
                <button className={`btn ${mode === 'fir' ? 'btn-active' : ''}`} disabled={!currentWet}
                  title={currentWet ? '播放完整线性卷积输出（含延迟与尾部）' : '需合格滤波器且采样率匹配'}
                  onClick={() => switchMode('fir')}>FIR 滤波</button>
              </div>
              <div className="fir-seek-wrap">
                <input type="range" className="seek-bar" min={0} max={Math.max(1, activeLength - 1)}
                  value={sliderValue} onChange={(e) => player.seekSample(Number(e.target.value))} />
                {mode === 'fir' && currentWet && (
                  <button
                    type="button"
                    className="fir-delay-marker"
                    style={{ left: `${delayMarkerPct}%` }}
                    title={`可测响应延迟：群延迟 m=${delaySamples} 样本 = ${((delaySamples / active!.spec.sampleRate) * 1000).toFixed(3)}ms；点击跳到该点`}
                    onClick={() => player.seekSample(delaySamples)}
                  />
                )}
              </div>
              <span className="time-readout">{(sliderValue / activeRate).toFixed(3)}s / {(activeLength / activeRate).toFixed(3)}s</span>
            </div>
            <div className="fir-timeline">
              <div className="fir-timeline-track">
                <span className="fir-tick fir-tick-start" style={{ left: '0%' }}>0</span>
                {mode === 'fir' && currentWet && (
                  <>
                    <span
                      className="fir-tick fir-tick-delay"
                      style={{
                        left: `${delayMarkerPct}%`,
                        transform: `translateX(${delayMarkerPct < 12 ? '0' : delayMarkerPct > 88 ? '-100%' : '-50%'})`,
                      }}
                    >
                      响应延迟 m={delaySamples}（{((delaySamples / active!.spec.sampleRate) * 1000).toFixed(3)}ms）
                    </span>
                    <span className="fir-tick fir-tick-end" style={{ left: '100%' }}>
                      输出末 N+H−1={wetLength}
                    </span>
                  </>
                )}
              </div>
              <p className="muted small">
                FIR 模式播放的是完整线性卷积 y=x*h，长度 {currentWet ? `${wetLength}=${dryLength}+${active!.length}−1` : '—'}；
                对称系数群延迟 (H−1)/2={delaySamples} 样本（{active ? ((delaySamples / active.spec.sampleRate) * 1000).toFixed(3) : '—'}ms）。
                播放头不做任何偏移，延迟在时间轴上可直接量到；旁路播放原输入，用于 A/B。
              </p>
            </div>
          </div>

          <div className="info-panel">
            <h3>④ 导出 FIR 声音（16bit PCM，导出前强制幅值/量化确认）</h3>
            <label className="gain-row">
              整体线性增益
              <input type="number" step={0.05} min={0.01} value={gain} onChange={(e) => setGain(Number(e.target.value))} />
              <span>×（与频谱修复导出同一 checkExportable / quantizeInt16 规则）</span>
            </label>
            <div className="btn-row">
              <button className="btn" disabled={!currentWet} onClick={onExportCheck}>导出前检查</button>
              <button className="btn btn-primary" disabled={!currentWet} onClick={onExport}>检查并导出 WAV</button>
            </div>
            {exportCheck && (
              <div className={exportCheck.ok ? 'check-ok' : 'check-bad'}>
                {exportCheck.ok
                  ? `通过：峰值 ${exportCheck.peak.toFixed(5)}，全部有限且在 [-1,1] 内；量化 ×32768 半点远离零。`
                  : `拒绝导出：${exportCheck.reason}（请调低增益；不暗中截顶）`}
              </div>
            )}
          </div>
        </div>

        {/* ============ 右列：状态 / 指标 / 图 / 基准 / 方法 ============ */}
        <div className="fir-right">
          <FirStatusBanner state={state} />

          <div className="info-panel">
            <h3>频响与核验指标（257 网格，真实复数求和）</h3>
            {plotSource ? (
              <>
                <FirMetricsTable state={state} plotSource={plotSource} />
                <div className="fir-plot-block">
                  <MagnitudePlot
                    resp={plotSource.resp}
                    spec={plotSource.spec}
                    metrics={plotSource.metrics}
                    selectedK={selectedK}
                    onSelectK={setSelectedK}
                    dim={plotSource.dim}
                  />
                  <PhasePlot
                    resp={plotSource.resp}
                    spec={plotSource.spec}
                    selectedK={selectedK}
                    onSelectK={setSelectedK}
                    dim={plotSource.dim}
                  />
                </div>
                <div className="fir-selected-readout">
                  {selectedPoint !== null && selectedK !== null && plotSource ? (
                    <span>
                      选中网格点 <strong>k={selectedK}</strong>：f=<strong>{selectedPoint.toFixed(1)} Hz</strong>
                      （{formatHz(selectedPoint)}），|H|=<strong>{plotSource.resp.mag[selectedK].toFixed(5)}</strong>，
                      相位={((plotSource.resp.phase[selectedK] * 180) / Math.PI).toFixed(1)}°
                      {plotSource.metrics.violations.some((v) => v.k === selectedK)
                        ? <span className="fir-violation-text">　● 该点为违规点</span>
                        : <span className="muted">　（非违规点，可点击图上任意位置选点）</span>}
                    </span>
                  ) : (
                    <span className="muted">点击幅度图上的红色违规点可定位频率；点击曲线任意位置可查看最近网格点。</span>
                  )}
                </div>
                {plotSource.metrics.violations.length > 0 && (
                  <div className="fir-violation-list">
                    <span className="group-label">违规点（{plotSource.metrics.violations.length}，点击定位）：</span>
                    {plotSource.metrics.violations.slice(0, 14).map((v) => (
                      <button key={v.k} className={`btn btn-small ${selectedK === v.k ? 'btn-active' : 'btn-warn'}`}
                        onClick={() => setSelectedK(v.k)}>
                        k={v.k} · {v.f.toFixed(0)}Hz · {v.region === 'pass' ? '通带误差' : '阻带幅度'} {v.actual.toFixed(3)}
                      </button>
                    ))}
                    {plotSource.metrics.violations.length > 14 && (
                      <span className="muted small">…其余 {plotSource.metrics.violations.length - 14} 个见图上红点</span>
                    )}
                  </div>
                )}
                <p className="warn-text">{state.result?.gridOnlyCaveat ?? '合规判定仅针对 257 个网格点，不证明网格之间也达标。'}</p>
              </>
            ) : (
              <div className="empty-state fir-empty">设置规格后点击“开始设计 FIR”；题目样例可一键生成合格滤波器，收紧 M 样例会如实报告失败。</div>
            )}
          </div>

          <div className="info-panel">
            <h3>冲激响应 h[n] 与阶跃响应 s[n]</h3>
            {active ? (
              <div className="fir-plot-grid-2">
                <ImpulsePlot h={active.h} centerDelay={linearPhaseDelaySamples(active.h)} />
                <StepPlot h={active.h} />
              </div>
            ) : plotSource && state.result?.bestCandidate ? (
              <div className="fir-plot-grid-2" style={{ opacity: 0.7 }}>
                <ImpulsePlot h={state.result.bestCandidate.h} />
                <StepPlot h={state.result.bestCandidate.h} />
              </div>
            ) : (
              <p className="muted">设计出系数后显示（失败时展示最接近候选，且不盖通过标记）。</p>
            )}
          </div>

          <div className="info-panel">
            <h3>同一合格滤波器应用于短脉冲与长双音（渲染乘加与耗时实测）</h3>
            {benchmarks && active ? (
              <>
                <div className="fir-table-scroll">
                <table className="fir-bench-table">
                  <thead>
                    <tr><th>信号</th><th>输入 N</th><th>系数 H</th><th>输出 N+H−1</th><th>渲染乘加 N×H</th><th>渲染耗时</th><th>实测</th><th>试听</th></tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>短脉冲</td>
                      <td>{fmtMac(benchmarks.pulse.render.inputLength)}</td>
                      <td>{active.length}</td>
                      <td>{fmtMac(benchmarks.pulse.render.outputLength)}</td>
                      <td>{fmtMac(benchmarks.pulse.render.macCount)}</td>
                      <td>{fmtMs(benchmarks.pulse.render.elapsedMs)}</td>
                      <td>主峰样本 {benchmarks.pulse.peak.index}（理论延迟 m={benchmarks.pulse.delay ?? (active.length - 1) / 2}）</td>
                      <td><button className="btn btn-small" onClick={() => selectKind('pulse')}>选此源</button></td>
                    </tr>
                    <tr>
                      <td>长双音 {benchmarks.dual.tones.f1}+{benchmarks.dual.tones.f2}Hz</td>
                      <td>{fmtMac(benchmarks.dual.render.inputLength)}</td>
                      <td>{active.length}</td>
                      <td>{fmtMac(benchmarks.dual.render.outputLength)}</td>
                      <td>{fmtMac(benchmarks.dual.render.macCount)}</td>
                      <td>{fmtMs(benchmarks.dual.render.elapsedMs)}</td>
                      <td>
                        {benchmarks.dual.tones.f1}Hz：{benchmarks.dual.a1In.toFixed(3)}→{benchmarks.dual.a1Out.toFixed(3)}
                        （{((20 * Math.log10(Math.max(1e-9, benchmarks.dual.a1Out / Math.max(1e-9, benchmarks.dual.a1In))))).toFixed(2)}dB）；
                        {benchmarks.dual.tones.f2}Hz：{benchmarks.dual.a2In.toFixed(3)}→{benchmarks.dual.a2Out.toFixed(4)}
                        （{((20 * Math.log10(Math.max(1e-9, benchmarks.dual.a2Out / Math.max(1e-9, benchmarks.dual.a2In))))).toFixed(1)}dB）
                      </td>
                      <td><button className="btn btn-small" onClick={() => selectKind('dual')}>选此源</button></td>
                    </tr>
                  </tbody>
                </table>
                </div>
                <p className="muted small">
                  两行渲染与左列试听/导出引用同一 {active.origin === 'json' ? 'JSON 重读' : '设计'} 系数 h；
                  乘加计数为直接卷积实际内层迭代次数（每对 x/h 一次），耗时为 performance.now 实测。
                </p>
              </>
            ) : (
              <p className="muted">合格滤波器产生后，这里对短脉冲（0.5s 首样本脉冲）与 3s 长双音（频率自动选在深通带/深阻带）执行同一线性 FIR。</p>
            )}
          </div>

          <div className="info-panel">
            <h3>设计工作、成品长度与试听代价说明</h3>
            <MethodExplanation state={state} />
          </div>
        </div>
      </div>
    </section>
  );
}

/* plotSource 的类型由 FirGridResponse/FirMetrics 直接给出 */

function FirStatusBanner({ state }: { state: ReturnType<FirStore['getState']> }) {
  if (state.phase === 'designing') {
    return (
      <div className="fir-status fir-status-design">
        <strong>设计进行中</strong>：窗函数长度/参数搜索在 Worker 中执行，可点“取消设计”中止；过期作业不会覆盖结果。
      </div>
    );
  }
  if (state.stale && !state.active && state.result) {
    return (
      <div className="fir-status fir-status-warn">
        <strong>⚠️ 规格已拖动/修改，旧确认立即失效</strong>：图中降透明度展示的是上一次规格（Fs={state.result.spec.sampleRate}，
        fp={state.result.spec.fp}，fs={state.result.spec.fs}，M={state.result.spec.M}）的结果，仅作参考；
        试听与导出已停用。请按新规格重新设计，或重新载入匹配的系数 JSON。
      </div>
    );
  }
  if (state.active) {
    return (
      <div className="fir-status fir-status-ok">
        <strong>✅ 合格滤波器已确认{state.active.origin === 'json' ? '（来自 JSON 独立重算）' : ''}</strong>
        ：L={state.active.length} ≤ M={state.active.spec.M}，Σh={state.active.metrics.sumH.toFixed(10)}；
        257 网格最大通带误差 {state.active.metrics.maxPassError.toExponential(2)} ≤ ep={state.active.spec.ep}，
        最大阻带幅度 {state.active.metrics.maxStopMag.toExponential(2)} ≤ es={state.active.spec.es}。
        试听与导出共用此系数。
      </div>
    );
  }
  if (state.phase === 'failed' && state.result?.bestCandidate) {
    const b = state.result.bestCandidate;
    return (
      <div className="fir-status fir-status-bad">
        <strong>❌ 设计失败 / 未找到合格系数（L≤{state.result.spec.M} 的全部搜索候选均未达标）</strong>。
        最接近候选 L={b.info.length}（{b.info.window}）：最大通带误差 {b.metrics.maxPassError.toFixed(4)}（限值 {state.result.spec.ep}）、
        最大阻带幅度 {b.metrics.maxStopMag.toFixed(4)}（限值 {state.result.spec.es}）——
        该候选<strong>不盖通过标记、不可用于试听导出</strong>。这只说明本搜索未找到，<strong>不声称该规格已被证明无解</strong>；
        可放宽 ep/es、增大 M 或更换规格后重试。
      </div>
    );
  }
  if (state.phase === 'cancelled') {
    return <div className="fir-status fir-status-warn"><strong>⏹ 设计已取消</strong>：未产生确认滤波器，旧确认状态保持不变（若有）。</div>;
  }
  if (state.phase === 'invalid' || state.specErrors.length > 0) {
    return <div className="fir-status fir-status-bad"><strong>规格无效</strong>：请按错误提示修正后再设计。</div>;
  }
  return <div className="fir-status fir-status-idle"><strong>就绪</strong>：默认已填入题目样例规格，点击“开始设计 FIR”或上方样例按钮。</div>;
}

function FirMetricsTable({
  state,
  plotSource,
}: {
  state: ReturnType<FirStore['getState']>;
  plotSource: { resp: FirGridResponse; metrics: FirMetrics; spec: FirSpec; failed: boolean };
}) {
  const m = plotSource.metrics;
  const specForTable = plotSource.spec;
  const rows: Array<[string, string]> = [
    ['网格点数', '257（0 与 Nyquist 等距）'],
    ['通带网格范围', `k=0..${m.kPassEdge}（f ≤ ${(m.kPassEdge * (specForTable.sampleRate / 2) / 256).toFixed(1)}Hz）`],
    ['阻带网格范围', `k=${m.kStopEdge}..256（f ≥ ${(m.kStopEdge * (specForTable.sampleRate / 2) / 256).toFixed(1)}Hz）`],
    ['最大通带误差 ||H|-1|', `${m.maxPassError.toExponential(4)} @ ${m.maxPassErrorHz.toFixed(1)}Hz（限值 ep=${specForTable.ep}）`],
    ['最大阻带幅度 |H|', `${m.maxStopMag.toExponential(4)} @ ${m.maxStopMagHz.toFixed(1)}Hz（限值 es=${specForTable.es}）`],
    ['系数和 Σh', `${m.sumH.toFixed(12)}（要求 =1；${m.sumOk ? '满足' : m.sumNearZero ? '接近零，非法' : '偏差过大'}）`],
    ['网格违规点数', `${m.violations.length}`],
  ];
  if (state.active) {
    rows.push(['成品长度 L / 上限 M', `${state.active.length} / ${state.active.spec.M}`]);
    rows.push(['窗 / 参数', `${state.active.designMeta.window}${state.active.designMeta.beta !== null ? ` / β=${state.active.designMeta.beta}` : ''}`]);
    rows.push(['设计耗时', `${state.active.designMeta.elapsedMs.toFixed(1)} ms`]);
    rows.push(['设计实际求值', `${state.active.designMeta.candidatesEvaluated} 候选 / ${state.active.designMeta.gridEvaluations} 次网格频响`]);
    rows.push(['设计频响乘加', `${fmtMac(state.active.designMeta.designMacs)} 次实数乘加`]);
    rows.push(['系数来源', state.active.origin === 'json' ? `JSON 重读（${state.active.fileName ?? ''}，重算通过）` : '本次 Worker/进程内设计']);
  } else if (state.result) {
    rows.push(['本次搜索', `${state.result.candidatesEvaluated} 候选 / ${state.result.gridEvaluations} 次网格频响 / ${state.result.elapsedMs.toFixed(1)}ms`]);
    rows.push(['设计频响乘加', `${fmtMac(state.result.designMacs)} 次`]);
  }
  return (
    <table className="fir-metrics-table">
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}><td>{k}</td><td>{v}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

function MethodExplanation({ state }: { state: ReturnType<FirStore['getState']> }) {
  const fromDesign = state.active?.origin === 'design' && state.result?.method && state.result.h === state.active.h
    ? state.result.method.explanation
    : null;
  if (fromDesign) {
    return (
      <ul className="prep-list fir-explain">
        {fromDesign.map((line, i) => <li key={i}>{line}</li>)}
      </ul>
    );
  }
  if (state.active) {
    const a = state.active;
    return (
      <ul className="prep-list fir-explain">
        <li>系数来自{a.origin === 'json' ? '系数 JSON 独立重读' : '设计'}：{a.designMeta.window}{a.designMeta.beta !== null ? `，β=${a.designMeta.beta}` : ''}，成品长度 L={a.length}（≤ M={a.spec.M}），截止 {a.designMeta.cutoffHz.toFixed(0)}Hz。</li>
        <li>重读后已用文件采样率 {a.spec.sampleRate}Hz 对 257 个网格点做真实复数求和并重算指标：最大通带误差 {a.metrics.maxPassError.toExponential(3)}、最大阻带幅度 {a.metrics.maxStopMag.toExponential(3)}、Σh={a.metrics.sumH.toFixed(10)}。</li>
        <li>试听代价：卷积输出 N+L−1 样本，每段渲染乘加 N×L；群延迟 {(a.length - 1) / 2} 样本（{(((a.length - 1) / 2) / a.spec.sampleRate * 1000).toFixed(3)}ms），时间轴标注且不偏移播放头。</li>
        <li>{a.metrics.violations.length === 0 ? '该系数在这 257 个网格点上全部满足规格。' : `仍有 ${a.metrics.violations.length} 个网格违规点。`}</li>
        <li>{state.result?.gridOnlyCaveat ?? '合规判定仅针对 257 个网格点，不证明网格之间也达标。'}</li>
      </ul>
    );
  }
  if (state.result?.status === 'failed' && state.result.bestCandidate) {
    const b = state.result.bestCandidate;
    return (
      <ul className="prep-list fir-explain">
        <li>已执行固定搜索：奇长度 L=1..{state.result.spec.M} 的最大奇数，每档枚举 Hann/Hamming/Blackman 与 Kaiser β=0..12（步长 0.25）及截止偏移，共 {state.result.candidatesEvaluated} 个候选、{state.result.gridEvaluations} 次 257 点真实求和、约 {fmtMac(state.result.designMacs)} 乘加，耗时 {state.result.elapsedMs.toFixed(1)}ms。</li>
        <li>最接近候选为 L={b.info.length}（{b.info.window}），归一化最差裕量 ratio={b.info.ratio.toFixed(3)}（&gt;1 即不合格）；界面保留其曲线/冲激供查看，但不授予通过标记。</li>
        <li>程序不替用户选择算法，也不把失败解释为“规格无解”；请放宽指标或增大 M 后由同一程序重新搜索。</li>
        <li>{state.result.gridOnlyCaveat}</li>
      </ul>
    );
  }
  return <p className="muted small">设计完成后，这里给出本次设计的方法、搜索工作量、成品长度与试听/渲染代价的完整说明。</p>;
}
