import { describe, expect, it } from 'vitest';
import { easeOutCubic, interpolateScaled } from '../src/lib/motion';

describe('easeOutCubic', () => {
  it('端点与钳制', () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(-0.5)).toBe(0);
    expect(easeOutCubic(1.5)).toBe(1);
  });

  it('先快后慢：中点已过 87.5%', () => {
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875);
  });
});

describe('interpolateScaled（总资产 count-up 插值）', () => {
  it('t≤0 精确返回 from，t≥1 精确返回 to（最终帧与真实总额逐值一致）', () => {
    expect(interpolateScaled(100n, 999n, 0)).toBe(100n);
    expect(interpolateScaled(100n, 999n, -1)).toBe(100n);
    expect(interpolateScaled(100n, 999n, 1)).toBe(999n);
    expect(interpolateScaled(100n, 999n, 2)).toBe(999n);
  });

  it('中间帧单调且落在 from..to 之间（涨与跌两个方向）', () => {
    let prev = 0n;
    for (const t of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const v = interpolateScaled(0n, 1000n, t);
      expect(v).toBeGreaterThan(prev);
      expect(v).toBeLessThan(1000n);
      prev = v;
    }
    let prevDown = 1000n;
    for (const t of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const v = interpolateScaled(1000n, 0n, t);
      expect(v).toBeLessThan(prevDown);
      expect(v).toBeGreaterThan(0n);
      prevDown = v;
    }
  });

  it('from 等于 to 时任意 t 都返回该值', () => {
    expect(interpolateScaled(5n, 5n, 0.5)).toBe(5n);
  });
});
