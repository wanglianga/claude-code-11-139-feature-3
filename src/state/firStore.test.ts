import { describe, expect, it } from 'vitest';
import { FirStore } from './firStore';
import { InProcessFirDesignPort } from './firPort';
import {
  FIR_SAMPLE_PRESET,
  FIR_TIGHT_PRESET,
  buildFirCoefficientFile,
  serializeFirCoefficients,
} from '../dsp/fir';
import { generateDualTone } from '../dsp/generators';
import { pcmSourceFromSamples } from '../dsp/wav';

function makeStore(): FirStore {
  return new FirStore(new InProcessFirDesignPort());
}

async function designSample(store: FirStore): Promise<void> {
  await store.applyPreset(FIR_SAMPLE_PRESET);
}

describe('FirStore 状态机', () => {
  it('样例设计成功 → active 合格滤波器，规格/结果/计数齐全', async () => {
    const store = makeStore();
    await designSample(store);
    const s = store.getState();
    expect(s.phase).toBe('qualified');
    expect(s.active).not.toBeNull();
    expect(s.active!.origin).toBe('design');
    expect(s.active!.length).toBeLessThanOrEqual(129);
    expect(s.active!.metrics.qualified).toBe(true);
    expect(s.active!.spec.sampleRate).toBe(48000);
    expect(s.result?.status).toBe('qualified');
    expect(s.stale).toBe(false);
  }, 30000);

  it('收紧 M=11 → failed 且 active 为空，最接近候选保留但无通过标记', async () => {
    const store = makeStore();
    await store.applyPreset(FIR_TIGHT_PRESET);
    const s = store.getState();
    expect(s.phase).toBe('failed');
    expect(s.active).toBeNull();
    expect(s.result?.bestCandidate).not.toBeNull();
    expect(s.result?.claimsInfeasibility).toBe(false);
  }, 30000);

  it('拖改规格后旧确认立即失效；非法规格进入 invalid', async () => {
    const store = makeStore();
    await designSample(store);
    expect(store.getState().active).not.toBeNull();

    store.updateSpec({ fp: 7000 }); // 偏离已确认规格
    let s = store.getState();
    expect(s.active).toBeNull();
    expect(s.stale).toBe(true);
    expect(s.spec.fp).toBe(7000);
    // 旧结果仍保留供查看，但不能再作为 active 试听
    expect(s.result?.status).toBe('qualified');

    store.updateSpec({ fs: 99999 }); // 越过 Nyquist
    expect(store.getState().specErrors.length).toBeGreaterThan(0);
    await store.startDesign();
    expect(store.getState().phase).toBe('invalid');
  }, 30000);

  it('改源（换成 44.1k 双音）保留 48k 规格与合格系数，不被源重置', async () => {
    const store = makeStore();
    await designSample(store);
    const activeBefore = store.getState().active!;
    const src44 = pcmSourceFromSamples(generateDualTone(44100, 1, 440, 3000).samples, 44100, '44.1k双音');

    store.setWorkbenchSource(src44, null);
    const s = store.getState();
    expect(s.workbenchSource?.sampleRate).toBe(44100);
    expect(s.spec).toEqual(FIR_SAMPLE_PRESET);
    expect(s.active).toBe(activeBefore); // 同一系数引用
    expect(s.active!.spec.sampleRate).toBe(48000); // 48k 设计没有被冒用为 44.1k
  }, 30000);

  it('取消设计：cancelDesign 后作业以 cancelled 收尾且无 active', async () => {
    const store = makeStore();
    const job = store.startDesign(FIR_SAMPLE_PRESET);
    store.cancelDesign(); // 设计在第一个候选批次的让出点前/后很快被令牌看到
    await job;
    const s = store.getState();
    expect(['cancelled', 'qualified']).toContain(s.phase);
    if (s.phase === 'cancelled') {
      expect(s.active).toBeNull();
      expect(s.result?.status).toBe('cancelled');
    }
  }, 30000);

  it('系数 JSON 经 Store 重读合格后成为 active；篡改文本被拒并写入 jsonErrors', async () => {
    const store = makeStore();
    await designSample(store);
    const a = store.getState().active!;
    const file = buildFirCoefficientFile({
      spec: a.spec, h: a.h, metrics: a.metrics, design: a.designMeta,
    });
    const text = serializeFirCoefficients(file);

    const store2 = makeStore();
    const ok = store2.loadCoefficientJson('fir-coeff-48k.json', text);
    expect(ok).toBe(true);
    expect(store2.getState().active?.origin).toBe('json');
    expect(store2.getState().active?.metrics.qualified).toBe(true);
    expect(store2.getState().spec.M).toBe(129);

    const obj = JSON.parse(text) as typeof file;
    obj.h[0] = obj.h[0] + 0.01; // 改系数但不重算校验和/校验块
    const bad = JSON.stringify(obj);
    const ok2 = store2.loadCoefficientJson('tampered.json', bad);
    expect(ok2).toBe(false);
    expect(store2.getState().jsonErrors).not.toBeNull();
    expect(store2.getState().active).not.toBeNull(); // 载入失败不清除此前合格的 JSON 滤波器
  }, 30000);
});
