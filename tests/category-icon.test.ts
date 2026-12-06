import { describe, expect, it } from 'vitest';
import { categoryIcon } from '../src/lib/categoryIcon';

describe('categoryIcon（v0.9.0 账户行分类图标）', () => {
  it('九个内置分类都有专属字形与瓦片类名', () => {
    const expected: Record<string, string> = {
      cash: '¥',
      bank: '卡',
      wechat: '微',
      alipay: '支',
      ecny: '数',
      fund: '基',
      stock: '股',
      exchange: '交',
      other: '⋯',
    };
    for (const [id, glyph] of Object.entries(expected)) {
      const icon = categoryIcon(id, '任意名', '#000000');
      expect(icon.glyph).toBe(glyph);
      expect(icon.tileClass).toBe(`tile-${id}`);
      expect(icon.bg).toBeUndefined();
    }
  });

  it('字形不用 emoji：全部内置字形长度为 1 且不在表情符号区', () => {
    for (const id of ['cash', 'bank', 'wechat', 'alipay', 'ecny', 'fund', 'stock', 'exchange', 'other']) {
      const { glyph } = categoryIcon(id);
      expect(glyph.length).toBe(1);
      expect(glyph.codePointAt(0)!).toBeLessThan(0x1f000);
    }
  });

  it('自定义分类：取名称首字 + 调用方回退色，无瓦片类名', () => {
    const icon = categoryIcon('custom-1', '旅行基金', '#123456');
    expect(icon).toEqual({ glyph: '旅', bg: '#123456' });
  });

  it('自定义分类名称为空/空白：回退为 ⋯ 与默认灰', () => {
    expect(categoryIcon('custom-2', '   ')).toEqual({ glyph: '⋯', bg: '#8e8e93' });
    expect(categoryIcon('custom-3')).toEqual({ glyph: '⋯', bg: '#8e8e93' });
  });

  it('自定义分类名称带首尾空格：取修剪后的首字', () => {
    expect(categoryIcon('custom-4', '  房子 ', '#abcdef').glyph).toBe('房');
  });
});
