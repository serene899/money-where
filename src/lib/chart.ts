/**
 * 历史页总资产走势图（v0.9.0 UI 专项）的纯几何/统计函数，便于单测。
 * 输入是每日快照序列（value 为普通数值，仅用于绘图坐标，不参与任何金额运算；
 * 金额的精确计算仍全程走 BigInt 定点，展示金额由调用方用 formatMoney 格式化）。
 * null 表示该日无此币种记录：路径按连续段分别绘制，不跨缺口连线。
 */
export interface TrendPoint {
  day: string;
  value: number | null;
}

export interface TrendStats {
  /** 第一个有记录的日与值 */
  firstDay: string;
  firstValue: number;
  /** 最后一个有记录的日与值 */
  lastDay: string;
  lastValue: number;
  /** 区间变化 = 末值 − 首值（同为绘图数值，标注金额由调用方按首末日的定点值计算） */
  change: number;
  /** 有记录的天数 */
  count: number;
}

export function trendStats(series: TrendPoint[]): TrendStats | null {
  const valid = series.filter((p): p is { day: string; value: number } => p.value !== null);
  if (!valid.length) return null;
  const first = valid[0];
  const last = valid[valid.length - 1];
  return {
    firstDay: first.day,
    firstValue: first.value,
    lastDay: last.day,
    lastValue: last.value,
    change: last.value - first.value,
    count: valid.length,
  };
}

export interface TrendPaths {
  /** 平滑曲线（Catmull-Rom 转三次贝塞尔），多段时为多个 M 子路径拼接 */
  line: string;
  /** 曲线到画布底边的填充区域 */
  area: string;
  /** 连续段的末点（画终点圆点用）；无有效点时为 null */
  endPoint: { x: number; y: number } | null;
  /** 孤立单点段（无法成线）的位置，调用方画小圆点 */
  singles: { x: number; y: number }[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function buildTrendPaths(series: TrendPoint[], width: number, height: number, padX = 3, padY = 6): TrendPaths {
  const valid = series.filter((p) => p.value !== null);
  if (!valid.length) return { line: '', area: '', endPoint: null, singles: [] };
  const values = valid.map((p) => p.value as number);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const n = series.length;
  const x = (i: number) => padX + (n <= 1 ? (width - padX * 2) / 2 : (i / (n - 1)) * (width - padX * 2));
  const y = (v: number) => (span === 0 ? height / 2 : height - padY - ((v - min) / span) * (height - padY * 2));

  // 切成连续段（null 打断）
  const runs: { x: number; y: number }[][] = [];
  let run: { x: number; y: number }[] = [];
  series.forEach((p, i) => {
    if (p.value === null) {
      if (run.length) runs.push(run);
      run = [];
    } else {
      run.push({ x: x(i), y: y(p.value) });
    }
  });
  if (run.length) runs.push(run);

  const bottom = height - padY;
  let line = '';
  let area = '';
  const singles: { x: number; y: number }[] = [];
  for (const pts of runs) {
    if (pts.length === 1) {
      singles.push(pts[0]);
      continue;
    }
    let d = `M ${r2(pts[0].x)} ${r2(pts[0].y)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(pts.length - 1, i + 2)];
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      d += ` C ${r2(c1x)} ${r2(c1y)}, ${r2(c2x)} ${r2(c2y)}, ${r2(p2.x)} ${r2(p2.y)}`;
    }
    line += d;
    area += `${d} L ${r2(pts[pts.length - 1].x)} ${r2(bottom)} L ${r2(pts[0].x)} ${r2(bottom)} Z `;
  }
  const lastRun = runs[runs.length - 1];
  const endPoint = lastRun && lastRun.length > 1 ? lastRun[lastRun.length - 1] : null;
  return { line: line.trim(), area: area.trim(), endPoint, singles };
}
