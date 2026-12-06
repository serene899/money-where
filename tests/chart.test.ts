import { describe, expect, it } from 'vitest';
import { buildTrendPaths, trendStats, type TrendPoint } from '../src/lib/chart';

const pts = (values: (number | null)[]): TrendPoint[] => values.map((value, i) => ({ day: `2026-01-${String(i + 1).padStart(2, '0')}`, value }));

describe('trendStats（v0.9.0 历史走势统计）', () => {
  it('全为 null 时返回 null', () => {
    expect(trendStats(pts([null, null]))).toBeNull();
    expect(trendStats([])).toBeNull();
  });

  it('首末值与区间变化只取有记录的日', () => {
    const s = trendStats(pts([null, 100, 130, null, 90]));
    expect(s).toEqual({ firstDay: '2026-01-02', firstValue: 100, lastDay: '2026-01-05', lastValue: 90, change: -10, count: 3 });
  });

  it('只有一天有记录：首=末，变化为 0', () => {
    const s = trendStats(pts([null, 42, null]));
    expect(s?.firstValue).toBe(42);
    expect(s?.lastValue).toBe(42);
    expect(s?.change).toBe(0);
    expect(s?.count).toBe(1);
  });
});

describe('buildTrendPaths（v0.9.0 历史走势路径）', () => {
  it('无有效点：空路径', () => {
    const p = buildTrendPaths(pts([null, null]), 340, 120);
    expect(p.line).toBe('');
    expect(p.area).toBe('');
    expect(p.endPoint).toBeNull();
    expect(p.singles).toEqual([]);
  });

  it('两点成线：M 开头 + C 曲线，area 闭合到底边，终点为最后一点', () => {
    const p = buildTrendPaths(pts([0, 100]), 340, 120);
    expect(p.line.startsWith('M ')).toBe(true);
    expect(p.line).toContain(' C ');
    expect(p.area).toContain(' Z');
    // x: padX=3 → 首点 x=3，末点 x=337；y: 值 100 为最大值 → y=padY=6
    expect(p.endPoint).toEqual({ x: 337, y: 6 });
  });

  it('全部相等：曲线走画布垂直中线，不除以零', () => {
    const p = buildTrendPaths(pts([50, 50, 50]), 340, 120);
    expect(p.line).toContain(' 60');
    expect(p.endPoint?.y).toBe(60);
  });

  it('null 打断成两段：两个 M 子路径，孤立段单点进 singles', () => {
    const p = buildTrendPaths(pts([10, 20, null, 30, 40, null, 99]), 340, 120);
    expect(p.line.match(/M /g)?.length).toBe(2);
    expect(p.singles.length).toBe(1);
    // 最后一段是孤立单点 → 无终点圆点（终点段不成线）
    expect(p.endPoint).toBeNull();
  });

  it('单点序列：只进 singles，不成线', () => {
    const p = buildTrendPaths(pts([7]), 340, 120);
    expect(p.line).toBe('');
    expect(p.singles.length).toBe(1);
    expect(p.singles[0].x).toBe(170); // 单点居中
  });

  it('y 轴翻转：值越大 y 越小（越靠上）', () => {
    const p = buildTrendPaths(pts([0, 50, 100]), 340, 120);
    const ys = [...p.line.matchAll(/M ([\d.]+) ([\d.]+)/g)];
    expect(ys.length).toBe(1);
    expect(Number(ys[0][2])).toBe(114); // 最小值 0 → 底部 height-padY
  });
});
