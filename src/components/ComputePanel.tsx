import type { ComputeReport } from '../dsp/types';

/** 计算量报告：复数乘加、准备工作、峰值工作数组 */
export function ComputePanel({ report }: { report: ComputeReport | null }) {
  if (!report) return null;
  const fmt = (n: number) => n.toLocaleString('en-US');
  const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  return (
    <div className="info-panel">
      <h3>计算量报告（{report.algorithm}）</h3>
      <table>
        <tbody>
          <tr><td>N / 跳距</td><td>{report.N} / {report.hop}</td></tr>
          <tr><td>帧数</td><td>{fmt(report.frameCount)}（源长 {fmt(report.sourceLength)}）</td></tr>
          <tr><td>蝶式总数（正+逆）</td><td>{fmt(report.totalButterflies)}</td></tr>
          <tr><td>复数乘法</td><td>{fmt(report.totalComplexMultiplies)}</td></tr>
          <tr><td>复数加法</td><td>{fmt(report.totalComplexAdds)}</td></tr>
          <tr><td>旋转因子递推乘法</td><td>{fmt(report.totalTwiddleMultiplies)}</td></tr>
          <tr><td>位反转交换</td><td>{fmt(report.totalBitReversalSwaps)}</td></tr>
          <tr><td>加窗实数乘法</td><td>{fmt(report.windowMultiplies)}</td></tr>
          <tr><td>对照：逐项 DFT 单帧复乘</td><td>{fmt(report.directDftMacsPerFrame)}</td></tr>
        </tbody>
      </table>
      <h4>准备工作</h4>
      <ul className="prep-list">
        {report.preparations.map((p, i) => <li key={i}>{p}</li>)}
      </ul>
      <h4>峰值工作数组</h4>
      <table>
        <tbody>
          {report.peakWorkArrays.map((a) => (
            <tr key={a.name}><td>{a.name}</td><td>{fmt(a.elements)} × 8B = {mib(a.bytes)}</td></tr>
          ))}
          <tr className="sum-row"><td>合计峰值</td><td>{mib(report.peakBytes)}</td></tr>
        </tbody>
      </table>
    </div>
  );
}
