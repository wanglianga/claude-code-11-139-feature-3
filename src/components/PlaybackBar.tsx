import type { AudioPlayer, PlayMode } from '../audio/player';

interface Props {
  player: AudioPlayer;
  playing: boolean;
  mode: PlayMode;
  hasProcessed: boolean;
  playheadSample: number;
  sampleRate: number;
  length: number;
  loopRange: [number, number] | null;
  onMode: (m: PlayMode) => void;
  onClearLoop: () => void;
  onSeek: (sample: number) => void;
}

export function PlaybackBar(props: Props) {
  const { player, playing, mode, hasProcessed, playheadSample, sampleRate, length, loopRange } = props;
  const seconds = playheadSample / sampleRate;
  const total = length / sampleRate;
  return (
    <div className="playback-bar">
      <button className="btn" onClick={() => (playing ? player.pause() : player.play())}>
        {playing ? '暂停' : '播放'}
      </button>
      <button className="btn" onClick={() => player.stop()}>停止</button>
      <div className="mode-switch">
        <button
          className={`btn ${mode === 'source' ? 'btn-active' : ''}`}
          onClick={() => props.onMode('source')}
        >
          原声
        </button>
        <button
          className={`btn ${mode === 'processed' ? 'btn-active' : ''}`}
          disabled={!hasProcessed}
          title={hasProcessed ? '试听确认稿处理声' : '先确认处理稿'}
          onClick={() => props.onMode('processed')}
        >
          处理声
        </button>
      </div>
      <input
        type="range"
        min={0}
        max={Math.max(1, length - 1)}
        value={playheadSample}
        onChange={(e) => props.onSeek(Number(e.target.value))}
        className="seek-bar"
      />
      <span className="time-readout">
        {seconds.toFixed(3)}s / {total.toFixed(3)}s
      </span>
      {loopRange ? (
        <span className="loop-badge">
          循环 [{(loopRange[0] / sampleRate).toFixed(3)}s, {(loopRange[1] / sampleRate).toFixed(3)}s]
          <button className="btn btn-small" onClick={props.onClearLoop}>清除</button>
        </span>
      ) : (
        <span className="muted">提示：切到“循环选区”模式后在图上拖拽</span>
      )}
    </div>
  );
}
