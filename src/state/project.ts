import type { PcmSource } from '../dsp/types';
import type { MaskEdit } from '../dsp/mask';
import type { FrameSize } from '../dsp/types';
import type { StoredProject } from './idb';
import type { WorkbenchStore } from './store';

/**
 * 工程序列化：只持久化原声 16 位原值与编辑参数（帧规格、掩码、增益）。
 * 重建声音不入库——重新打开时由相同参数确定性重算。
 */
export function serializeProject(
  id: string,
  source: PcmSource,
  frameSize: FrameSize,
  edits: MaskEdit[],
  gain: number,
): StoredProject {
  return {
    id,
    version: 1,
    savedAt: Date.now(),
    source: {
      sampleRate: source.sampleRate,
      ints: source.ints,
      label: source.label,
    },
    frameSize,
    edits: edits.map((e) => ({ ...e })),
    gain,
  };
}

/** 从存储工程重建内存源：采样值仍按有符号整数 /32768 解码 */
export function pcmSourceFromProject(p: StoredProject): PcmSource {
  const ints = new Int16Array(p.source.ints);
  const samples = new Float64Array(ints.length);
  for (let i = 0; i < ints.length; i++) samples[i] = ints[i] / 32768;
  return { sampleRate: p.source.sampleRate, samples, ints, label: p.source.label };
}

/**
 * 重新打开工程：载入源与帧规格 → 分析 → 直接恢复掩码并确认，
 * 得到与保存前相同的处理声（DSP 确定性由测试保证）。
 */
export async function restoreProject(store: WorkbenchStore, p: StoredProject): Promise<void> {
  const source = pcmSourceFromProject(p);
  await store.loadSource(source, p.frameSize as FrameSize);
  store.restoreEdits(p.edits);
  store.setGain(p.gain);
  await store.confirmDraft();
}
