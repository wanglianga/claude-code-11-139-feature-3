import { useEffect, useMemo, useRef, useState } from 'react';
import { WorkbenchStore } from './state/store';
import { WorkerDspPort } from './state/workerPort';
import { InProcessDspPort } from './state/inProcessPort';
import type { DspPort } from './state/ports';
import { FirStore } from './state/firStore';
import { WorkerFirDesignPort, InProcessFirDesignPort } from './state/firPort';
import { useWorkbench } from './hooks/useWorkbench';
import { AudioPlayer, type PlayMode } from './audio/player';
import { Toolbar } from './components/Toolbar';
import { SpectrogramView, type PointerMode } from './canvas/SpectrogramView';
import { InfoPanel } from './components/InfoPanel';
import { ComputePanel } from './components/ComputePanel';
import { PlaybackBar } from './components/PlaybackBar';
import { ExportPanel } from './components/ExportPanel';
import { FirStudio } from './components/fir/FirStudio';
import { parseMono16BitWav, pcmSourceFromSamples } from './dsp/wav';
import {
  generateDualTone,
  generateShortPulses,
  generateSilence,
  generateSweep,
} from './dsp/generators';
import type { CellHit } from './canvas/render';
import type { FrameSize, PcmSource } from './dsp/types';
import { idbLoadLastProject, idbPutProject } from './state/idb';
import { pcmSourceFromProject, restoreProject, serializeProject } from './state/project';

export default function App() {
  const portRef = useRef<DspPort | null>(null);
  if (!portRef.current) {
    try {
      portRef.current = new WorkerDspPort();
    } catch {
      portRef.current = new InProcessDspPort();
    }
  }
  const storeRef = useRef<WorkbenchStore | null>(null);
  if (!storeRef.current) storeRef.current = new WorkbenchStore(portRef.current);
  const store = storeRef.current;
  const state = useWorkbench(store);

  // FIR 设计区独立端口与仓库：跨页签切换保持规格/系数/结果（改源不丢规格）
  const firPortRef = useRef<WorkerFirDesignPort | InProcessFirDesignPort | null>(null);
  if (!firPortRef.current) {
    try {
      firPortRef.current = new WorkerFirDesignPort();
    } catch {
      firPortRef.current = new InProcessFirDesignPort();
    }
  }
  const firStoreRef = useRef<FirStore | null>(null);
  if (!firStoreRef.current) firStoreRef.current = new FirStore(firPortRef.current);
  const firStore = firStoreRef.current;

  const playerRef = useRef<AudioPlayer | null>(null);
  if (!playerRef.current) playerRef.current = new AudioPlayer();
  const player = playerRef.current;

  const [pointerMode, setPointerMode] = useState<PointerMode>('brush');
  const [brushFactor, setBrushFactor] = useState(0.25);
  const [hover, setHover] = useState<CellHit | null>(null);
  const [playhead, setPlayhead] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [playMode, setPlayMode] = useState<PlayMode>('source');
  const [loopRange, setLoopRange] = useState<[number, number] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [tab, setTab] = useState<'repair' | 'fir'>('repair');

  useEffect(() => player.onPlayhead((s) => setPlayhead(s)), [player]);
  useEffect(() => {
    const id = window.setInterval(() => setPlaying(player.isPlaying()), 200);
    return () => window.clearInterval(id);
  }, [player]);

  const notify = (text: string) => {
    setMessage(text);
    window.setTimeout(() => setMessage(null), 4000);
  };

  const loadSource = async (source: PcmSource) => {
    player.stop();
    setLoopRange(null);
    setPlayhead(0);
    await store.loadSource(source);
    player.setSource(source);
    setPlayMode('source');
    notify(`已载入 ${source.label}：${source.samples.length} 样本 @ ${source.sampleRate}Hz`);
  };

  const onLoadWav = async (file: File) => {
    try {
      const buf = await file.arrayBuffer();
      const source = parseMono16BitWav(buf, file.name);
      await loadSource(source);
    } catch (err) {
      notify(`WAV 读取失败：${(err as Error).message}`);
    }
  };

  const onGenerate = (kind: 'dual' | 'pulses' | 'sweep' | 'silence') => {
    const g =
      kind === 'dual'
        ? generateDualTone()
        : kind === 'pulses'
          ? generateShortPulses()
          : kind === 'sweep'
            ? generateSweep()
            : generateSilence();
    loadSource(pcmSourceFromSamples(g.samples, g.sampleRate, g.label));
  };

  const onFrameSize = (n: FrameSize) => void store.setFrameSize(n);

  const onConfirm = async () => {
    try {
      const draft = await store.confirmDraft();
      player.setProcessed(draft);
      notify(`已确认处理稿（N=${draft.frameSize}，${draft.edits.length} 个被编辑格）`);
    } catch (err) {
      notify(`确认失败：${(err as Error).message}`);
    }
  };

  const onSave = async () => {
    if (!state.source) return;
    const edits = state.confirmed?.edits ?? state.draftMask?.toEdits() ?? [];
    const spec = state.confirmed ? state.confirmed.frameSize : state.frameSize;
    const project = serializeProject(
      `proj-${Date.now()}`,
      state.source,
      spec,
      edits,
      state.gain,
    );
    await idbPutProject(project);
    notify('工程已保存到 IndexedDB（原声 16 位原值 + 帧规格 + 掩码 + 增益）');
  };

  const onRestore = async () => {
    const saved = await idbLoadLastProject();
    if (!saved) {
      notify('没有可恢复的工程');
      return;
    }
    await restoreProject(store, saved);
    const src = pcmSourceFromProject(saved);
    player.setSource(src);
    player.setProcessed(store.getState().confirmed!);
    notify(`已恢复工程 ${saved.id} 并重新算出处理声`);
  };

  const onMode = (m: PlayMode) => {
    player.setMode(m);
    setPlayMode(m);
  };

  const onLoopRange = (a: number, b: number) => {
    setLoopRange([a, b]);
    player.setLoop(a, b);
  };

  const clearLoop = () => {
    setLoopRange(null);
    player.setLoop(0, null);
  };

  const busy = state.busy !== 'idle';
  const view = useMemo(
    () =>
      state.grid && state.draftMask ? (
        <SpectrogramView
          grid={state.grid}
          mask={state.draftMask}
          maskVersion={state.maskVersion}
          store={store}
          mode={pointerMode}
          brushFactor={brushFactor}
          sampleRate={state.source!.sampleRate}
          sourceLength={state.source!.samples.length}
          playheadSample={playhead}
          onHover={setHover}
          onLoopRange={onLoopRange}
        />
      ) : (
        <div className="empty-state">
          {state.phase === 'loading' || busy
            ? '计算中…（旧结果过期会被自动丢弃，不会覆盖新稿）'
            : '请读取 WAV 或生成测试信号开始'}
        </div>
      ),
    [state.grid, state.draftMask, state.source, state.phase, busy, store, pointerMode, brushFactor, playhead],
  );

  return (
    <div className="app">
      <header>
        <h1>频谱修复工作台</h1>
        <p className="subtitle">
          sin² 窗 · 50% 重叠 WOLA · 未归一负指数 DFT / 逆变换除 N · 掩码共轭对称 · 旁路误差 ≤ 1e-8
        </p>
      </header>

      <nav className="app-tabs">
        <button
          className={`btn ${tab === 'repair' ? 'btn-active' : ''}`}
          onClick={() => setTab('repair')}
        >
          频谱修复工作台（时频掩码）
        </button>
        <button
          className={`btn ${tab === 'fir' ? 'btn-active' : ''}`}
          onClick={() => {
            player.stop(); // 离开频谱修复页时停止其固定播放条，避免与 FIR 试听叠加
            setTab('fir');
          }}
        >
          FIR 低通设计与试听
        </button>
        <span className="muted small tab-hint">
          把一次频谱修复沉淀为可复用低通系数：257 网格核验 · 真实线性 FIR · 系数 JSON 可保存重读
        </span>
      </nav>

      {tab === 'repair' ? (
        <>
      <Toolbar
        state={state}
        onLoadWav={onLoadWav}
        onGenerate={onGenerate}
        onFrameSize={onFrameSize}
        onResolveStale={(a) => store.resolveStaleMask(a)}
        onUndo={() => store.undo()}
        onSave={onSave}
        onRestore={onRestore}
        message={message}
      />

      <div className="mode-bar">
        <span className="group-label">指针模式</span>
        {(['brush', 'pan', 'loop'] as PointerMode[]).map((m) => (
          <button
            key={m}
            className={`btn ${pointerMode === m ? 'btn-active' : ''}`}
            onClick={() => setPointerMode(m)}
          >
            {m === 'brush' ? '刷写衰减' : m === 'pan' ? '平移（滚轮缩放）' : '循环选区'}
          </button>
        ))}
        <label className="factor-row">
          本笔线性倍率
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={brushFactor}
            onChange={(e) => setBrushFactor(Number(e.target.value))}
          />
          <strong>{brushFactor.toFixed(2)}</strong>
          <span className="muted">（多笔相乘，0=完全消除）</span>
        </label>
        <button className="btn btn-primary" disabled={!state.source || busy} onClick={onConfirm}>
          {state.dirty ? '确认处理稿（有未确认改动）' : '重新确认处理稿'}
        </button>
        {state.confirmed && (
          <button className="btn" onClick={() => onMode(playMode === 'source' ? 'processed' : 'source')}>
            试听切换：当前 {playMode === 'source' ? '原声' : '处理声'}
          </button>
        )}
      </div>

      <main className="main-grid">
        <section className="canvas-column">{view}</section>
        <aside className="side-column">
          <InfoPanel
            hover={hover}
            grid={state.grid}
            mask={state.draftMask}
            state={state}
          />
          <ComputePanel report={state.report} />
          <ExportPanel
            confirmed={state.confirmed}
            sampleRate={state.source?.sampleRate ?? 44100}
            gain={state.gain}
            onGain={(g) => {
              store.setGain(g);
              player.setGain(g);
            }}
          />
        </aside>
      </main>

      <PlaybackBar
        player={player}
        playing={playing}
        mode={playMode}
        hasProcessed={!!state.confirmed}
        playheadSample={playhead}
        sampleRate={state.source?.sampleRate ?? 44100}
        length={state.source?.samples.length ?? 1}
        loopRange={loopRange}
        onMode={onMode}
        onClearLoop={clearLoop}
        onSeek={(s) => player.seek(s)}
      />
        </>
      ) : (
        <FirStudio
          store={firStore}
          source={state.source}
          confirmedOutput={state.confirmed?.output ?? null}
          onGoRepair={() => setTab('repair')}
        />
      )}
    </div>
  );
}
