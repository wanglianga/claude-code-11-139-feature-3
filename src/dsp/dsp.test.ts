import { describe, expect, it } from 'vitest';
import { dftDirect, fftRadix2 } from './fft';
import { sineSquaredWindow } from './window';
import { analyze, frameStartsFor, rebuild, synthesize } from './stft';
import { applyMaskToFrame, MaskGrid } from './mask';
import {
  checkExportable,
  encodeMono16BitWav,
  parseMono16BitWav,
  pcmSourceFromSamples,
  quantizeInt16,
} from './wav';
import {
  generateDualTone,
  generateShortPulses,
  generateSilence,
  generateSweep,
} from './generators';
import { buildMagnitudeGrid } from './spectrum';
import { FRAME_SIZES, type ComplexFrame } from './types';

const maxAbsDiff = (a: Float64Array, b: Float64Array): number => {
  expect(a.length).toBe(b.length);
  let d = 0;
  for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
};

const randomSignal = (len: number, seed = 7): Float64Array => {
  // 确定性 LCG，避免测试依赖随机状态
  let s = seed;
  const out = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    out[i] = (s / 0x7fffffff) * 2 - 1;
  }
  return out;
};

describe('FFT 基 2 实现', () => {
  it('与逐项 DFT 在所有 2 的幂长度上一致', () => {
    for (const n of FRAME_SIZES) {
      const x = randomSignal(n, n);
      const re1 = new Float64Array(x);
      const im1 = new Float64Array(n);
      const re2 = new Float64Array(x);
      const im2 = new Float64Array(n);
      fftRadix2(re1, im1, false);
      dftDirect(re2, im2, false);
      expect(maxAbsDiff(re1, re2)).toBeLessThan(1e-10);
      expect(maxAbsDiff(im1, im2)).toBeLessThan(1e-10);
    }
  });

  it('逆变换除 N 后精确还原因果输入', () => {
    for (const n of FRAME_SIZES) {
      const x = randomSignal(n + 3, n);
      const re = new Float64Array(x.subarray(0, n));
      const im = new Float64Array(n);
      const origRe = new Float64Array(re);
      fftRadix2(re, im, false);
      fftRadix2(re, im, true);
      expect(maxAbsDiff(re, origRe)).toBeLessThan(1e-12);
      // 虚部残差在机器精度量级（11 级蝶式累积，N=2048 约 1e-14）
      let maxIm = 0;
      for (const v of im) maxIm = Math.max(maxIm, Math.abs(v));
      expect(maxIm).toBeLessThan(1e-13);
    }
  });

  it('拒绝非 2 的幂长度', () => {
    expect(() => fftRadix2(new Float64Array(3), new Float64Array(3), false)).toThrow();
  });
});

describe('sin² 窗与帧起点', () => {
  it('窗公式 w[j]=sin²(π(j+0.5)/N) 且严格为正', () => {
    for (const n of FRAME_SIZES) {
      const w = sineSquaredWindow(n);
      for (let j = 0; j < n; j++) {
        const expectVal = Math.sin((Math.PI * (j + 0.5)) / n) ** 2;
        expect(w[j]).toBeCloseTo(expectVal, 15);
        expect(w[j]).toBeGreaterThan(0);
      }
    }
  });

  it('帧起点从 -N/2 开始、跳距 N/2，末帧仍与源相交', () => {
    const n = 1024;
    const hop = n >> 1;
    for (const len of [1, 10, 511, 1024, 1025, 3000, 44100]) {
      const starts = frameStartsFor(len, n);
      expect(starts[0]).toBe(-hop);
      for (let m = 1; m < starts.length; m++) {
        expect(starts[m] - starts[m - 1]).toBe(hop);
      }
      const last = starts[starts.length - 1];
      expect(last).toBeLessThanOrEqual(len - 1); // 与源相交
      expect(last + hop).toBeGreaterThan(len - 1); // 再后一帧就不相交
    }
  });

  it('空源返回空帧序列', () => {
    expect(frameStartsFor(0, 512).length).toBe(0);
    const r = rebuild(new Float64Array(0), 512, null);
    expect(r.output.length).toBe(0);
  });
});

describe('旁路重建（掩码全 1）', () => {
  const signals: Array<[string, () => Float64Array]> = [
    ['双音', () => generateDualTone().samples],
    ['首尾脉冲', () => generateShortPulses().samples],
    ['扫频', () => generateSweep().samples],
    ['全静音', () => generateSilence().samples],
    ['随机长度 1', () => randomSignal(1)],
    ['随机长度 17', () => randomSignal(17)],
    ['随机长度 4099', () => randomSignal(4099)],
    ['随机长度 44100', () => randomSignal(44100)],
  ];

  for (const n of FRAME_SIZES) {
    for (const [name, make] of signals) {
      it(`N=${n} 上 ${name} 逐样本误差 <= 1e-8`, () => {
        const src = make();
        const result = rebuild(src, n, null);
        expect(result.output.length).toBe(src.length);
        const d = maxAbsDiff(result.output, src);
        expect(d).toBeLessThanOrEqual(1e-8);
      });
    }
  }

  it('每个源位置的 Σw² 都为正（不存在未归一位置）', () => {
    const src = randomSignal(1000);
    const a = analyze(src, 512);
    const frames = a.frames.map((f) => ({ re: new Float64Array(f.re), im: new Float64Array(f.im) }));
    const s = synthesize(frames, a.starts, a.window, a.n, a.sourceLength);
    for (let i = 0; i < src.length; i++) {
      expect(s.w2Sum[i]).toBeGreaterThan(0);
    }
  });

  it('重复重建位级一致（重开工程算出相同声音）', () => {
    const src = generateDualTone(32000, 1).samples;
    const mask = new MaskGrid(analyze(src, 512).frames.length, 512);
    mask.paintRect(2, 5, 30, 40, 0.25);
    const r1 = rebuild(src, 512, mask).output;
    const r2 = rebuild(src, 512, mask).output;
    expect(Array.from(r1)).toEqual(Array.from(r2));
  });
});

describe('掩码编辑与实信号约束', () => {
  it('多笔刷写按倍率相乘且限制在 [0,1]', () => {
    const mask = new MaskGrid(10, 512);
    mask.paint(3, 20, 0.5);
    mask.paint(3, 20, 0.25);
    expect(mask.get(3, 20)).toBeCloseTo(0.125, 15);
    expect(() => mask.paint(0, 0, 1.1)).toThrow();
    expect(() => mask.paint(0, 0, -0.1)).toThrow();
    expect(() => mask.paint(0, 0, Number.NaN)).toThrow();
  });

  it('越界帧号/箱号被拒绝', () => {
    const mask = new MaskGrid(4, 256); // halfBins=128
    expect(() => mask.paint(4, 0, 0.5)).toThrow();
    expect(() => mask.paint(0, 129, 0.5)).toThrow();
  });

  it('镜像负频率箱后 IDFT 结果为实数且目标能量被衰减', () => {
    const n = 512;
    const src = generateDualTone(44100, 1, 440, 3000, 0.4).samples;
    const analysis = analyze(src, n);
    const bin3000 = Math.round((3000 * n) / 44100);

    // 先确认分析谱在该箱确实有能量
    const before = Math.hypot(
      analysis.frames[10].re[bin3000],
      analysis.frames[10].im[bin3000],
    );
    expect(before).toBeGreaterThan(1);

    const mask = new MaskGrid(analysis.frames.length, n);
    mask.paintRect(0, analysis.frames.length - 1, bin3000, bin3000, 0);

    const edited = analysis.frames.map<ComplexFrame>((f) => ({
      re: new Float64Array(f.re),
      im: new Float64Array(f.im),
    }));
    for (let m = 0; m < edited.length; m++) {
      applyMaskToFrame(edited[m].re, edited[m].im, m, mask);
      // 共轭对称：X[N-k] = conj(X[k])
      for (let k = 1; k < n / 2; k++) {
        expect(edited[m].re[n - k]).toBeCloseTo(edited[m].re[k], 12);
        expect(edited[m].im[n - k]).toBeCloseTo(-edited[m].im[k], 12);
      }
      // 被清零的箱及其镜像都为 0（允许 -0）
      expect(edited[m].re[bin3000]).toBeCloseTo(0, 15);
      expect(edited[m].re[n - bin3000]).toBeCloseTo(0, 15);
    }

    const { output } = synthesize(edited, analysis.starts, analysis.window, n, src.length);
    for (const v of output) expect(Number.isFinite(v)).toBe(true);
    // 处理后 RMS 应明显下降（移除了一个 0.4 幅值分量）
    const rms = (x: Float64Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
    expect(rms(output)).toBeLessThan(rms(src) * 0.8);
  });

  it('直流与 Nyquist 箱只写一次且自共轭', () => {
    const n = 256;
    const mask = new MaskGrid(2, n);
    mask.paint(0, 0, 0.5);
    mask.paint(0, n / 2, 0.25);
    const re = new Float64Array(n).fill(1);
    const im = new Float64Array(n);
    applyMaskToFrame(re, im, 0, mask);
    expect(re[0]).toBeCloseTo(0.5, 15);
    expect(re[n / 2]).toBeCloseTo(0.25, 15);
  });

  it('稀疏编辑可序列化并在换 N 后按边界重新确认', () => {
    const mask256 = new MaskGrid(40, 256);
    mask256.paintRect(0, 39, 100, 128, 0.3); // 含 256 规格的高箱
    const edits = mask256.toEdits();
    const mask512 = MaskGrid.fromEdits(80, 512, edits); // halfBins=256，全部可容纳
    expect(mask512.get(0, 100)).toBeCloseTo(0.3, 15);
    const maskSmall = MaskGrid.fromEdits(20, 256, edits);
    expect(maskSmall.get(0, 100)).toBeCloseTo(0.3, 15);
    expect(maskSmall.get(19, 100)).toBeCloseTo(0.3, 15);
    // 帧号越界的旧编辑被跳过：只容纳 10 帧时，编辑数恰好为 10 帧 × 29 箱
    const maskTiny = MaskGrid.fromEdits(10, 256, edits);
    expect(maskTiny.get(9, 100)).toBeCloseTo(0.3, 15);
    expect(maskTiny.editedCellCount()).toBe(10 * 29);
    expect(maskSmall.editedCellCount()).toBe(20 * 29);
  });
});

describe('量化与 WAV 编解码', () => {
  it('半点远离零、对称量化并限制到 16 位范围', () => {
    const q = quantizeInt16(new Float64Array([0.5 / 32768, -0.5 / 32768, 1.5 / 32768, -1.5 / 32768]));
    expect(Array.from(q)).toEqual([1, -1, 2, -2]);
    const clamped = quantizeInt16(new Float64Array([2, -2, 1, -1]));
    expect(Array.from(clamped)).toEqual([32767, -32768, 32767, -32768]);
  });

  it('读回误差至多 1/32768', () => {
    const src = randomSignal(5000).map((v) => v * 0.9);
    const pcm = pcmSourceFromSamples(src, 44100, 't');
    for (let i = 0; i < src.length; i++) {
      expect(Math.abs(pcm.samples[i] - src[i])).toBeLessThanOrEqual(1 / 32768 + 1e-16);
      expect(pcm.ints[i]).toBe(Math.round(src[i] * 32768));
    }
  });

  it('WAV 打包后按相同规则解析，保留采样率与原值', () => {
    const gen = generateShortPulses(48000, 0.2);
    const blob = encodeMono16BitWav(gen.samples, gen.sampleRate);
    return blob.arrayBuffer().then((buf) => {
      const parsed = parseMono16BitWav(buf, '回读');
      expect(parsed.sampleRate).toBe(48000);
      expect(parsed.samples.length).toBe(gen.samples.length);
      expect(maxAbsDiff(parsed.samples, pcmSourceFromSamples(gen.samples, 48000, 'x').samples)).toBe(0);
      expect(parsed.ints[0]).toBe(quantizeInt16(gen.samples)[0]);
    });
  });

  it('拒绝非单声道/非16bit/非PCM WAV', () => {
    const build = (channels: number, bits: number, fmt: number) => {
      const buf = new ArrayBuffer(44);
      const v = new DataView(buf);
      const w = (o: number, t: string) => {
        for (let i = 0; i < 4; i++) v.setUint8(o + i, t.charCodeAt(i));
      };
      w(0, 'RIFF'); v.setUint32(4, 36, true); w(8, 'WAVE'); w(12, 'fmt ');
      v.setUint32(16, 16, true);
      v.setUint16(20, fmt, true);
      v.setUint16(22, channels, true);
      v.setUint32(24, 44100, true);
      v.setUint32(28, 44100 * channels * (bits / 8), true);
      v.setUint16(32, channels * (bits / 8), true);
      v.setUint16(34, bits, true);
      w(36, 'data'); v.setUint32(40, 0, true);
      return buf;
    };
    expect(() => parseMono16BitWav(build(2, 16, 1), 'x')).toThrow(/单声道/);
    expect(() => parseMono16BitWav(build(1, 24, 1), 'x')).toThrow(/16 bit/);
    expect(() => parseMono16BitWav(build(1, 16, 3), 'x')).toThrow(/PCM/);
  });

  it('导出检查拦截非有限值与超幅，且不做截顶', () => {
    expect(checkExportable(new Float64Array([0.5, Number.POSITIVE_INFINITY])).ok).toBe(false);
    const over = checkExportable(new Float64Array([0.5, 1.0001]));
    expect(over.ok).toBe(false);
    expect(over.reason).toMatch(/整体增益/);
    expect(checkExportable(new Float64Array([-1, 0, 1])).ok).toBe(true);
  });
});

describe('计算量报告与绘图矩阵', () => {
  it('报告真实复数乘加与峰值工作数组，而非帧率', () => {
    const src = randomSignal(20000);
    const r = rebuild(src, 1024, null);
    const rep = r.report;
    const expectButterfliesPerFft = (1024 / 2) * Math.log2(1024);
    expect(rep.totalButterflies).toBe(expectButterfliesPerFft * 2 * rep.frameCount);
    expect(rep.totalComplexAdds).toBe(rep.totalButterflies * 2);
    expect(rep.peakWorkArrays.length).toBeGreaterThan(0);
    expect(rep.peakBytes).toBeGreaterThan(0);
    expect(rep.preparations.join('')).toContain('位反转');
    expect(rep.directDftMacsPerFrame).toBe(1024 * 1024);
  });

  it('幅度矩阵维度为 M × (N/2+1)，含每箱带宽与帧时长', () => {
    const src = randomSignal(8000);
    const analysis = analyze(src, 512);
    const grid = buildMagnitudeGrid(analysis, 44100);
    expect(grid.binCount).toBe(257);
    expect(grid.frameCount).toBe(analysis.frames.length);
    expect(grid.binHz).toBeCloseTo(44100 / 512, 6);
    expect(grid.frameSeconds).toBeCloseTo(256 / 44100, 9);
  });
});

describe('题目指定的端到端场景', () => {
  it('全静音：分析与重建均为 0', () => {
    const src = generateSilence(44100, 0.5).samples;
    for (const n of FRAME_SIZES) {
      const r = rebuild(src, n, null);
      expect(r.output.every((v) => v === 0)).toBe(true);
    }
  });

  it('首尾脉冲在所有 N 下首尾样本精确还原（误差 <= 1e-8）', () => {
    const src = generateShortPulses().samples;
    for (const n of FRAME_SIZES) {
      const r = rebuild(src, n, null);
      expect(Math.abs(r.output[0] - src[0])).toBeLessThanOrEqual(1e-8);
      expect(Math.abs(r.output[src.length - 1] - src[src.length - 1])).toBeLessThanOrEqual(1e-8);
    }
  });

  it('连续刷写后整体旁路仍可回到与源一致（撤销语义在 DSP 层等价于丢弃掩码）', () => {
    const src = generateDualTone().samples;
    const n = 512;
    const mask = new MaskGrid(analyze(src, n).frames.length, n);
    for (let f = 0; f < 20; f++) mask.paint(f, 50 + (f % 7), 0.8);
    const edited = rebuild(src, n, mask).output;
    expect(maxAbsDiff(edited, src)).toBeGreaterThan(1e-8); // 确实改动了声音
    const bypass = rebuild(src, n, null).output; // 撤销掩码
    expect(maxAbsDiff(bypass, src)).toBeLessThanOrEqual(1e-8);
  });

  it('同一双音在不同 N 下圈选衰减：实际频箱随 N 改变', () => {
    const gen = generateDualTone(44100, 1, 440, 3000);
    const pcm = pcmSourceFromSamples(gen.samples, 44100, gen.label);
    const bins = FRAME_SIZES.map((n) => Math.round((3000 * n) / 44100));
    expect(new Set(bins).size).toBeGreaterThan(1); // 箱号确实随 N 变化
    for (const n of FRAME_SIZES) {
      const analysis = analyze(pcm.samples, n);
      const target = Math.round((3000 * n) / 44100);
      const mask = new MaskGrid(analysis.frames.length, n);
      mask.paintRect(0, analysis.frames.length - 1, target, target, 0);
      const r = rebuild(pcm.samples, n, mask);
      expect(r.output.length).toBe(pcm.samples.length);
      expect(r.report.N).toBe(n);
    }
  });
});
