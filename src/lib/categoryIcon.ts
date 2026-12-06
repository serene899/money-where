/**
 * 账户行分类图标（v0.9.0 UI 专项）：iOS 设置风格的圆角方形彩色瓦片。
 * 纯映射，便于单测：内置分类 → 字形 + 瓦片类名（颜色本体在 index.css 的
 * .tile-* 里按浅/深双色定义，白色字形在两套配色下都成立）；
 * 自定义分类 → 分类名首字 + 调用方给的回退色（与分类色点/占比条同源的 catColor）。
 */
export interface CategoryIcon {
  /** 瓦片上的字形：单字或几何符号，不用 emoji（保持 Apple 式克制） */
  glyph: string;
  /** 内置分类的瓦片类名（颜色走 CSS 变量，自动适配深色模式）；自定义分类为 undefined */
  tileClass?: string;
  /** 自定义分类的内联底色；内置分类为 undefined */
  bg?: string;
}

const BUILTIN_ICONS: Record<string, { glyph: string; tileClass: string }> = {
  cash: { glyph: '¥', tileClass: 'tile-cash' },
  bank: { glyph: '卡', tileClass: 'tile-bank' },
  wechat: { glyph: '微', tileClass: 'tile-wechat' },
  alipay: { glyph: '支', tileClass: 'tile-alipay' },
  ecny: { glyph: '数', tileClass: 'tile-ecny' },
  fund: { glyph: '基', tileClass: 'tile-fund' },
  stock: { glyph: '股', tileClass: 'tile-stock' },
  exchange: { glyph: '交', tileClass: 'tile-exchange' },
  other: { glyph: '⋯', tileClass: 'tile-other' },
};

export function categoryIcon(categoryId: string, categoryName?: string, fallbackColor?: string): CategoryIcon {
  const builtin = BUILTIN_ICONS[categoryId];
  if (builtin) return { glyph: builtin.glyph, tileClass: builtin.tileClass };
  const first = (categoryName ?? '').trim().charAt(0);
  return { glyph: first || '⋯', bg: fallbackColor ?? '#8e8e93' };
}
