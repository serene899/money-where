/**
 * 数字滚动动画的纯函数（v0.9.0 UI 专项）：总资产大数字 count-up 用。
 * 插值只影响动画过程中的显示帧；动画结束（t ≥ 1）返回目标值本身，
 * 最终显示与 formatMoney(目标值) 逐字一致，不动任何金额口径。
 */
export function easeOutCubic(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return 1 - Math.pow(1 - c, 3);
}

/** 在两个定点整数（scaled bigint）之间按 easeOut 插值；t≤0 返回 from，t≥1 返回 to（精确值） */
export function interpolateScaled(from: bigint, to: bigint, t: number): bigint {
  if (t <= 0) return from;
  if (t >= 1) return to;
  const e = easeOutCubic(t);
  return from + BigInt(Math.round(Number(to - from) * e));
}
