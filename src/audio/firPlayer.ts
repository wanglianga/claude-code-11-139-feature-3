/**
 * FIR 试听播放器：旁路（干声）与 FIR（真实线性卷积湿声）各持一个 AudioBuffer，
 * 湿声长度严格为 L_input + L_h − 1，从样本 0 原样播放——
 * 不裁剪群延迟、不用播放头偏移把延迟掩掉。时间轴坐标随当前模式的缓冲区采样率。
 */

export type FirAuditionMode = 'bypass' | 'fir';

export interface FirAuditionBuffers {
  dry: Float64Array;
  dryRate: number;
  wet: Float64Array | null;
  wetRate: number;
  /** 理论群延迟（样本），用于时间轴标注与“跳到延迟点” */
  delaySamples: number;
}

export class FirAuditionPlayer {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private node: AudioBufferSourceNode | null = null;
  private dryBuffer: AudioBuffer | null = null;
  private wetBuffer: AudioBuffer | null = null;
  private mode: FirAuditionMode = 'bypass';
  private playing = false;
  private startedAt = 0;
  private offsetSeconds = 0;
  private rafId = 0;
  private delaySamples = 0;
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

  /** 更换试听素材（输入或滤波器变化）：停止并回到 0，重建两个缓冲区 */
  setBuffers(b: FirAuditionBuffers | null): void {
    this.stopInternal();
    if (!b) {
      this.dryBuffer = null;
      this.wetBuffer = null;
      this.delaySamples = 0;
      this.offsetSeconds = 0;
      this.emit(0);
      return;
    }
    const ctx = this.ensureCtx();
    this.dryBuffer = ctx.createBuffer(1, b.dry.length, b.dryRate);
    this.dryBuffer.copyToChannel(Float32Array.from(b.dry), 0);
    this.wetBuffer = b.wet ? ctx.createBuffer(1, b.wet.length, b.wetRate) : null;
    if (b.wet && this.wetBuffer) {
      this.wetBuffer.copyToChannel(Float32Array.from(b.wet), 0);
    }
    this.delaySamples = b.delaySamples;
    this.offsetSeconds = 0;
    this.emit(0);
  }

  getMode(): FirAuditionMode {
    return this.mode;
  }

  hasWet(): boolean {
    return this.wetBuffer !== null;
  }

  getDelaySamples(): number {
    return this.delaySamples;
  }

  /** 当前模式缓冲区长度（样本） */
  activeLength(): number {
    return this.activeBuffer()?.length ?? 0;
  }

  setMode(mode: FirAuditionMode): void {
    if (mode === 'fir' && !this.wetBuffer) return;
    const seconds = this.currentSeconds(); // 两缓冲共享 t=0 起点，按秒保持位置
    this.mode = mode;
    if (this.playing) {
      this.stopInternal();
      this.playFrom(seconds);
    }
  }

  play(): void {
    if (this.playing) return;
    this.playFrom(this.offsetSeconds);
  }

  pause(): void {
    if (!this.playing) return;
    this.offsetSeconds = this.currentSeconds();
    this.stopInternal();
  }

  stop(): void {
    this.stopInternal();
    this.offsetSeconds = 0;
    this.emit(0);
  }

  /** 按当前模式样本坐标跳转（滑块/延迟标记使用） */
  seekSample(sample: number): void {
    const len = this.activeLength();
    if (len === 0) return;
    const clamped = Math.max(0, Math.min(len - 1, sample));
    const seconds = clamped / this.activeRate();
    if (this.playing) {
      this.stopInternal();
      this.playFrom(seconds);
    } else {
      this.offsetSeconds = seconds;
      this.emit(clamped);
    }
  }

  isPlaying(): boolean {
    return this.playing;
  }

  onPlayhead(fn: (sample: number) => void): () => void {
    this.playheadListeners.add(fn);
    return () => this.playheadListeners.delete(fn);
  }

  dispose(): void {
    this.stopInternal();
    this.playheadListeners.clear();
    if (this.ctx) void this.ctx.close().catch(() => undefined);
    this.ctx = null;
  }

  private activeBuffer(): AudioBuffer | null {
    return this.mode === 'fir' ? this.wetBuffer : this.dryBuffer;
  }

  private activeRate(): number {
    const buf = this.activeBuffer();
    return buf?.sampleRate ?? this.dryBuffer?.sampleRate ?? 48000;
  }

  private playFrom(offsetSeconds: number): void {
    const buffer = this.activeBuffer();
    if (!buffer || !this.gainNode) return;
    const ctx = this.ensureCtx();
    void ctx.resume();
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(this.gainNode);
    const off = Math.max(0, Math.min(offsetSeconds, Math.max(0, buffer.duration - 0.001)));
    node.start(0, off);
    node.onended = () => {
      if (this.node === node) this.stopInternal();
    };
    this.node = node;
    this.startedAt = ctx.currentTime;
    this.offsetSeconds = off;
    this.playing = true;
    this.tick();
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

  private currentSeconds(): number {
    if (!this.ctx || !this.playing) return this.offsetSeconds;
    return this.offsetSeconds + (this.ctx.currentTime - this.startedAt);
  }

  currentSample(): number {
    const len = this.activeLength();
    if (len === 0) return 0;
    return Math.min(len - 1, Math.max(0, Math.round(this.currentSeconds() * this.activeRate())));
  }

  private tick = (): void => {
    this.emit(this.currentSample());
    if (this.playing) this.rafId = requestAnimationFrame(this.tick);
  };

  private emit(sample: number): void {
    for (const fn of this.playheadListeners) fn(sample);
  }
}
