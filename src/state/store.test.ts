import { describe, expect, it } from 'vitest';
import { WorkbenchStore, StaleJobError } from './store';
import { InProcessDspPort } from './inProcessPort';
import { ControlledDspPort } from './testSupport';
import { pcmSourceFromSamples } from '../dsp/wav';
import {
  generateDualTone,
  generateShortPulses,
  generateSilence,
} from '../dsp/generators';
import { FRAME_SIZES, type FrameSize, type PcmSource } from '../dsp/types';

const makeSource = (): PcmSource => {
  const g = generateDualTone(44100, 1, 440, 3000);
  return pcmSourceFromSamples(g.samples, g.sampleRate, g.label);
};

const maxAbs = (a: Float64Array, b: Float64Array): number => {
  let d = 0;
  for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
};

describe('WorkbenchStore 状态机', () => {
  it('载入 → 分析 → 草稿就绪，保留源采样率与原值', async () => {
    const store = new WorkbenchStore(new InProcessDspPort());
    const src = makeSource();
    await store.loadSource(src, 1024);
    const s = store.getState();
    expect(s.phase).toBe('ready');
    expect(s.source?.sampleRate).toBe(44100);
    expect(Array.from(s.source!.ints)).toEqual(Array.from(src.ints));
    expect(s.grid?.frameCount).toBeGreaterThan(0);
    expect(s.busy).toBe('idle');
  });

  it('刷写后确认：确认稿引用同一输出，再次确认旁路可回到源（1e-8）', async () => {
    const store = new WorkbenchStore(new InProcessDspPort());
    const src = makeSource();
    await store.loadSource(src, 512);

    store.beginStroke();
    store.paint([{ frame: 5, bin: 35, factor: 0 }]);
    store.paint([{ frame: 5, bin: 35, factor: 0.5 }]); // 多笔相乘 → 0
    expect(store.getState().dirty).toBe(true);
    const confirmed = await store.confirmDraft();
    expect(confirmed.edits).toEqual([{ frame: 5, bin: 35, factor: 0 }]);
    expect(store.getState().dirty).toBe(false);
    expect(maxAbs(store.getState().confirmed!.output, confirmed.output)).toBe(0);

    // 清空掩码再确认 → 旁路重建与源一致
    store.beginStroke();
    store.restoreEdits([]);
    const bypass = await store.confirmDraft();
    expect(maxAbs(bypass.output, src.samples)).toBeLessThanOrEqual(1e-8);
  });

  it('撤销恢复原规格与掩码：刷写 → 撤销 → 草稿回到编辑前', async () => {
    const store = new WorkbenchStore(new InProcessDspPort());
    await store.loadSource(makeSource(), 512);
    expect(store.getState().draftMask!.editedCellCount()).toBe(0);

    store.beginStroke();
    store.paint([{ frame: 1, bin: 10, factor: 0.2 }]);
    expect(store.getState().draftMask!.get(1, 10)).toBeCloseTo(0.2, 15);

    await store.undo();
    expect(store.getState().draftMask!.get(1, 10)).toBe(1);
    expect(store.getState().historyDepth).toBe(0);
  });

  it('换 N 清空草稿并要求重新确认旧掩码，沿用/丢弃均显式', async () => {
    const store = new WorkbenchStore(new InProcessDspPort());
    await store.loadSource(makeSource(), 256);
    store.beginStroke();
    store.paint([{ frame: 2, bin: 50, factor: 0.3 }]);

    await store.setFrameSize(512);
    const s1 = store.getState();
    expect(s1.frameSize).toBe(512);
    expect(s1.reconfirm).not.toBeNull();
    expect(s1.reconfirm!.oldFrameSize).toBe(256);
    expect(s1.draftMask!.editedCellCount()).toBe(0);

    store.resolveStaleMask('apply');
    expect(store.getState().reconfirm).toBeNull();
    expect(store.getState().draftMask!.get(2, 50)).toBeCloseTo(0.3, 15);

    // 丢弃路径
    await store.setFrameSize(1024);
    expect(store.getState().reconfirm).not.toBeNull();
    store.resolveStaleMask('discard');
    expect(store.getState().reconfirm).toBeNull();
    expect(store.getState().draftMask!.editedCellCount()).toBe(0);
  });

  it('撤销可跨 N 恢复原规格与掩码', async () => {
    const store = new WorkbenchStore(new InProcessDspPort());
    await store.loadSource(makeSource(), 512);
    store.beginStroke();
    store.paint([{ frame: 3, bin: 20, factor: 0.4 }]);
    await store.setFrameSize(1024);
    expect(store.getState().frameSize).toBe(1024);

    await store.undo(); // 回 512 规格
    expect(store.getState().frameSize).toBe(512);
    expect(store.getState().grid!.n).toBe(512);

    await store.undo(); // 回到刷写前
    expect(store.getState().draftMask!.get(3, 20)).toBe(1);
  });
});

describe('过期作业防护', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('变换中换源：旧分析晚到不得覆盖新源的网格', async () => {
    const port = new ControlledDspPort();
    const store = new WorkbenchStore(port);
    const src1 = makeSource();
    const p1 = store.loadSource(src1, 256); // 挂起
    await flush();
    expect(port.analyzeCalls[0]).toMatchObject({ frameSize: 256 });

    const src2 = pcmSourceFromSamples(generateShortPulses().samples, 44100, '脉冲');
    const p2 = store.loadSource(src2, 1024);
    await flush();

    // 旧源的分析此刻才返回
    port.resolveAnalyze(0);
    await flush();
    // 放行新源分析
    port.resolveAnalyze(1);
    await Promise.all([p1.catch(() => undefined), p2]);

    const s = store.getState();
    expect(s.sourceId).toBe(2);
    expect(s.frameSize).toBe(1024);
    expect(s.grid?.n).toBe(1024);
    expect(s.source?.label).toBe('脉冲');
  });

  it('连续换 N：先发出的分析晚到不得覆盖后选的 N', async () => {
    const port = new ControlledDspPort();
    const store = new WorkbenchStore(port);
    const p0 = store.loadSource(makeSource(), 256);
    await flush();
    port.resolveAnalyze(0);
    await p0;

    const p512 = store.setFrameSize(512);
    const p1024 = store.setFrameSize(1024);
    await flush();
    expect(port.analyzeCalls.map((c) => c.frameSize)).toContain(512);
    // 512 的结果晚到
    const idx512 = port.analyzeCalls.findIndex((c) => c.frameSize === 512);
    const idx1024 = port.analyzeCalls.findIndex((c) => c.frameSize === 1024);
    port.resolveAnalyze(idx512);
    port.resolveAnalyze(idx1024);
    await p512;
    await p1024;
    expect(store.getState().frameSize).toBe(1024);
    expect(store.getState().grid?.n).toBe(1024);
  });

  it('旧逆变换晚到不得覆盖新确认稿', async () => {
    const port = new ControlledDspPort();
    const store = new WorkbenchStore(port);
    const p0 = store.loadSource(makeSource(), 512);
    await flush();
    port.resolveAnalyze(0);
    await p0;

    store.beginStroke();
    store.paint([{ frame: 1, bin: 10, factor: 0 }]);
    const oldRebuild = store.confirmDraft().catch((e) => e);
    await flush();

    store.beginStroke();
    store.paint([{ frame: 2, bin: 20, factor: 0.5 }]);
    const newRebuild = store.confirmDraft();
    await flush();

    // 旧重建先晚到
    port.resolveRebuild(0, new Float64Array(1000).fill(0.111));
    const oldResult = await oldRebuild;
    expect(oldResult).toBeInstanceOf(StaleJobError);
    // 新重建返回并生效
    port.resolveRebuild(1, new Float64Array(1000).fill(0.222));
    const confirmed = await newRebuild;
    expect(confirmed.output[0]).toBeCloseTo(0.222, 12);
    expect(store.getState().confirmed!.output[0]).toBeCloseTo(0.222, 12);
  });
});

describe('工程持久化重算', () => {
  it('保存原声与参数，按参数重算得到相同处理声', async () => {
    const { serializeProject, restoreProject, pcmSourceFromProject } = await import('./project');
    const port1 = new InProcessDspPort();
    const store1 = new WorkbenchStore(port1);
    await store1.loadSource(makeSource(), 512);
    store1.beginStroke();
    store1.paintRect(0, 10, 30, 40, 0.25);
    store1.setGain(0.8);
    const confirmed1 = await store1.confirmDraft();

    const saved = serializeProject('p1', store1.getState().source!, 512, confirmed1.edits, 0.8);
    expect(saved.source.ints).toBeInstanceOf(Int16Array);
    expect(saved.frameSize).toBe(512);

    const store2 = new WorkbenchStore(new InProcessDspPort());
    await restoreProject(store2, saved);
    const s2 = store2.getState();
    expect(s2.frameSize).toBe(512);
    expect(s2.confirmed).not.toBeNull();
    expect(maxAbs(s2.confirmed!.output, confirmed1.output)).toBe(0);
    expect(s2.gain).toBeCloseTo(0.8, 15);
    // 源原值一致
    const reloaded = pcmSourceFromProject(saved);
    expect(Array.from(reloaded.ints)).toEqual(Array.from(store1.getState().source!.ints));
  });

  it('全静音工程重算仍为全静音', async () => {
    const { serializeProject, restoreProject } = await import('./project');
    const g = generateSilence(44100, 0.5);
    const src = pcmSourceFromSamples(g.samples, 44100, g.label);
    const store1 = new WorkbenchStore(new InProcessDspPort());
    await store1.loadSource(src, 1024);
    const c1 = await store1.confirmDraft();
    const saved = serializeProject('sil', src, 1024, c1.edits, 1);

    const store2 = new WorkbenchStore(new InProcessDspPort());
    await restoreProject(store2, saved);
    expect(store2.getState().confirmed!.output.every((v) => v === 0)).toBe(true);
  });
});

describe('增益与确认稿引用一致性', () => {
  it('增益必须为正有限值', () => {
    const store = new WorkbenchStore(new InProcessDspPort());
    expect(() => store.setGain(0)).toThrow();
    expect(() => store.setGain(Number.NaN)).toThrow();
    expect(() => store.setGain(-1)).toThrow();
  });

  it('四种 N 都可完整走通分析与确认', async () => {
    const make = makeSource;
    for (const n of FRAME_SIZES) {
      const store = new WorkbenchStore(new InProcessDspPort());
      const source = make();
      await store.loadSource(source, n as FrameSize);
      const c = await store.confirmDraft();
      expect(c.frameSize).toBe(n);
      expect(c.output.length).toBe(source.samples.length);
    }
  });
});
