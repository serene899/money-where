import { useLiveQuery } from 'dexie-react-hooks';
import { useMemo } from 'react';
import { loadAll, type AllData, type Category } from './db';
import { DISPLAY_CURRENCY_KEY, parseFxAutoSetting, type FxAutoData } from './lib/fx';
import { effectiveWizardList, isWizardListDirty, parseWizardListOverride, wizardListKey, WIZARD_LIST_IDS, type WizardListId, type WizardListItem } from './lib/wizardLists';

export interface AppData extends AllData {
  catMap: Map<string, Category>;
  catColor: (id: string) => string;
  catName: (id: string) => string;
  baseCurrency: string;
  /** 总览统一总资产的显示币种（settings 持久化，默认 CNY） */
  displayCurrency: string;
  /** 自动汇率（settings 里的 fxAuto 快照；从未成功拉取时为 null） */
  fxAuto: FxAutoData | null;
  /** 向导选项清单的有效值（v0.8.3：出厂默认 + 用户改名/删除/新增后的结果） */
  wizardLists: Record<WizardListId, WizardListItem[]>;
  /** 每份清单是否有用户调整（决定「恢复默认清单」入口是否出现） */
  wizardListDirty: Record<WizardListId, boolean>;
}

import { CAT_COLORS } from './ui';

export function useData(): AppData | undefined {
  const data = useLiveQuery(() => loadAll(), []);
  return useMemo(() => {
    if (!data) return undefined;
    const catMap = new Map(data.categories.map((c) => [c.id, c]));
    const order = new Map(data.categories.map((c, i) => [c.id, i]));
    const base = data.settings.find((s) => s.key === 'baseCurrency')?.value;
    const display = data.settings.find((s) => s.key === DISPLAY_CURRENCY_KEY)?.value;
    const wizardLists = {} as Record<WizardListId, WizardListItem[]>;
    const wizardListDirty = {} as Record<WizardListId, boolean>;
    for (const id of WIZARD_LIST_IDS) {
      const o = parseWizardListOverride(data.settings.find((s) => s.key === wizardListKey(id))?.value);
      wizardLists[id] = effectiveWizardList(id, o);
      wizardListDirty[id] = isWizardListDirty(o);
    }
    return {
      ...data,
      catMap,
      catColor: (id: string) => CAT_COLORS[(order.get(id) ?? 8) % CAT_COLORS.length],
      catName: (id: string) => catMap.get(id)?.name ?? '未知分类',
      baseCurrency: typeof base === 'string' ? base : 'CNY',
      displayCurrency: typeof display === 'string' && display ? display : 'CNY',
      fxAuto: parseFxAutoSetting(data.settings.find((s) => s.key === 'fxAuto')?.value),
      wizardLists,
      wizardListDirty,
    };
  }, [data]);
}
