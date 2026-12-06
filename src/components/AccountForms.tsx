import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { db, type Account, type Category } from '../db';
import { displayAccountName, resolveExchangeAccountName, sortRecords } from '../lib/calc';
import { compareDecimal, formatAmountRounded, formatMoney, isCryptoCurrency, normalizeDecimal, subDecimals } from '../lib/decimal';
import { addOrMergeHolding, createFundHolding, findHoldingByCodeChannel, isMoneyFund, syncFundHoldings } from '../lib/funds';
import { exchangePositionsKey, parseExchangePositionsCache } from '../lib/exchanges/sync';
import { addCategory, archiveAccount, COMMON_CURRENCIES, createAccount, deleteCategory, recordBalance, renameCategory, restoreAccount, updateAccount } from '../lib/repo';
import { fetchStockSuggestion, isHongKongStock, type StockSuggestion } from '../lib/stocks';
import { formatDateTime, fromDatetimeLocal, relativeTime, toDatetimeLocal } from '../lib/time';
import { deleteWizardListItem, rememberWizardListValue, renameWizardListItem, resetWizardList, WIZARD_LIST_TITLES, type WizardListId, type WizardListItem } from '../lib/wizardLists';
import type { AppData } from '../useData';
import { Btn, ErrorText, errMsg, Field, inputCls, Sheet, toast } from '../ui';
import FundHoldingsSection from './FundHoldings';
import { FundEntryForm, type FundEntryApi } from './FundEntryForm';
import { ExchangePositionsList } from './ExchangeSync';

/**
 * 分类编辑（改名/删除）共用 Sheet：添加/编辑账户的类型选择与数据页分类区共用。
 * 删除 = 先转移后删除（使用中的账户改归「其他」）；「其他」不提供删除。
 * 不用 <form>，避免嵌套在账户表单 <form> 内产生非法嵌套。
 */
export function CategoryEditSheet({ data, category, onClose, onDeleted, startDeleting }: { data: AppData; category: Category; onClose: () => void; onDeleted?: (id: string) => void; startDeleting?: boolean }) {
  const [name, setName] = useState(category.name);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(!!startDeleting);
  const usedCount = data.accounts.filter((a) => a.categoryId === category.id).length;

  async function saveRename() {
    setErr(null);
    setBusy(true);
    try {
      await renameCategory(category.id, name);
      toast('已改名');
      onClose();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function doDelete() {
    setErr(null);
    setBusy(true);
    try {
      const r = await deleteCategory(category.id);
      toast(r.moved ? `已删除，${r.moved} 个账户已改归「其他」` : '已删除分类');
      onDeleted?.(category.id);
      onClose();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open title={`编辑分类 · ${category.name}`} onClose={onClose}>
      <Field label="分类名称">
        <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={20} />
      </Field>
      <ErrorText msg={err} />
      <Btn className="w-full" disabled={busy} onClick={saveRename}>
        保存改名
      </Btn>
      {category.id === 'other' ? (
        <p className="mt-3 text-xs leading-relaxed text-faint">「其他」是删除分类时账户的兜底归属，不能删除（可以改名）。</p>
      ) : confirming ? (
        <div className="mt-4 rounded-xl border border-sep bg-dangersoft p-3">
          <p className="font-medium text-danger">确认删除「{category.name}」？</p>
          <p className="mt-1 text-sm leading-relaxed text-danger">
            {usedCount > 0 ? `有 ${usedCount} 个账户正在使用，删除后将改归『其他』，历史页的分类构成也会随之变化。` : '该分类暂无账户使用，删除后不可恢复。'}
          </p>
          <div className="mt-3 flex gap-2">
            <Btn kind="light" className="flex-1" onClick={() => setConfirming(false)}>
              取消
            </Btn>
            <Btn kind="danger" className="flex-1" disabled={busy} onClick={doDelete}>
              {usedCount > 0 ? '删除并转移' : '确认删除'}
            </Btn>
          </div>
        </div>
      ) : (
        <Btn kind="light" className="mt-3 w-full text-danger" onClick={() => setConfirming(true)}>
          删除此分类
        </Btn>
      )}
    </Sheet>
  );
}

export function CategorySelect({ data, value, onChange }: { data: AppData; value: string; onChange: (id: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [editingCat, setEditingCat] = useState<Category | null>(null);
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);

  // 长按（≈500ms）打开分类编辑；普通点按仍是选中，滑动/移开取消计时，避免误触
  function startPress(c: Category) {
    longPressed.current = false;
    cancelPress();
    pressTimer.current = window.setTimeout(() => {
      longPressed.current = true;
      setEditingCat(c);
    }, 500);
  }
  function cancelPress() {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
  }

  return (
    <div>
      <div className="flex flex-wrap gap-2">
        {data.categories.map((c) => (
          <button
            type="button"
            key={c.id}
            onPointerDown={() => startPress(c)}
            onPointerUp={cancelPress}
            onPointerLeave={cancelPress}
            onPointerMove={cancelPress}
            onContextMenu={(e) => e.preventDefault()}
            onClick={() => {
              if (longPressed.current) {
                longPressed.current = false;
                return;
              }
              onChange(c.id);
            }}
            className={`press min-h-11 rounded-full px-3.5 text-sm ${value === c.id ? 'btn-primary text-white' : 'chip-option text-ink'}`}
          >
            {c.name}
          </button>
        ))}
        <button type="button" onClick={() => setAdding(!adding)} className="press min-h-11 rounded-full border border-dashed border-faint px-3 text-sm text-sub">
          + 自定义
        </button>
      </div>
      {adding && (
        <div className="mt-2 flex gap-2">
          <input className={inputCls} placeholder="新分类名称，如 公积金" value={name} onChange={(e) => setName(e.target.value)} />
          <Btn
            type="button"
            onClick={async () => {
              try {
                const c = await addCategory(name);
                onChange(c.id);
                setAdding(false);
                setName('');
                setErr(null);
              } catch (e) {
                setErr(errMsg(e));
              }
            }}
          >
            添加
          </Btn>
        </div>
      )}
      <ErrorText msg={err} />
      <p className="mt-1.5 text-xs text-faint">长按任一类型可改名或删除（删除时使用中的账户会改归「其他」）。</p>
      {editingCat && (
        <CategoryEditSheet
          key={editingCat.id}
          data={data}
          category={editingCat}
          onClose={() => setEditingCat(null)}
          onDeleted={(id) => {
            if (id === value) onChange('other');
          }}
        />
      )}
    </div>
  );
}

export function CurrencyInput({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <>
      <input className={inputCls} list="currency-list" value={value} disabled={disabled} autoCapitalize="characters" onChange={(e) => onChange(e.target.value.toUpperCase())} />
      <datalist id="currency-list">
        {COMMON_CURRENCIES.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
    </>
  );
}

/* ---------- 添加账户向导（v0.6.0，仅「添加账户」；编辑账户仍走通用表单） ----------
 * 触发匹配按内置分类 id：db.ts 的 BUILTIN_CATEGORIES id 是代码内固定常量
 * （'fund'/'stock'/'exchange'/'ecny'/'bank'），用户改名不改 id；用户删掉内置分类后自建的
 * 同名分类 id 不同，不触发向导、走通用表单。自定义分类一律走通用表单。
 * 向导自动带出的名称/备注/币种都写回现有输入框且可改：仅当输入框为空、仍是上次
 * 自动带出的值、或用户从未手改过时才继续跟随更新，用户改过绝不覆盖。 */

type WizardKind = 'fund' | 'stock' | 'exchange' | 'ecny' | 'bank';
function wizardKindOf(categoryId: string): WizardKind | null {
  return categoryId === 'fund' || categoryId === 'stock' || categoryId === 'exchange' || categoryId === 'ecny' || categoryId === 'bank' ? categoryId : null;
}

/* 向导选项清单（v0.8.3 起可编辑）：出厂默认与用户调整的合并逻辑在 lib/wizardLists.ts，
 * 有效清单经 useData 从 settings 读出（data.wizardLists）；这里只负责渲染与编辑交互。
 * 基金渠道不在此列（持仓合并键的一部分，永远写死）。 */

/** 清单变更事件：父组件据此修正当前选中值（改名跟随、删除清空；恢复默认由有效性 effect 兜底） */
export type WizardListMutateEvent = { type: 'rename' | 'delete' | 'reset'; itemId: string; oldName: string; newName?: string };

/**
 * 选项编辑 Sheet（长按 chip 打开）：改名 / 删除 / 恢复默认清单。
 * 改名口径（Sheet 内明示）：只影响以后新建账户用的选项与拼名；已建账户的名字是当时的记录，不联动。
 */
function WizardListItemSheet({
  listId,
  item,
  dirty,
  onClose,
  onMutated,
}: {
  listId: WizardListId;
  item: WizardListItem;
  dirty: boolean;
  onClose: () => void;
  onMutated: (e: WizardListMutateEvent) => void;
}) {
  const [name, setName] = useState(item.name);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const listTitle = WIZARD_LIST_TITLES[listId];

  async function saveRename() {
    setErr(null);
    setBusy(true);
    try {
      const newName = await renameWizardListItem(listId, item.id, name);
      toast('已改名');
      onMutated({ type: 'rename', itemId: item.id, oldName: item.name, newName });
      onClose();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function doDelete() {
    setErr(null);
    setBusy(true);
    try {
      await deleteWizardListItem(listId, item.id);
      toast('已删除该选项');
      onMutated({ type: 'delete', itemId: item.id, oldName: item.name });
      onClose();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function doReset() {
    setErr(null);
    setBusy(true);
    try {
      await resetWizardList(listId);
      toast('已恢复默认清单');
      onMutated({ type: 'reset', itemId: item.id, oldName: item.name });
      onClose();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open title={`编辑选项 · ${item.name}`} onClose={onClose}>
      <Field label={`${listTitle}名称`}>
        <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={20} />
      </Field>
      <p className="mb-3 text-xs leading-relaxed text-faint">改名只影响以后新建账户时用的选项和自动拼出的账户名；已经建好的账户名字是当时的记录，不会跟着变。</p>
      <ErrorText msg={err} />
      <Btn type="button" className="w-full" disabled={busy} onClick={saveRename}>
        保存改名
      </Btn>
      {confirmingDelete ? (
        <div className="mt-4 rounded-xl border border-sep bg-dangersoft p-3">
          <p className="font-medium text-danger">确认删除「{item.name}」？</p>
          <p className="mt-1 text-sm leading-relaxed text-danger">删除后这个选项不再出现在清单里；已经用它建过的账户不受影响，名字和数据都不变。{item.builtin ? '这是默认选项，之后可以恢复默认清单找回来。' : ''}</p>
          <div className="mt-3 flex gap-2">
            <Btn type="button" kind="light" className="flex-1" onClick={() => setConfirmingDelete(false)}>
              取消
            </Btn>
            <Btn type="button" kind="danger" className="flex-1" disabled={busy} onClick={doDelete}>
              确认删除
            </Btn>
          </div>
        </div>
      ) : (
        <Btn type="button" kind="light" className="mt-3 w-full text-danger" onClick={() => setConfirmingDelete(true)}>
          删除此选项
        </Btn>
      )}
      {dirty &&
        (confirmingReset ? (
          <div className="mt-4 rounded-xl border border-sep bg-surface2 p-3">
            <p className="font-medium">恢复「{listTitle}」默认清单？</p>
            <p className="mt-1 text-sm leading-relaxed text-sub">会清掉这份清单的全部自定义：自己加的选项会消失，改过的名字和删掉的默认项都会还原。已建账户不受影响。</p>
            <div className="mt-3 flex gap-2">
              <Btn type="button" kind="light" className="flex-1" onClick={() => setConfirmingReset(false)}>
                取消
              </Btn>
              <Btn type="button" className="flex-1" disabled={busy} onClick={doReset}>
                确认恢复
              </Btn>
            </div>
          </div>
        ) : (
          <Btn type="button" kind="ghost" className="mt-2 w-full" onClick={() => setConfirmingReset(true)}>
            恢复默认清单
          </Btn>
        ))}
    </Sheet>
  );
}

/**
 * 可编辑选项 chips（v0.8.3）：真实选项支持长按（≈500ms，模式同分类 chips）打开编辑 Sheet，
 * 末尾固定一个「自定义…」chip（普通点按，不参与长按）。点按仍是选中，滑动/移开取消长按计时。
 * valueMode：'id' = 选中值存 item.id（交易所平台，改名不断链）；'name' = 选中值存 item.name（其余清单）。
 */
function EditableWizardChips({
  listId,
  items,
  value,
  valueMode,
  dirty,
  onChange,
  onMutated,
}: {
  listId: WizardListId;
  items: WizardListItem[];
  value: string;
  valueMode: 'id' | 'name';
  dirty: boolean;
  onChange: (v: string) => void;
  onMutated: (e: WizardListMutateEvent) => void;
}) {
  const [editing, setEditing] = useState<WizardListItem | null>(null);
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);

  function startPress(item: WizardListItem) {
    longPressed.current = false;
    cancelPress();
    pressTimer.current = window.setTimeout(() => {
      longPressed.current = true;
      setEditing(item);
    }, 500);
  }
  function cancelPress() {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
  }
  const valOf = (item: WizardListItem) => (valueMode === 'id' ? item.id : item.name);

  return (
    <div>
      <div className="flex flex-wrap gap-2">
        {items.map((item) => (
          <button
            type="button"
            key={item.id}
            onPointerDown={() => startPress(item)}
            onPointerUp={cancelPress}
            onPointerLeave={cancelPress}
            onPointerMove={cancelPress}
            onContextMenu={(e) => e.preventDefault()}
            onClick={() => {
              if (longPressed.current) {
                longPressed.current = false;
                return;
              }
              onChange(valOf(item));
            }}
            className={`press min-h-11 rounded-full px-3.5 text-sm ${value === valOf(item) ? 'btn-primary text-white' : 'chip-option text-ink'}`}
          >
            {item.name}
          </button>
        ))}
        <button
          type="button"
          onClick={() => onChange('custom')}
          className={`press min-h-11 rounded-full px-3.5 text-sm ${value === 'custom' ? 'btn-primary text-white' : 'chip-option text-ink'}`}
        >
          自定义…
        </button>
      </div>
      <p className="mt-1.5 text-xs text-faint">长按任一选项可改名或删除；用「自定义…」填的新选项会被记住，下次直接可选。</p>
      {editing && <WizardListItemSheet key={editing.id} listId={listId} item={editing} dirty={dirty} onClose={() => setEditing(null)} onMutated={onMutated} />}
    </div>
  );
}

type StockLookup = 'idle' | 'loading' | 'found' | 'none';

export function AccountFormSheet({ open, onClose, data, account }: { open: boolean; onClose: () => void; data: AppData; account?: Account }) {
  const editing = !!account;
  const [name, setName] = useState(account?.name ?? '');
  const [categoryId, setCategoryId] = useState(account?.categoryId ?? 'bank');
  const [currency, setCurrency] = useState(account?.currency ?? data.baseCurrency);
  const [balance, setBalance] = useState('');
  const [note, setNote] = useState(account?.note ?? '');
  const [when, setWhen] = useState(toDatetimeLocal(Date.now()));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const kind: WizardKind | null = editing ? null : wizardKindOf(categoryId);

  // ---- 向导状态 ----
  // 基金：录入表单收敛到共用组件 FundEntryForm（与账户详情「添加基金」同一份逻辑），这里只持有其 API 句柄
  const fundEntryRef = useRef<FundEntryApi | null>(null);
  // 基金渠道必选（v0.8.0）：未选渠道时「添加账户」按钮禁用，防静默默认错渠道把同基金拆成两笔
  const [fundChannelOk, setFundChannelOk] = useState(false);
  // 股票
  const [sCode, setSCode] = useState('');
  const [sSug, setSSug] = useState<StockSuggestion | null>(null);
  const [sLookup, setSLookup] = useState<StockLookup>('idle');
  const stockQueried = useRef('');
  const stockTimer = useRef<number | null>(null);
  // 交易所（v0.8.2：子账户默认预选清单首项；v0.8.3：选项都走可编辑清单，选中值——
  // 平台存清单项 id（改名不断链），其余存有效名称，'custom' 表示正在用自定义输入）
  const [xEx, setXEx] = useState('');
  const [xExCustom, setXExCustom] = useState('');
  const [xSub, setXSub] = useState(() => data.wizardLists.exchangeSubs[0]?.name ?? '现货');
  const [xSubCustom, setXSubCustom] = useState('');
  const [xCoin, setXCoin] = useState('');
  const [xCoinCustom, setXCoinCustom] = useState('');
  // 数字人民币
  const [ecnyBank, setEcnyBank] = useState('');
  const [ecnyCustom, setEcnyCustom] = useState('');
  // 银行卡
  const [bkBank, setBkBank] = useState('');
  const [bkCustom, setBkCustom] = useState('');
  const [bkCardType, setBkCardType] = useState('');
  const [bkCardTypeCustom, setBkCardTypeCustom] = useState('');
  // 所属平台（v0.8.3，仅编辑交易所账户时出现）：初值 = 账户已标注的平台，可改可清空
  const [platform, setPlatform] = useState(account?.platform ?? '');

  // 各向导的有效清单（出厂 + 用户调整，useData 已合并）
  const platformItems = data.wizardLists.exchangePlatforms;
  const subItems = data.wizardLists.exchangeSubs;
  const coinItems = data.wizardLists.exchangeCoins;
  const ecnyItems = data.wizardLists.ecnyBanks;
  const cardBankItems = data.wizardLists.cardBanks;
  const cardTypeItems = data.wizardLists.cardTypes;
  // 编辑表单「所属平台」的 datalist 建议：平台词表 + 其他账户已用过的 platform 值（简报口径，两处共用同一份词表）
  const platformSuggestions = useMemo(
    () => [...new Set([...platformItems.map((i) => i.name), ...data.accounts.map((a) => (a.platform ?? '').trim()).filter(Boolean)])],
    [platformItems, data.accounts],
  );

  // 清单被改名/删除/恢复默认后，修正悬空的选中值（子账户落到清单首项，其余清空待重选）
  useEffect(() => {
    if (xEx && xEx !== 'custom' && !platformItems.some((i) => i.id === xEx)) setXEx('');
  }, [platformItems, xEx]);
  useEffect(() => {
    if (xSub && xSub !== 'custom' && !subItems.some((i) => i.name === xSub)) setXSub(subItems[0]?.name ?? '');
  }, [subItems, xSub]);
  useEffect(() => {
    if (xCoin && xCoin !== 'custom' && !coinItems.some((i) => i.name === xCoin)) setXCoin('');
  }, [coinItems, xCoin]);
  useEffect(() => {
    if (ecnyBank && ecnyBank !== 'custom' && !ecnyItems.some((i) => i.name === ecnyBank)) setEcnyBank('');
  }, [ecnyItems, ecnyBank]);
  useEffect(() => {
    if (bkBank && bkBank !== 'custom' && !cardBankItems.some((i) => i.name === bkBank)) setBkBank('');
    if (bkCardType && bkCardType !== 'custom' && !cardTypeItems.some((i) => i.name === bkCardType)) setBkCardType('');
  }, [cardBankItems, cardTypeItems, bkBank, bkCardType]);

  /** name 型清单的变更回调：改名时选中值跟随新名，删除时清空（恢复默认由上面的有效性 effect 兜底） */
  function nameMutated(current: string, set: (v: string) => void) {
    return (e: WizardListMutateEvent) => {
      if (e.type === 'rename' && current === e.oldName) set(e.newName ?? current);
      else if (e.type === 'delete' && current === e.oldName) set('');
    };
  }

  // ---- 自动带出的跟随规则（名称/备注/币种）：用户手改过就不覆盖 ----
  const nameRef = useRef(name);
  nameRef.current = name;
  const noteRef = useRef(note);
  noteRef.current = note;
  const currencyRef = useRef(currency);
  currencyRef.current = currency;
  const nameTouched = useRef(false);
  const noteTouched = useRef(false);
  const currencyTouched = useRef(false);
  const autoName = useRef('');
  const autoNote = useRef('');
  const autoCurrency = useRef('');

  function fillName(v: string) {
    if (!nameTouched.current || nameRef.current === '' || nameRef.current === autoName.current) {
      setName(v);
      autoName.current = v;
    }
  }
  function fillNote(v: string) {
    if (!noteTouched.current || noteRef.current === '' || noteRef.current === autoNote.current) {
      setNote(v);
      autoNote.current = v;
    }
  }
  function fillCurrency(v: string) {
    if (!currencyTouched.current || currencyRef.current === autoCurrency.current) {
      setCurrency(v);
      autoCurrency.current = v;
    }
  }

  function changeCategory(id: string) {
    setCategoryId(id);
    // 切换分类时重置向导字段与自动带出标记，避免上一类型的内容残留
    // （基金表单是条件渲染，切换分类即卸载重建、状态自动清空；句柄置空防读到旧值）
    fundEntryRef.current = null;
    setSCode('');
    setSSug(null);
    setSLookup('idle');
    stockQueried.current = '';
    if (stockTimer.current) window.clearTimeout(stockTimer.current);
    setXEx('');
    setXExCustom('');
    setXSub(subItems[0]?.name ?? '');
    setXSubCustom('');
    setXCoin('');
    setXCoinCustom('');
    setEcnyBank('');
    setEcnyCustom('');
    setBkBank('');
    setBkCustom('');
    setBkCardType('');
    setBkCardTypeCustom('');
    autoName.current = '';
    autoNote.current = '';
    autoCurrency.current = '';
    nameTouched.current = false;
    noteTouched.current = false;
    currencyTouched.current = false;
  }

  // ---- 股票：代码输入后防抖查名称 ----
  async function runStockLookup(code: string) {
    setSLookup('loading');
    const sug = await fetchStockSuggestion(code);
    stockQueried.current = code;
    if (!sug) {
      setSSug(null);
      setSLookup('none');
      return;
    }
    setSSug(sug);
    setSLookup('found');
    fillName(sug.name);
    fillNote(`股票代码 ${sug.code}`);
    fillCurrency(isHongKongStock(sug) ? 'HKD' : 'CNY');
  }
  function onStockCode(v: string) {
    const digits = v.replace(/\D/g, '').slice(0, 6);
    setSCode(digits);
    if (stockTimer.current) window.clearTimeout(stockTimer.current);
    if ((digits.length === 5 || digits.length === 6) && digits !== stockQueried.current) {
      stockTimer.current = window.setTimeout(() => void runStockLookup(digits), 600);
    }
  }

  // ---- 交易所：三者选齐后合成账户名并带出币种 ----
  const xExName = xEx === 'custom' ? xExCustom.trim() : (platformItems.find((p) => p.id === xEx)?.name ?? '');
  const xSubName = xSub === 'custom' ? xSubCustom.trim() : xSub;
  const xCoinSym = xCoin === 'custom' ? xCoinCustom.trim().toUpperCase() : xCoin;
  // 保存兜底与预览共用同一口径（v0.8.2）：已选平台且名称不含平台名时以合成名为准，平台不会被静默丢弃
  const xFinalName = resolveExchangeAccountName({ name, platform: xExName, sub: xSubName, coin: xCoinSym, currency });
  useEffect(() => {
    if (kind !== 'exchange' || !xExName || !xSubName || !xCoinSym) return;
    fillName(`交易所 · ${xExName} · ${xSubName} · ${xCoinSym}`);
    if (/^[A-Z0-9]{2,10}$/.test(xCoinSym)) fillCurrency(xCoinSym);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, xExName, xSubName, xCoinSym]);

  // ---- 数字人民币：选银行后合成账户名 ----
  const ecnyName = ecnyBank === 'custom' ? ecnyCustom.trim() : ecnyBank;
  useEffect(() => {
    if (kind !== 'ecny' || !ecnyName) return;
    fillName(`数字人民币 · ${ecnyName}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, ecnyName]);

  // ---- 银行卡：银行 + 卡类型选齐后合成账户名 ----
  const bkBankName = bkBank === 'custom' ? bkCustom.trim() : bkBank;
  const bkCardTypeName = bkCardType === 'custom' ? bkCardTypeCustom.trim() : bkCardType;
  useEffect(() => {
    if (kind !== 'bank' || !bkBankName || !bkCardTypeName) return;
    fillName(`银行卡 · ${bkBankName} · ${bkCardTypeName}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, bkBankName, bkCardTypeName]);

  /**
   * 基金向导保存（v0.7.0 金额口径）：建账户（初始余额 = 用户填的持有金额、CNY）
   * → 建第一只持仓（份额按最新净值折算）→ 立即同步落账。
   * 断网兜底：按份额建仓、余额先记 0，联网后同步补全。
   * v0.7.3 防重：同 code + 同渠道已有持仓（任何未归档账户）→ 不建新账户，金额合并进那笔持仓。
   */
  async function createFundAccount() {
    const api = fundEntryRef.current;
    if (!api) throw new Error('表单未就绪，请重试');
    const v = api.value;
    const code = v.code.trim();
    if (!/^\d{6}$/.test(code)) throw new Error('基金代码应为 6 位数字');
    if (!v.channel) throw new Error('请先选择购买渠道：在哪个平台买的就选哪个');
    const channel = v.channel;
    if (v.lookup === 'money') throw new Error('货币基金的收益算法不同，暂不支持自动同步，可以先在总览手动记账');
    if (v.lookup === 'notfound') throw new Error('没查到这只基金，请检查代码');
    let quote = v.quote;
    if (!quote && v.lookup !== 'failed') {
      const r = await api.runLookup(code);
      if (r.status === 'money') throw new Error('货币基金的收益算法不同，暂不支持自动同步，可以先在总览手动记账');
      if (r.status === 'notfound') throw new Error('没查到这只基金，请检查代码');
      quote = r.quote;
    }
    // v0.7.3 防重：同 code + 同渠道在任何（未归档）账户里已有持仓 → 不新建账户，
    // 把这次录入合并进那笔已有持仓（同基金同渠道分批买入本来就是一笔持仓）。
    const dup = await findHoldingByCodeChannel(code, channel, db);
    if (dup) {
      if (quote) {
        const amt = normalizeDecimal(v.amount.trim());
        if (amt === null || compareDecimal(amt, '0') <= 0) throw new Error('持有金额需大于 0');
        await addOrMergeHolding(dup.holding.accountId, { code, name: quote.name, amount: v.amount, profit: v.profit, costAmount: v.cost, boughtAt: v.boughtAt, channel }, db, Date.now(), quote);
      } else {
        await addOrMergeHolding(dup.holding.accountId, { code, shares: v.shares, costAmount: v.cost, boughtAt: v.boughtAt, channel }, db, Date.now());
      }
      await syncFundHoldings();
      toast(`这只基金已在账户「${displayAccountName(dup.account)}」里，已把这次的金额加仓合并过去`);
      return;
    }
    if (quote) {
      const amt = normalizeDecimal(v.amount.trim());
      if (amt === null || compareDecimal(amt, '0') <= 0) throw new Error('持有金额需大于 0');
      const acc = await createAccount({ name: name.trim() || quote.name || code, categoryId, currency: 'CNY', balance: amt, note, recordedAt: Date.now() });
      await createFundHolding(acc.id, { code, name: quote.name, amount: v.amount, profit: v.profit, costAmount: v.cost, boughtAt: v.boughtAt, channel }, db, Date.now(), quote);
    } else {
      const acc = await createAccount({ name: name.trim() || code, categoryId, currency: 'CNY', balance: '0', note, recordedAt: Date.now() });
      await createFundHolding(acc.id, { code, shares: v.shares, costAmount: v.cost, boughtAt: v.boughtAt, channel }, db, Date.now());
    }
    const sync = await syncFundHoldings();
    toast(quote || sync.quotes.has(code) ? '已添加，净值已同步' : '已添加，下次联网打开时自动同步净值');
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      if (editing) {
        // 所属平台（v0.8.3）：分类为交易所时按输入保存（含清空）；改去其他分类则一并清除标注
        await updateAccount(account!.id, { name, categoryId, note, platform: categoryId === 'exchange' ? platform : '' });
        toast('已保存');
      } else if (kind === 'fund') {
        await createFundAccount();
      } else {
        const finalCurrency = kind === 'ecny' ? 'CNY' : currency;
        // 交易所向导保存兜底（v0.8.2）：名称不含已选平台名时以合成名为准（与上方预览同一口径）
        const finalName = kind === 'exchange' ? xFinalName : name;
        await createAccount({
          name: finalName,
          categoryId,
          currency: finalCurrency,
          balance,
          note,
          recordedAt: fromDatetimeLocal(when),
          // 交易所向导（v0.8.3）：选中的平台同时写入 platform 字段，总览分组不再只靠名字解析
          ...(kind === 'exchange' && xExName ? { platform: xExName } : {}),
        });
        // 自定义选项记入清单（v0.8.3）：保存成功后才记，仅打开输入又取消的不算；失败不打扰主流程
        if (kind === 'exchange') {
          if (xEx === 'custom' && xExName) await rememberWizardListValue('exchangePlatforms', xExName).catch(() => undefined);
          if (xSub === 'custom' && xSubName) await rememberWizardListValue('exchangeSubs', xSubName).catch(() => undefined);
          if (xCoin === 'custom' && xCoinSym) await rememberWizardListValue('exchangeCoins', xCoinSym).catch(() => undefined);
        }
        if (kind === 'ecny' && ecnyBank === 'custom' && ecnyName) await rememberWizardListValue('ecnyBanks', ecnyName).catch(() => undefined);
        if (kind === 'bank') {
          if (bkBank === 'custom' && bkBankName) await rememberWizardListValue('cardBanks', bkBankName).catch(() => undefined);
          if (bkCardType === 'custom' && bkCardTypeName) await rememberWizardListValue('cardTypes', bkCardTypeName).catch(() => undefined);
        }
        toast('已添加账户');
      }
      onClose();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} title={editing ? '编辑账户' : '添加账户'} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="账户名称">
          <input
            className={inputCls}
            value={name}
            onChange={(e) => {
              nameTouched.current = true;
              setName(e.target.value);
            }}
            placeholder="如：招行储蓄卡、微信零钱"
            maxLength={40}
            required={kind !== 'fund' && kind !== 'exchange'}
          />
        </Field>
        <Field label="账户类型">
          <CategorySelect data={data} value={categoryId} onChange={changeCategory} />
        </Field>

        {editing && categoryId === 'exchange' && (
          <Field label="所属平台" hint="总览会按平台把交易所账户分组显示，一眼区分哪几笔是同一家；可留空（未标注）。">
            <input className={inputCls} list="platform-suggestions" value={platform} onChange={(e) => setPlatform(e.target.value)} placeholder="如：OKX、Nevertheless" maxLength={20} />
            <datalist id="platform-suggestions">
              {platformSuggestions.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </Field>
        )}

        {kind === 'fund' && (
          <FundEntryForm
            apiRef={fundEntryRef}
            onFound={(q) => fillName(q.name)}
            onValueChange={(v) => setFundChannelOk(v.channel !== null)}
            channelsForCode={(code) => {
              const liveIds = new Set(data.accounts.filter((a) => a.archivedAt === null).map((a) => a.id));
              return [...new Set(data.fundHoldings.filter((h) => h.code === code && liveIds.has(h.accountId)).map((h) => h.channel))];
            }}
          />
        )}

        {kind === 'stock' && (
          <>
            <Field label="股票代码" hint="输入代码（A股 6 位 / 港股 5 位）后自动查出名称；本版只查名称，不自动同步股价">
              <input
                className={`${inputCls} tabular`}
                inputMode="numeric"
                maxLength={6}
                value={sCode}
                onChange={(e) => onStockCode(e.target.value)}
                onBlur={() => {
                  if ((sCode.length === 5 || sCode.length === 6) && sCode !== stockQueried.current) void runStockLookup(sCode);
                }}
                placeholder="如 600519"
              />
            </Field>
            {sLookup === 'loading' && <p className="-mt-2 mb-3 text-xs text-faint">正在查询股票…</p>}
            {sLookup === 'found' && sSug && (
              <p className="-mt-2 mb-3 text-sm text-sub">
                {sSug.name}
                {sSug.market ? ` · ${sSug.market}` : ''}
              </p>
            )}
            {sLookup === 'none' && <p className="-mt-2 mb-3 text-xs text-faint">没查到这只股票，可手动填写账户名称</p>}
          </>
        )}

        {kind === 'exchange' && (
          <>
            <Field label="交易所">
            <EditableWizardChips
              listId="exchangePlatforms"
              items={platformItems}
              value={xEx}
              valueMode="id"
              dirty={data.wizardListDirty.exchangePlatforms}
              onChange={setXEx}
              onMutated={(e) => {
                if (e.type === 'delete' && xEx === e.itemId) setXEx('');
              }}
            />
            </Field>
            {xEx === 'custom' && (
              <Field label="交易所名称">
                <input className={inputCls} value={xExCustom} onChange={(e) => setXExCustom(e.target.value)} placeholder="如：某交易所" maxLength={20} />
              </Field>
            )}
            <Field label="子账户">
            <EditableWizardChips listId="exchangeSubs" items={subItems} value={xSub} valueMode="name" dirty={data.wizardListDirty.exchangeSubs} onChange={setXSub} onMutated={nameMutated(xSub, setXSub)} />
            </Field>
          {xSub === 'custom' && (
            <Field label="子账户名称">
              <input className={inputCls} value={xSubCustom} onChange={(e) => setXSubCustom(e.target.value)} placeholder="如：理财" maxLength={20} />
            </Field>
          )}
            <Field label="持仓币种">
            <EditableWizardChips listId="exchangeCoins" items={coinItems} value={xCoin} valueMode="name" dirty={data.wizardListDirty.exchangeCoins} onChange={setXCoin} onMutated={nameMutated(xCoin, setXCoin)} />
            </Field>
            {xCoin === 'custom' && (
              <Field label="币种代码">
                <input className={inputCls} value={xCoinCustom} onChange={(e) => setXCoinCustom(e.target.value)} placeholder="如：DOGE" maxLength={10} autoCapitalize="characters" />
              </Field>
            )}
            {xExName && (
              <p className="-mt-1 mb-1.5 text-xs text-sub">
                将保存为：<span className="font-medium text-ink">{xFinalName}</span>
              </p>
            )}
            <p className="-mt-1 mb-3 text-xs leading-relaxed text-faint">选好交易所后账户名会合成「交易所 · 平台 · 子账户 · 币种」（子账户默认现货）；名称框里没写上平台名时，保存就以上面的合成名为准，平台不会丢。想完全自己起名，就把平台名写进名称里。这里只是帮你起个规范的名字，不连接交易所、不查价格。</p>
          </>
        )}

        {kind === 'ecny' && (
          <>
            <Field label="钱包银行" hint="选择这个数字人民币钱包的运营银行，名称会自动合成">
              <EditableWizardChips listId="ecnyBanks" items={ecnyItems} value={ecnyBank} valueMode="name" dirty={data.wizardListDirty.ecnyBanks} onChange={setEcnyBank} onMutated={nameMutated(ecnyBank, setEcnyBank)} />
            </Field>
            {ecnyBank === 'custom' && (
              <Field label="银行名称">
                <input className={inputCls} value={ecnyCustom} onChange={(e) => setEcnyCustom(e.target.value)} placeholder="如：某银行" maxLength={20} />
              </Field>
            )}
          </>
        )}

        {kind === 'bank' && (
          <>
            <Field label="银行">
              <EditableWizardChips listId="cardBanks" items={cardBankItems} value={bkBank} valueMode="name" dirty={data.wizardListDirty.cardBanks} onChange={setBkBank} onMutated={nameMutated(bkBank, setBkBank)} />
            </Field>
            {bkBank === 'custom' && (
              <Field label="银行名称">
                <input className={inputCls} value={bkCustom} onChange={(e) => setBkCustom(e.target.value)} placeholder="如：某银行" maxLength={20} />
              </Field>
            )}
            <Field label="卡类型">
            <EditableWizardChips listId="cardTypes" items={cardTypeItems} value={bkCardType} valueMode="name" dirty={data.wizardListDirty.cardTypes} onChange={setBkCardType} onMutated={nameMutated(bkCardType, setBkCardType)} />
            </Field>
          {bkCardType === 'custom' && (
            <Field label="卡类型名称">
              <input className={inputCls} value={bkCardTypeCustom} onChange={(e) => setBkCardTypeCustom(e.target.value)} placeholder="如：准贷记卡" maxLength={20} />
            </Field>
          )}
          </>
        )}

        {kind !== 'fund' && kind !== 'ecny' && (
          <Field label="币种" hint={editing ? '币种创建后不可修改；如需换币种请新建账户。' : '如 CNY、USD、HKD、USDT、BTC'}>
            <CurrencyInput
              value={currency}
              onChange={(v) => {
                currencyTouched.current = true;
                setCurrency(v);
              }}
              disabled={editing}
            />
          </Field>
        )}
        {!editing && kind !== 'fund' && (
          <>
            <Field label="当前余额" hint={kind === 'bank' && bkCardTypeName === '信用卡' ? '欠款请填负数，如 -1200 表示欠款 1200' : '手动填写，可为负数（如信用卡欠款），最多 8 位小数'}>
              <input className={`${inputCls} tabular`} inputMode="decimal" value={balance} onChange={(e) => setBalance(e.target.value)} placeholder="0.00" required />
            </Field>
            <Field label="余额时间">
              <input type="datetime-local" className={inputCls} value={when} onChange={(e) => setWhen(e.target.value)} />
            </Field>
          </>
        )}
        <Field label="备注（可选）">
          <textarea
            className={`${inputCls} min-h-20`}
            value={note}
            onChange={(e) => {
              noteTouched.current = true;
              setNote(e.target.value);
            }}
            placeholder="不要填写卡号全号、密码或密钥"
          />
        </Field>
        <p className="mb-3 text-xs text-faint">本 App 不连接任何银行/微信/支付宝/交易所，也绝不需要密码或密钥。数据只存在本机。</p>
        <ErrorText msg={err} />
        <Btn className="w-full" disabled={busy || (kind === 'fund' && !fundChannelOk)}>
          {editing ? '保存' : '添加账户'}
        </Btn>
      </form>
    </Sheet>
  );
}

export function BalanceSheet({ open, onClose, account }: { open: boolean; onClose: () => void; account: Account }) {
  const [balance, setBalance] = useState(account.balance);
  const [when, setWhen] = useState(toDatetimeLocal(Date.now()));
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const n = normalizeDecimal(balance);
  return (
    <Sheet open={open} title={`更新余额 · ${displayAccountName(account)}`} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await recordBalance(account.id, { balance, recordedAt: fromDatetimeLocal(when), note });
            toast('余额已更新，历史已记录');
            onClose();
          } catch (e) {
            setErr(errMsg(e));
          }
        }}
      >
        <p className="mb-3 text-sm text-sub">
          当前 {formatMoney(account.balance, account.currency)} {account.currency}
        </p>
        <Field label={`新余额（${account.currency}）`}>
          <input className={`${inputCls} tabular text-xl`} inputMode="decimal" value={balance} onChange={(e) => setBalance(e.target.value)} autoFocus />
        </Field>
        <Field label="生效时间" hint="可选择过去的时间来补录历史余额">
          <input type="datetime-local" className={inputCls} value={when} onChange={(e) => setWhen(e.target.value)} />
        </Field>
        <Field label="说明（可选）">
          <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="如：发工资、基金净值更新" />
        </Field>
        {n === null && balance.trim() !== '' && <ErrorText msg="金额格式不正确" />}
        <ErrorText msg={err} />
        <Btn className="w-full" disabled={n === null}>
          保存余额
        </Btn>
      </form>
    </Sheet>
  );
}

export function AccountDetailSheet({ account, data, onClose, initialMode = 'view' }: { account: Account; data: AppData; onClose: () => void; initialMode?: 'view' | 'delete' }) {
  // initialMode='delete'（v0.13.1）：总览长按菜单的「删除账户」直接以删除确认态打开本 Sheet——
  // 复用的就是下面 mode==='delete' 的同一确认面板与 archiveAccount，不另造确认、不绕过确认。
  const [mode, setMode] = useState<'view' | 'edit' | 'balance' | 'delete'>(initialMode);
  /** 交易所同步托管的账户（v0.10.0）：syncSource = 平台 id（如 'OKX'）；余额只由同步更新，手动「更新余额」锁定 */
  const syncPlatform = account.syncSource ?? '';
  const isSyncManaged = syncPlatform !== '';
  const syncCache = useMemo(
    () => (isSyncManaged ? parseExchangePositionsCache(data.settings.find((s) => s.key === exchangePositionsKey(syncPlatform))?.value) : null),
    [isSyncManaged, syncPlatform, data.settings],
  );
  const accountHoldings = useMemo(() => data.fundHoldings.filter((h) => h.accountId === account.id), [data.fundHoldings, account.id]);
  const hasFunds = accountHoldings.length > 0;
  /** 有「被净值同步接管」的持仓（非货币基金）才隐藏手动更新余额入口（v0.8.1，Bug-3 解冻） */
  const hasManagedFunds = accountHoldings.some((h) => !isMoneyFund(h.name));
  const hasMoneyFunds = accountHoldings.some((h) => isMoneyFund(h.name));
  const records = useMemo(() => sortRecords(data.balanceRecords.filter((r) => r.accountId === account.id)).reverse(), [data.balanceRecords, account.id]);
  const events = useMemo(() => data.accountEvents.filter((e) => e.accountId === account.id).sort((a, b) => b.at - a.at), [data.accountEvents, account.id]);
  const archived = account.archivedAt !== null;
  if (mode === 'edit') return <AccountFormSheet open data={data} account={account} onClose={() => setMode('view')} />;
  if (mode === 'balance') return <BalanceSheet open account={account} onClose={() => setMode('view')} />;
  return (
    <Sheet open title={displayAccountName(account)} onClose={onClose}>
      <div className="glass-card mb-4 rounded-2xl p-3.5">
        <p className="font-display tabular text-[32px] font-bold leading-tight">
          {formatMoney(account.balance, account.currency)} <span className="text-base font-normal text-sub">{account.currency}</span>
        </p>
        <p className="mt-1 text-sm text-sub">
          {data.catName(account.categoryId)} · 最后更新 {formatDateTime(account.balanceUpdatedAt)}（{relativeTime(account.balanceUpdatedAt)}）
        </p>
        {account.categoryId === 'exchange' && (account.platform ?? '').trim() && <p className="mt-1 text-sm text-sub">平台：{(account.platform ?? '').trim()}</p>}
        {isSyncManaged && <p className="mt-1 text-sm text-sub">{syncPlatform} 同步 · 更新于 {formatDateTime(account.balanceUpdatedAt)}</p>}
        {account.note && <p className="mt-1 text-sm text-sub">备注：{account.note}</p>}
        {archived && <p className="mt-2 text-sm font-medium text-danger">已删除（归档于 {formatDateTime(account.archivedAt!)}），不计入当前总资产，历史保留。</p>}
      </div>
      {mode === 'delete' ? (
        <div className="mb-4 rounded-xl border border-sep bg-dangersoft p-3">
          <p className="font-medium text-danger">确认删除「{displayAccountName(account)}」？</p>
          <p className="mt-1 text-sm text-danger">删除后该账户不再计入当前总资产；它的 {records.length} 条余额历史会完整保留，历史资产查询不受影响，之后可在「数据 → 已删除账户」中恢复。</p>
          <div className="mt-3 flex gap-2">
            <Btn kind="light" className="flex-1" onClick={() => setMode('view')}>
              取消
            </Btn>
            <Btn
              kind="danger"
              className="flex-1"
              onClick={async () => {
                await archiveAccount(account.id);
                toast('已删除（历史已保留）');
                onClose();
              }}
            >
              确认删除
            </Btn>
          </div>
        </div>
      ) : (
        <div className="mb-4 space-y-2">
          {archived ? (
            <Btn
              className="w-full"
              onClick={async () => {
                await restoreAccount(account.id);
                toast('已恢复');
              }}
            >
              恢复账户
            </Btn>
          ) : (
            <>
              {isSyncManaged ? (
                <p className="rounded-xl bg-accentsoft px-3 py-2.5 text-sm leading-relaxed text-accent">
                  余额由 {syncPlatform} 只读同步自动更新，不能手动修改；打开 App 时会自动同步，想马上刷新请到「数据 → 交易所同步」点「立即同步」。
                </p>
              ) : hasManagedFunds ? (
                <p className="rounded-xl bg-accentsoft px-3 py-2.5 text-sm leading-relaxed text-accent">
                  余额由基金持仓自动同步（净值），无需手动更新；在下方「基金持仓」里维护份额即可。
                  {hasMoneyFunds && '其中货币基金不自动同步，它的金额按持仓里填的「当前金额」计入余额。'}
                </p>
              ) : (
                <>
                  <Btn className="w-full" onClick={() => setMode('balance')}>
                    更新余额
                  </Btn>
                  {hasFunds && (
                    <p className="px-1 text-xs leading-relaxed text-faint">本账户只有货币基金持仓：货币基金不自动同步净值，余额可在这里手动更新；也可以在下方持仓里改「当前金额」，余额会跟着变。</p>
                  )}
                </>
              )}
              <div className="grid grid-cols-2 gap-2">
                <Btn kind="light" onClick={() => setMode('edit')}>
                  编辑
                </Btn>
                <Btn kind="light" className="text-danger" onClick={() => setMode('delete')}>
                  删除
                </Btn>
              </div>
            </>
          )}
        </div>
      )}
      <FundHoldingsSection data={data} account={account} />
      {isSyncManaged && (
        <>
          <h3 className="mb-2 font-semibold">{syncPlatform} 持仓（只展示，不计入余额）</h3>
          <div className="mb-4">
            <ExchangePositionsList cache={syncCache} />
          </div>
        </>
      )}
      <h3 className="mb-2 font-semibold">余额历史（{records.length}）</h3>
      <ul className="rows-inset">
        {records.map((r, i) => {
          // 增减按相邻记录现算（v0.8.1，Bug-1 展示层）：records 为时间倒序，上一条 = 数组下一元素；
          // 与 LIFEOS 导出口径一致（按 balance 序列重算），不读存储的派生字段，补录后也不会对不上。
          // 增减显示：金额一律到分（加密币种保留全精度）；取整后为零 → 中性色「0.00」，不带正负号
          const prevRec = records[i + 1];
          const delta = subDecimals(r.balance, prevRec ? prevRec.balance : '0');
          const zeroDelta = isCryptoCurrency(r.currency) ? delta === '0' : formatAmountRounded(delta) === '0.00';
          return (
            <li key={r.id} className="flex min-w-0 items-center justify-between gap-3 py-2 text-sm">
              <div className="min-w-0 flex-1">
                <p className="tabular font-medium">{formatMoney(r.balance, r.currency)}</p>
                <p className="truncate text-xs text-faint">
                  {formatDateTime(r.recordedAt)} · {r.kind === 'initial' ? '初始' : '更新'}
                  {r.note && r.kind !== 'initial' ? ` · ${r.note}` : ''}
                </p>
              </div>
              <span className={`tabular shrink-0 whitespace-nowrap ${zeroDelta ? 'text-faint' : delta.startsWith('-') ? 'text-danger' : 'text-accent'}`}>
                {zeroDelta ? formatMoney('0', r.currency) : `${delta.startsWith('-') ? '' : '+'}${formatMoney(delta, r.currency)}`}
              </span>
            </li>
          );
        })}
      </ul>
      {events.length > 1 && (
        <>
          <h3 className="mb-2 mt-4 font-semibold">账户变更</h3>
          <ul className="space-y-1 text-xs text-sub">
            {events.map((e) => (
              <li key={e.id}>
                {formatDateTime(e.at)} ·{' '}
                {e.type === 'create'
                  ? `创建（${data.catName(e.to ?? '')}）`
                  : e.type === 'rename'
                    ? `改名 ${e.from} → ${e.to}`
                    : e.type === 'category_change'
                      ? `分类 ${data.catName(e.from ?? '')} → ${data.catName(e.to ?? '')}`
                      : e.type === 'note_change'
                        ? '修改备注'
                        : e.type === 'archive'
                          ? '删除（归档）'
                          : '恢复'}
              </li>
            ))}
          </ul>
        </>
      )}
    </Sheet>
  );
}
