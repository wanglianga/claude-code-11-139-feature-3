import { describe, expect, it } from 'vitest';
import { WorkbenchStore } from './store';
import { InProcessDspPort } from './inProcessPort';
import { pcmSourceFromSamples } from '../dsp/wav';
import { generateDualTone } from '../dsp/generators';
import { pcmSourceFromProject, restoreProject, serializeProject } from './project';

const maxAbs = (a: Float64Array, b: Float64Array): number => {
  let d = 0;
  for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
};

describe('工程持久化模型', () => {
  it('StoredProject 可结构化克隆（IndexedDB 序列化前提）且参数无损', async () => {
    const store = new WorkbenchStore(new InProcessDspPort());
    const g = generateDualTone();
    const src = pcmSourceFromSamples(g.samples, g.sampleRate, g.label);
    await store.loadSource(src, 512);
    store.beginStroke();
    store.paintRect(0, 8, 30, 45, 0.2);
    const confirmed = await store.confirmDraft();

    const project = serializeProject('clone-1', src, 512, confirmed.edits, 0.75);
    const cloned = structuredClone(project); // IndexedDB 内部使用同一结构化克隆算法
    expect(cloned.source.ints).toBeInstanceOf(Int16Array);
    expect(Array.from(cloned.source.ints)).toEqual(Array.from(src.ints));
    expect(cloned.frameSize).toBe(512);
    expect(cloned.edits).toEqual(confirmed.edits);
    expect(cloned.gain).toBeCloseTo(0.75, 15);
  });

  it('刷新恢复：仅靠原声与编辑参数重算出相同处理声', async () => {
    const store1 = new WorkbenchStore(new InProcessDspPort());
    const g = generateDualTone(32000, 1, 440, 2600);
    const src = pcmSourceFromSamples(g.samples, g.sampleRate, g.label);
    await store1.loadSource(src, 1024);
    store1.beginStroke();
    store1.paintRect(4, 20, 10, 12, 0);
    const first = await store1.confirmDraft();
    const saved = serializeProject('restore-1', src, 1024, first.edits, 1);

    // 模拟刷新后的全新 Store（无任何内存频谱/缓存）
    const store2 = new WorkbenchStore(new InProcessDspPort());
    await restoreProject(store2, saved);
    const reopened = store2.getState().confirmed!;
    expect(reopened.frameSize).toBe(1024);
    expect(reopened.edits).toEqual(first.edits);
    expect(maxAbs(reopened.output, first.output)).toBe(0);
    // 源采样率与原值保留
    const reloaded = pcmSourceFromProject(saved);
    expect(reloaded.sampleRate).toBe(32000);
    expect(Array.from(reloaded.ints)).toEqual(Array.from(src.ints));
  });
});
