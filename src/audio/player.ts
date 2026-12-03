import type { PcmSource } from '../dsp/types';
import type { ConfirmedDraft } from '../state/store';

export type PlayMode = 'source' | 'processed';

/**
 * Web Audio 播放引擎。
 * 原声与处理声各自构造成 AudioBuffer，A/B 切换、选区循环、播放头
 * 全部引用同一个确认稿；未确认时处理声不可用。
 */
export class AudioPlayer {
  private ctx: AudioContext | null = null;
  private node: AudioBufferSourceNode | null = null;
  private gainNode: GainNode | null = null;
  private sourceBuffer: AudioBuffer | null = null;
  private processedBuffer: AudioBuffer | null = null;
  private mode: PlayMode = 'source';
  private playing = false;
  private startedAt = 0;
  private offsetSeconds = 0;
  private loop: { start: number; end: number } | null = null;
  private sampleRate = 44100;
  private length = 0;
  private rafId = 0;
  private playheadListeners = new Set<(sample: number) => void>();

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = 1;
      this.gainNode.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  /** 载入源；处理声待确认稿产生后再调用 setProcessed */
  setSource(source: PcmSource): void {
    const ctx = this.ensureCtx();
    this.stopInternal();
    this.sampleRate = source.sampleRate;
    this.length = source.samples.length;
    this.sourceBuffer = ctx.createBuffer(1, source.samples.length, source.sampleRate);
    this.sourceBuffer.copyToChannel(Float32Array.from(source.samples), 0);
    this.processedBuffer = null;
    this.offsetSeconds = 0;
  }

  /** 确认稿 → 处理声音频缓冲（不含整体增益；增益由 GainNode 控制，导出时另行相乘） */
  setProcessed(draft: ConfirmedDraft): void {
    const ctx = this.ensureCtx();
    const wasMode = this.mode;
    this.stopInternal();
    const buf = ctx.createBuffer(1, draft.output.length, this.sampleRate);
    buf.copyToChannel(Float32Array.from(draft.output), 0);
    this.processedBuffer = buf;
    this.mode = wasMode;
  }

  setGain(gain: number): void {
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(gain, this.ctx.currentTime);
    }
  }

  setMode(mode: PlayMode): void {
    if (mode === 'processed' && !this.processedBuffer) return;
    const pos = this.currentSample();
    this.mode = mode;
    if (this.playing) {
      this.stopInternal();
      this.playFrom(pos);
    }
  }

  getMode(): PlayMode {
    return this.mode;
  }

  hasProcessed(): boolean {
    return this.processedBuffer !== null;
  }

  /** 选区循环，样本坐标；null 表示整段 */
  setLoop(startSample: number, endSample: number | null): void {
    this.loop =
      endSample === null
        ? null
        : {
            start: Math.max(0, startSample) / this.sampleRate,
            end: Math.min(this.length - 1, endSample) / this.sampleRate,
          };
    if (this.playing) {
      const pos = this.currentSample();
      this.stopInternal();
      this.playFrom(pos);
    }
  }

  play(): void {
    if (this.playing) return;
    this.playFrom(Math.round(this.offsetSeconds * this.sampleRate));
  }

  private playFrom(sample: number): void {
    const ctx = this.ensureCtx();
    const buffer = this.mode === 'processed' ? this.processedBuffer : this.sourceBuffer;
    if (!buffer) return;
    void ctx.resume();
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    if (this.loop) {
      node.loop = true;
      node.loopStart = this.loop.start;
      node.loopEnd = this.loop.end;
    }
    let offset = sample / this.sampleRate;
    if (this.loop && (offset < this.loop.start || offset >= this.loop.end)) {
      offset = this.loop.start;
    }
    node.connect(this.gainNode!);
    node.start(0, offset);
    node.onended = () => {
      if (!this.loop && this.node === node) this.stopInternal();
    };
    this.node = node;
    this.startedAt = ctx.currentTime;
    this.offsetSeconds = offset;
    this.playing = true;
    this.tick();
  }

  pause(): void {
    if (!this.playing) return;
    this.offsetSeconds = this.currentSeconds();
    this.stopInternal();
  }

  seek(sample: number): void {
    const clamped = Math.max(0, Math.min(this.length - 1, sample));
    if (this.playing) {
      this.stopInternal();
      this.playFrom(clamped);
    } else {
      this.offsetSeconds = clamped / this.sampleRate;
      this.emit(clamped);
    }
  }

  private stopInternal(): void {
    if (this.node) {
      try {
        this.node.onended = null;
        this.node.stop();
      } catch {
        /* 已停止 */
      }
      this.node.disconnect();
      this.node = null;
    }
    this.playing = false;
    cancelAnimationFrame(this.rafId);
  }

  stop(): void {
    this.stopInternal();
    this.offsetSeconds = 0;
    this.emit(0);
  }

  isPlaying(): boolean {
    return this.playing;
  }

  private currentSeconds(): number {
    if (!this.ctx || !this.playing) return this.offsetSeconds;
    let t = this.offsetSeconds + (this.ctx.currentTime - this.startedAt);
    if (this.loop) {
      const span = this.loop.end - this.loop.start;
      if (t >= this.loop.end) t = this.loop.start + ((t - this.loop.start) % span);
    }
    return t;
  }

  currentSample(): number {
    return Math.min(this.length - 1, Math.round(this.currentSeconds() * this.sampleRate));
  }

  onPlayhead(fn: (sample: number) => void): () => void {
    this.playheadListeners.add(fn);
    return () => this.playheadListeners.delete(fn);
  }

  private tick = (): void => {
    this.emit(this.currentSample());
    if (this.playing) this.rafId = requestAnimationFrame(this.tick);
  };

  private emit(sample: number): void {
    for (const fn of this.playheadListeners) fn(sample);
  }
}
