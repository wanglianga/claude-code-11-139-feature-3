import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FirStudio } from './FirStudio';
import { FirStore } from '../../state/firStore';
import { InProcessFirDesignPort } from '../../state/firPort';
import { FIR_SAMPLE_PRESET, FIR_TIGHT_PRESET } from '../../dsp/fir';
import { pcmSourceFromSamples } from '../../dsp/wav';
import { generateDualTone } from '../../dsp/generators';

function renderStudio(store: FirStore): string {
  return renderToStaticMarkup(
    <FirStudio store={store} source={null} confirmedOutput={null} onGoRepair={() => {}} />,
  );
}

describe('FirStudio 服务端渲染冒烟（无浏览器环境下覆盖全部关键状态）', () => {
  it('空闲态渲染规格表单，默认就是题目样例数值', () => {
    const html = renderStudio(new FirStore(new InProcessFirDesignPort()));
    expect(html).toContain('FIR 低通规格');
    expect(html).toContain('6000');
    expect(html).toContain('12000');
    expect(html).toContain('M=129');
    expect(html).toContain('开始设计 FIR');
    expect(html).toContain('设置规格后点击');
  });

  it('样例设计合格后渲染通过横幅、四张 SVG、指标表与短脉冲/长双音基准表', async () => {
    const store = new FirStore(new InProcessFirDesignPort());
    await store.applyPreset(FIR_SAMPLE_PRESET);
    const html = renderStudio(store);
    expect(html).toContain('合格滤波器已确认');
    expect(html).toContain('频响与核验指标');
    expect(html).toContain('冲激响应');
    expect(html).toContain('阶跃响应');
    expect(html).toContain('同一合格滤波器应用于短脉冲与长双音');
    expect(html).toContain('fir-svg');
    expect(html).toContain('渲染乘加');
    expect(html).toContain('群延迟');
    // 延迟标注与长度公式出现在时间轴说明中
    expect(html).toContain('N+H−1');
    // 合格态没有失败横幅
    expect(html).not.toContain('设计失败 / 未找到合格系数');
  }, 30000);

  it('收紧 M=11 失败态渲染失败横幅与最接近候选图，且不出现通过标记', async () => {
    const store = new FirStore(new InProcessFirDesignPort());
    await store.applyPreset(FIR_TIGHT_PRESET);
    const html = renderStudio(store);
    expect(html).toContain('设计失败 / 未找到合格系数');
    expect(html).toContain('不盖通过标记');
    expect(html).toContain('不声称该规格已被证明无解');
    expect(html).toContain('最接近候选');
    expect(html).not.toContain('✅ 合格滤波器已确认');
  }, 30000);

  it('注入 44.1k 工作台声源而滤波器为 48k 时，显示采样率不匹配并禁止 FIR 套用', async () => {
    const store = new FirStore(new InProcessFirDesignPort());
    await store.applyPreset(FIR_SAMPLE_PRESET);
    const src = pcmSourceFromSamples(generateDualTone(44100, 1, 440, 3000).samples, 44100, '44.1k双音');
    store.setWorkbenchSource(src, null);
    const html = renderStudio(store);
    expect(html).toContain('采样率不匹配');
    expect(html).toContain('44100Hz');
  }, 30000);

  it('JSON 载入合格滤波器后渲染来源标记', async () => {
    const store = new FirStore(new InProcessFirDesignPort());
    await store.applyPreset(FIR_SAMPLE_PRESET);
    const a = store.getState().active!;
    const { buildFirCoefficientFile, serializeFirCoefficients } = await import('../../dsp/fir');
    const text = serializeFirCoefficients(
      buildFirCoefficientFile({ spec: a.spec, h: a.h, metrics: a.metrics, design: a.designMeta }),
    );
    const store2 = new FirStore(new InProcessFirDesignPort());
    expect(store2.loadCoefficientJson('coeff.json', text)).toBe(true);
    const html = renderStudio(store2);
    expect(html).toContain('来自 JSON 独立重算');
    expect(html).toContain('coeff.json');
    expect(html).toContain('独立重算 257 点频响并通过');
  }, 30000);
});
