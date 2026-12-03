import { describe, expect, it } from 'vitest';
import {
  FIR_GRID_POINTS,
  FIR_SAMPLE_PRESET,
  FIR_TIGHT_PRESET,
  buildFirCoefficientFile,
  convolveFir,
  designFir,
  ensureSameSampleRate,
  evaluateFirResponse,
  findPeakSample,
  makeFirLongDualTone,
  makeFirPulse,
  measureToneAmplitude,
  parseFirCoefficientJson,
  serializeFirCoefficients,
  stepResponse,
  validateFirSpec,
  verifyFirCoefficients,
  benchmarkTones,
} from './fir';

describe('FIR 规格校验与 257 网格', () => {
  it('题目样例与收紧样例规格合法', () => {
    expect(validateFirSpec(FIR_SAMPLE_PRESET).ok).toBe(true);
    expect(validateFirSpec(FIR_TIGHT_PRESET).ok).toBe(true);
  });

  it('拒绝越界/非法规格：fp≥fs、fs≥Nyquist、ep/es 不在 (0,1)、M 非正整数', () => {
    const base = { ...FIR_SAMPLE_PRESET };
    expect(validateFirSpec({ ...base, fp: 12000 }).ok).toBe(false); // fp == fs
    expect(validateFirSpec({ ...base, fs: 24000 }).ok).toBe(false); // fs == Nyquist
    expect(validateFirSpec({ ...base, fs: 25000 }).ok).toBe(false);
    expect(validateFirSpec({ ...base, ep: 0 }).ok).toBe(false);
    expect(validateFirSpec({ ...base, es: 1 }).ok).toBe(false);
    expect(validateFirSpec({ ...base, ep: 1.2 }).ok).toBe(false);
    expect(validateFirSpec({ ...base, M: 0 }).ok).toBe(false);
    expect(validateFirSpec({ ...base, M: 12.5 }).ok).toBe(false);
    expect(validateFirSpec({ ...base, M: -3 }).ok).toBe(false);
    expect(validateFirSpec(null).ok).toBe(false);
  });

  it('网格恰为 257 个等距点且包含 0 与 Nyquist；样例边缘落在 k=64/128', () => {
    const resp = evaluateFirResponse([1], 48000);
    expect(resp.freqs.length).toBe(FIR_GRID_POINTS);
    expect(resp.freqs[0]).toBe(0);
    expect(resp.freqs[256]).toBe(24000);
    const step = 24000 / 256;
    for (let k = 0; k < 257; k++) expect(resp.freqs[k]).toBeCloseTo(k * step, 12);
    expect(resp.freqs[64]).toBe(6000);
    expect(resp.freqs[128]).toBe(12000);
    // 单位系数 H≡1，且每点 1 抽头 ×2 MAC
    for (const m of resp.mag) expect(m).toBeCloseTo(1, 12);
    expect(resp.macs).toBe(257 * 1 * 2);
  });

  it('频响是系数的真实复数求和（非 FFT 近似）：对称系数带线性相位 e^{-jωm}，中心化后虚部≈0', () => {
    const h = [0.25, 0.5, 0.25]; // 关于 n=1 对称，m=1
    const sym = evaluateFirResponse(h, 48000);
    // H(ω) = e^{-jωm}·A(ω)（A 为实）；乘回 e^{+jωm} 后虚部应≈0
    let maxCenteredIm = 0;
    for (let ki = 0; ki < sym.freqs.length; ki++) {
      const omegaI = (2 * Math.PI * sym.freqs[ki]) / 48000;
      const theta = omegaI * 1;
      const centeredIm = sym.re[ki] * Math.sin(theta) + sym.im[ki] * Math.cos(theta);
      maxCenteredIm = Math.max(maxCenteredIm, Math.abs(centeredIm));
    }
    expect(maxCenteredIm).toBeLessThan(1e-12);
    // 线性相位斜率：相位（解卷绕后）≈ -ω·m
    expect(sym.phase[64]).toBeCloseTo(-Math.PI / 4, 10); // k=64 → f=6000 → ω=π/4，A>0
    const asym = evaluateFirResponse([0.1, 0.3, 0.6], 48000);
    expect(Math.max(...Array.from(asym.im).map(Math.abs))).toBeGreaterThan(0.01);
    // 手工核对 k=128（f=12000，ω=π/2）：H = Σ h[n] e^{-j π n}
    const k128 = 128;
    const omega = Math.PI / 2;
    let re = 0;
    let im = 0;
    const ah = [0.1, 0.3, 0.6];
    for (let n = 0; n < 3; n++) {
      re += ah[n] * Math.cos(omega * n);
      im += -ah[n] * Math.sin(omega * n);
    }
    expect(asym.re[k128]).toBeCloseTo(re, 12);
    expect(asym.im[k128]).toBeCloseTo(im, 12);
  });
});

describe('FIR 设计器（题目样例）', () => {
  it('48k/6k/12k/0.05/0.05/M=129 找到合格系数：长度≤M、Σh=1、网格指标达标', async () => {
    const r = await designFir(FIR_SAMPLE_PRESET);
    // 便于人工核对实际选型
    console.info(
      `[sample] status=${r.status} L=${r.length} method=${r.method?.chosenWindow} ratio-metrics ` +
        `passErr=${r.metrics?.maxPassError.toExponential(3)} stopMax=${r.metrics?.maxStopMag.toExponential(3)} ` +
        `cands=${r.candidatesEvaluated} gridEvals=${r.gridEvaluations} macs=${r.designMacs} ${r.elapsedMs.toFixed(1)}ms`,
    );
    expect(r.status).toBe('qualified');
    expect(r.h.length).toBeGreaterThanOrEqual(1);
    expect(r.h.length).toBeLessThanOrEqual(129);
    expect(r.length).toBe(r.h.length);
    expect(r.metrics).not.toBeNull();
    const m = r.metrics!;
    expect(m.sumOk).toBe(true);
    expect(Math.abs(m.sumH - 1)).toBeLessThan(1e-12);
    expect(m.maxPassError).toBeLessThanOrEqual(FIR_SAMPLE_PRESET.ep + 1e-12);
    expect(m.maxStopMag).toBeLessThanOrEqual(FIR_SAMPLE_PRESET.es + 1e-12);
    expect(m.violations).toHaveLength(0);
    expect(m.qualified).toBe(true);
    // 结果频响为 257 点
    expect(r.response!.mag.length).toBe(257);
    // 设计过程计数真实为正
    expect(r.candidatesEvaluated).toBeGreaterThan(0);
    expect(r.gridEvaluations).toBe(r.candidatesEvaluated + 1); // 每候选一次 + 最终独立核验
    expect(r.designMacs).toBeGreaterThan(0);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(0);
    // 诚实声明：只保证网格、不声称无解、附边界声明
    expect(r.claimsInfeasibility).toBe(false);
    expect(r.gridOnlyCaveat).toContain('257');
    expect(r.method?.explanation.length).toBeGreaterThanOrEqual(4);
    expect(r.method?.explanation.join(' ')).toContain('乘加');
    // 对称线性相位：延迟可测
    expect((r.length - 1) % 2).toBe(0);
  }, 30000);

  it('收紧 M=11：搜索穷尽后如实返回 failed，保留最接近候选且不盖通过章', async () => {
    const r = await designFir(FIR_TIGHT_PRESET);
    console.info(
      `[tight M=11] status=${r.status} cands=${r.candidatesEvaluated} bestL=${r.bestCandidate?.info.length} ` +
        `bestPass=${r.bestCandidate?.metrics.maxPassError.toFixed(4)} bestStop=${r.bestCandidate?.metrics.maxStopMag.toFixed(4)}`,
    );
    expect(r.status).toBe('failed');
    expect(r.metrics).toBeNull();
    expect(r.response).toBeNull();
    expect(r.claimsInfeasibility).toBe(false); // 不声称规格无解
    expect(r.bestCandidate).not.toBeNull();
    const b = r.bestCandidate!;
    expect(b.info.qualified).toBe(false);
    // 最接近候选确实违反至少一项约束（否则就应被判合格）
    expect(
      b.metrics.maxPassError > FIR_TIGHT_PRESET.ep || b.metrics.maxStopMag > FIR_TIGHT_PRESET.es,
    ).toBe(true);
    // 失败结果里的 h 就是最接近候选，界面不得把它标记为合格
    expect(r.h).toEqual(b.h);
    expect(r.searchedLengths.every((L) => L <= 11)).toBe(true);
    expect(r.candidatesEvaluated).toBeGreaterThan(100);
  }, 30000);

  it('取消令牌立即生效时返回 cancelled 且不产出系数', async () => {
    const r = await designFir(FIR_SAMPLE_PRESET, { isCancelled: () => true });
    expect(r.status).toBe('cancelled');
    expect(r.h).toEqual([]);
    expect(r.length).toBe(0);
  }, 10000);

  it('设计可在长度边界经取消令牌中止（进度回调中翻转令牌）', async () => {
    let canceled = false;
    const r = await designFir(FIR_SAMPLE_PRESET, {
      onProgress: () => {
        canceled = true; // 第一个长度（L=1）走完后请求取消
      },
      isCancelled: () => canceled,
    });
    expect(r.status).toBe('cancelled');
    expect(r.h).toEqual([]);
  }, 30000);
});

describe('线性 FIR 卷积与响应', () => {
  const h = [0.2, 0.3, 0.4, 0.1]; // 和=1 的非对称系数
  it('输出长度恰为 N+H-1，MAC 数=N*H，并与逐项参考卷积一致', () => {
    const N = 100;
    const x = new Float64Array(N);
    for (let i = 0; i < N; i++) x[i] = Math.sin(i * 0.37) * 0.5;
    const r = convolveFir(x, h);
    expect(r.output.length).toBe(N + h.length - 1);
    expect(r.outputLength).toBe(N + h.length - 1);
    expect(r.macCount).toBe(N * h.length);
    expect(r.tapCount).toBe(4);
    // 参考实现
    const ref = new Float64Array(N + h.length - 1);
    for (let n = 0; n < ref.length; n++) {
      let acc = 0;
      for (let k = 0; k < h.length; k++) {
        const xi = n - k;
        if (xi >= 0 && xi < N) acc += h[k] * x[xi];
      }
      ref[n] = acc;
    }
    for (let i = 0; i < ref.length; i++) expect(r.output[i]).toBeCloseTo(ref[i], 12);
  });

  it('单位脉冲输入 → 输出前 H 个样本就是 h（后面补零），主峰位置可测', () => {
    const x = new Float64Array(50);
    x[0] = 1;
    const r = convolveFir(x, [0.1, 0.6, 0.2, 0.1]);
    for (let k = 0; k < 4; k++) expect(r.output[k]).toBeCloseTo([0.1, 0.6, 0.2, 0.1][k], 12);
    for (let k = 4; k < r.output.length; k++) expect(r.output[k]).toBe(0);
    const peak = findPeakSample(r.output);
    expect(peak.index).toBe(1); // h 主峰在 n=1
  });

  it('全静音输入 → 全零输出（含长度与 MAC 仍如实记录）', () => {
    const x = new Float64Array(1000);
    const r = convolveFir(x, [0.25, 0.5, 0.25]);
    expect(r.output.length).toBe(1002);
    expect(r.macCount).toBe(3000);
    for (const v of r.output) expect(v).toBe(0);
  });

  it('阶跃响应收敛到系数和 1', () => {
    const s = stepResponse([0.25, 0.5, 0.25]);
    expect(s.length).toBe(3);
    expect(s[2]).toBeCloseTo(1, 12);
    expect(s[0]).toBeCloseTo(0.25, 12);
  });

  it('短脉冲与长双音按规格采样率生成，双音频率分别落在通带/阻带深处', () => {
    const tones = benchmarkTones(FIR_SAMPLE_PRESET);
    expect(tones.f1).toBeLessThan(FIR_SAMPLE_PRESET.fp);
    expect(tones.f2).toBeGreaterThan(FIR_SAMPLE_PRESET.fs);
    const pulse = makeFirPulse(48000);
    expect(pulse.length).toBe(24000);
    expect(pulse[0]).toBe(0.9);
    const dual = makeFirLongDualTone(48000, tones.f1, tones.f2, 3);
    expect(dual.length).toBe(144000);
    const a1 = measureToneAmplitude(dual, 48000, tones.f1);
    const a2 = measureToneAmplitude(dual, 48000, tones.f2);
    expect(a1).toBeCloseTo(0.4, 2);
    expect(a2).toBeCloseTo(0.4, 2);
  });
});

describe('系数 JSON 保存 / 独立重读 / 防篡改 / 采样率闸门', () => {
  it('合格设计 → JSON 保存 → 独立重读重算，指标与校验结论一致', async () => {
    const r = await designFir(FIR_SAMPLE_PRESET);
    expect(r.status).toBe('qualified');
    const file = buildFirCoefficientFile({
      spec: r.spec,
      h: r.h,
      metrics: r.metrics!,
      design: {
        method: r.method!.family,
        length: r.length,
        window: r.method!.chosenWindow,
        beta: r.method!.chosenBeta,
        cutoffHz: r.method!.chosenCutoffHz,
        candidatesEvaluated: r.candidatesEvaluated,
        gridEvaluations: r.gridEvaluations,
        designMacs: r.designMacs,
        elapsedMs: r.elapsedMs,
      },
      savedAt: '2026-12-02T00:00:00.000Z',
    });
    const text = serializeFirCoefficients(file);
    const loaded = parseFirCoefficientJson(text);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.file.sampleRate).toBe(48000);
    expect(loaded.recomputed.metrics.qualified).toBe(true);
    expect(loaded.recomputed.metrics.maxPassError).toBeCloseTo(r.metrics!.maxPassError, 12);
    expect(loaded.recomputed.metrics.maxStopMag).toBeCloseTo(r.metrics!.maxStopMag, 12);
    expect(loaded.recomputed.response.mag.length).toBe(257);
  }, 30000);

  it('篡改任一系数 → 重读拒绝（校验和或重算不一致），绝不采用', async () => {
    const r = await designFir(FIR_SAMPLE_PRESET);
    const file = buildFirCoefficientFile({
      spec: r.spec, h: r.h, metrics: r.metrics!,
      design: { method: 'x', length: r.length, window: 'w', beta: null, cutoffHz: 9000, candidatesEvaluated: 1, gridEvaluations: 2, designMacs: 1, elapsedMs: 1 },
    });
    const tampered = JSON.parse(serializeFirCoefficients(file)) as typeof file;
    tampered.h[Math.floor(tampered.h.length / 2)] *= 1.7;
    const res = parseFirCoefficientJson(JSON.stringify(tampered));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.join(' ')).toMatch(/校验和|重算|不一致|不满足/);
  }, 30000);

  it('只改校验结果字段但不改系数 → 独立重算结论不符，拒绝', async () => {
    const r = await designFir(FIR_SAMPLE_PRESET);
    const file = buildFirCoefficientFile({
      spec: r.spec, h: r.h, metrics: r.metrics!,
      design: { method: 'x', length: r.length, window: 'w', beta: null, cutoffHz: 9000, candidatesEvaluated: 1, gridEvaluations: 2, designMacs: 1, elapsedMs: 1 },
    });
    const tampered = JSON.parse(serializeFirCoefficients(file)) as typeof file;
    tampered.verification.qualified = false;
    // 注意：checksum 不含 verification，所以校验和仍对，但重算 qualified=true 与记录 false 冲突
    const res = parseFirCoefficientJson(JSON.stringify(tampered));
    expect(res.ok).toBe(false);
  }, 30000);

  it('系数和接近零的候选文件被拒绝', () => {
    const spec = FIR_SAMPLE_PRESET;
    const badH = [0.5, -0.5, 0.5, -0.5]; // 和=0
    const v = verifyFirCoefficients(badH, spec);
    expect(v.metrics.sumNearZero).toBe(true);
    expect(v.metrics.qualified).toBe(false);
    const file = buildFirCoefficientFile({
      spec, h: badH, metrics: v.metrics,
      design: { method: 'x', length: 4, window: 'w', beta: null, cutoffHz: 9000, candidatesEvaluated: 1, gridEvaluations: 1, designMacs: 1, elapsedMs: 1 },
    });
    // buildFirCoefficientFile 会写入 qualified=false 的校验块；解析器必须拒绝
    const res = parseFirCoefficientJson(serializeFirCoefficients(file));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.join(' ')).toContain('系数和');
  });

  it('采样率不一致闸门阻止 48k 设计套到 44.1k 声源', () => {
    expect(() => ensureSameSampleRate(48000, 48000)).not.toThrow();
    expect(() => ensureSameSampleRate(48000, 44100)).toThrow(/采样率不匹配/);
  });

  it('非法 JSON 与缺字段文件给出错误而非抛异常', () => {
    expect(parseFirCoefficientJson('not json').ok).toBe(false);
    expect(parseFirCoefficientJson('{}').ok).toBe(false);
  });
});
