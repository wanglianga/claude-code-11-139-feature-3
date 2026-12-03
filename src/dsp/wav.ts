import type { PcmSource } from './types';

/**
 * 单声道 16 位 PCM WAV 读取。
 *
 * 解码规则严格固定为：有符号 16 位整数 / 32768。
 * 仅接受 PCM(format=1)、单声道、16 bit；其他格式直接报错，
 * 不做隐式转换。可跳过 LIST/fact 等非数据块。
 */
export function parseMono16BitWav(buffer: ArrayBuffer, label: string): PcmSource {
  const view = new DataView(buffer);
  if (buffer.byteLength < 44) throw new Error('文件过小，不是合法 WAV');
  const readFourCc = (off: number) =>
    String.fromCharCode(view.getUint8(off), view.getUint8(off + 1), view.getUint8(off + 2), view.getUint8(off + 3));

  if (readFourCc(0) !== 'RIFF' || readFourCc(8) !== 'WAVE') {
    throw new Error('缺少 RIFF/WAVE 头');
  }

  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;

  while (offset + 8 <= buffer.byteLength) {
    const id = readFourCc(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      audioFormat = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataLength = Math.min(size, buffer.byteLength - body);
    }
    offset = body + size + (size & 1); // 块按偶数对齐
  }

  if (audioFormat !== 1) throw new Error(`仅支持 PCM(format=1) WAV，收到 format=${audioFormat}`);
  if (channels !== 1) throw new Error(`仅支持单声道 WAV，收到 ${channels} 声道`);
  if (bitsPerSample !== 16) throw new Error(`仅支持 16 bit WAV，收到 ${bitsPerSample} bit`);
  if (dataOffset < 0) throw new Error('WAV 中找不到 data 块');
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error('采样率非法');

  const frameCount = Math.floor(dataLength / 2);
  const samples = new Float64Array(frameCount);
  const ints = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const int16 = view.getInt16(dataOffset + i * 2, true);
    ints[i] = int16;
    samples[i] = int16 / 32768; // 固定解码：有符号整数 / 32768
  }
  return { sampleRate, samples, ints, label };
}

/**
 * 把浮点样本按导出同规则量化为 16 位整数，再以 /32768 解码成工程源。
 * 生成信号经此入口进入工作台，与 WAV 读回路径完全一致。
 */
export function pcmSourceFromSamples(
  samples: Float64Array,
  sampleRate: number,
  label: string,
): PcmSource {
  const ints = quantizeInt16(samples);
  const decoded = new Float64Array(ints.length);
  for (let i = 0; i < ints.length; i++) {
    decoded[i] = ints[i] / 32768;
  }
  return { sampleRate, samples: decoded, ints, label };
}

/**
 * 导出前的取值检查：全部有限且落在 [-1,1]。
 * 超幅时不允许暗中截顶，由调用方提示用户调整整体增益。
 */
export function checkExportable(samples: Float64Array): { ok: boolean; reason?: string; peak: number } {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (!Number.isFinite(v)) {
      return { ok: false, reason: `样本 [${i}] 非有限值（${v}），无法导出`, peak };
    }
    const a = Math.abs(v);
    if (a > peak) peak = a;
    if (v > 1 || v < -1) {
      return { ok: false, reason: `样本 [${i}]=${v} 超出 [-1,1]，请调低整体增益后再导出`, peak: a };
    }
  }
  return { ok: true, peak };
}

/**
 * 量化：x*32768 后取最近整数，半点远离零（half away from zero），
 * 再限制到 16 位有符号范围 [-32768, 32767]。
 */
export function quantizeInt16(samples: Float64Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] * 32768;
    let q: number;
    if (v >= 0) {
      q = Math.floor(v + 0.5);
    } else {
      q = Math.ceil(v - 0.5);
    }
    if (q > 32767) q = 32767;
    if (q < -32768) q = -32768;
    out[i] = q;
  }
  return out;
}

/** 打包单声道 16 bit PCM WAV（Blob，供浏览器下载） */
export function encodeMono16BitWav(samples: Float64Array, sampleRate: number): Blob {
  const quantized = quantizeInt16(samples);
  const dataBytes = quantized.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (off: number, text: string) => {
    for (let i = 0; i < 4; i++) view.setUint8(off + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // 字节率
  view.setUint16(32, 2, true); // 块对齐
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < quantized.length; i++) {
    view.setInt16(44 + i * 2, quantized[i], true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
