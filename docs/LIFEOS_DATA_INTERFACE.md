# LIFEOS 数据接口说明（钱在哪 → 人生K线图）

- 来源 App 标识（唯一写法，发布后不改）：`lifeos.money-where`
- 本 App 版本：`0.12.0`（2026-11-24 打磨期纠偏：原标注 0.1.1 已过期；交换协议版本不变，仍为草案 v0.1.2）
- 交换协议：**草案 v0.1.2**（未冻结，待创始人同意并建议经审核后才能视为正式规范）
- 规范原文（只读，不在本目录修改）：`/workspace/lifeos/program/03-LIFEOS数据交换协议-草案v0.1.2.md`
- Schema：`/workspace/lifeos/program/03-lifeos-exchange-v0.1.2.schema.json`
- 校验：`node /workspace/lifeos/program/exchange/tooling/validate.mjs <文件.json>`

## 1. 这份接口做什么、不做什么

钱在哪把**你授权**的财务事实导出成一个 JSON 交换文件。你在本机用「下载 / 分享到文件」保存，再到人生K线图里手动导入。

- **只走用户发起的文件导出**（`consent.transport = "file"`）。本 App 不会自动上传，也不会和其他 App 自动同步。
- **只输出事实**（`layer: "fact"`）。文件里写明 `scoringPolicy: "facts-never-produce-scores"`。钱在哪**绝不**对财务状况评分、评级或判断好坏。
- 每条记录 **必须** `sensitivity: "sensitive"`（财务数据）。
- 去重键 = `(sourceApp, sourceRecordId)`。同一条记录重复导入只算一次；内容变化时 `sourceRevision` 加 1，`contentHash` 改变。

本文件**不是**钱在哪自己的完整备份。完整备份在 App 的「数据 → 备份与恢复」，格式为 `lifeos.money-where` / `full-backup`，不能当作交换文件导入人生K线图；交换文件也不能用来恢复本 App。

## 2. 用户必须先授权

导出前需你在「数据 → 提供给人生K线图」中：

1. 勾选要导出的类别（可多选）；
2. 可选：勾选是否包含账户名称和收支事项名称（默认不包含）；
3. 可选：填写日期范围；
4. 勾选「我授权导出……」后，点「生成交换文件」。

未授权任何类别、或未确认授权，不会生成文件。授权时间写入 `manifest.consent.grantedAt`。

## 3. 可导出的事实（对应协议指标）

| 你勾选的类别 | 协议 metricKey | 字典地位 | 说明 |
|---|---|---|---|
| 收入和支出事件 · 支出 | `spendAmount` | V1 正式指标 | 法定货币、最多两位小数；人生K线图 V1 可写入事实层 |
| 收入和支出事件 · 收入 | `x-income-amount` | 候选（待审核） | V1 只进导入台账，不进事实层 |
| 每日总资产快照 | `x-asset-snapshot-amount` | 候选（待审核） | 每个**已结束**的日子、按币种分开的日终净资产；当天未结束不导出 |
| 账户余额变化 | `x-balance-change-amount` | 候选（待审核） | 每次余额记录的变化额；用 `direction` 表示增减，不用负数 |

「资产类别变化」在 v0.1.2 中没有单独指标。分类信息放在相关记录的 `attributes.accountCategory` 以及快照的 `attributes.categoryAssets` 里，供展示，不参与计分。

作废的收支：若该记录曾经导出过，再次导出时发送 `op: "void"`（墓碑，不带 `data`）；`occurredAt` 沿用原记录，`sourceUpdatedAt` 为作废时刻。

## 4. 文件结构（草案 v0.1.2）

文件名建议：`lifeos-exchange_lifeos.money-where_<导出日期>_<exportId前8位>.json`。

```json
{
  "container": "plain",
  "manifest": {
    "format": "lifeos-exchange",
    "protocolVersion": "0.1.2",
    "sourceApp": "lifeos.money-where",
    "appVersion": "0.12.0",
    "exportId": "7e0c0001-0000-4000-8000-00000000bb03",
    "exportedAt": "2026-11-04T02:00:00.000Z",
    "exportDeviceId": "0b1a2c3d-0000-4000-8000-00000000aa03",
    "timezone": "Asia/Shanghai",
    "synthetic": false,
    "scoringPolicy": "facts-never-produce-scores",
    "consent": {
      "grantedBy": "user",
      "grantedAt": "2026-11-04T01:59:59.000Z",
      "transport": "file",
      "layers": ["fact"]
    },
    "counts": { "records": 1, "writes": 1, "voids": 0 },
    "checksum": {
      "alg": "SHA-256",
      "canonicalization": "RFC8785-JCS",
      "value": "<对 records 数组的 SHA-256(JCS)>"
    }
  },
  "records": [ ]
}
```

每条 `write` 记录固定包含：`sourceApp`、`sourceDeviceId`、`sourceRecordId`、`sourceRecordType`、`sourceRevision`、`sourceUpdatedAt`、`op`、`occurredAt`（UTC，以 Z 结尾）、`tz`、`layer: "fact"`、`dimensionHint: "finance"`、`sensitivity: "sensitive"`、`data`、`contentHash`。

`logicalDate`（记在哪一天）由人生K线图用 `occurredAt + tz + 本机日界` 自行计算，本 App 不提供。

### 4.1 方向字段（v0.1.2 X13）

`x-balance-change-amount` **必须**带 `direction`：

- `value > 0` 且余额增加 → `increase`
- `value > 0` 且余额减少 → `decrease`（值为减少的绝对值，不用负数）
- `value = 0`（余额记录了但变化额为 0）→ **必须** `none`
- `value > 0` 时 **不能** 为 `none`

### 4.2 示例（虚构数据）

支出（V1 正式指标）：

```json
{
  "sourceApp": "lifeos.money-where",
  "sourceRecordId": "c3a1e0f2-5b6d-4c7e-8f90-0a1b2c3d4e01",
  "sourceRecordType": "expense",
  "sourceRevision": 1,
  "op": "write",
  "occurredAt": "2026-11-02T02:00:00.000Z",
  "tz": "Asia/Shanghai",
  "layer": "fact",
  "dimensionHint": "finance",
  "sensitivity": "sensitive",
  "data": {
    "metricKey": "spendAmount",
    "value": 35.5,
    "unit": "currency",
    "currency": "CNY",
    "attributes": { "amountCents": 3550 }
  }
}
```

余额减少（候选指标，direction 代替负数）：

```json
"data": {
  "metricKey": "x-balance-change-amount",
  "value": 119.8,
  "unit": "currency",
  "currency": "CNY",
  "direction": "decrease",
  "attributes": { "accountCategory": "银行卡", "changeKind": "update" }
}
```

变化额为 0（v0.1.2）：

```json
"data": {
  "metricKey": "x-balance-change-amount",
  "value": 0,
  "unit": "currency",
  "currency": "CNY",
  "direction": "none"
}
```

日终资产快照按币种分开，不把 CNY 和 USD 加在一起。非法定货币（如 BTC、USDT）使用 `assetCode`，最多 8 位小数；法定货币使用 `currency`（ISO 4217，如 CNY，不用 RMB），最多 2 位小数。

## 5. 无法按协议表达时的处理

下列情况**不会静默丢失**：导出完成后，界面会列出跳过原因，例如：

- 某日某币种净资产为负：`x-asset-snapshot-amount` 既不允许负数，也没有 `direction`，故跳过该条快照（账户的余额变化仍可按 decrease 导出）；
- 支出币种不是 ISO 4217 法定货币（如 USDT）：`spendAmount` 不接受，跳过该笔支出；
- 法定货币超过 2 位小数、或资产代码超过 8 位小数（X12）；
- 单笔支出超过 10,000,000。

## 6. 校验与幂等

在已安装协议工具的环境中：

```bash
node /workspace/lifeos/program/exchange/tooling/validate.mjs path/to/file.json
```

通过时应看到 `PASS`、`Schema 通过`、`语义 0 错误`。

接收方（人生K线图）建议：

- 预检（Schema + 语义）全部通过后再写入，失败则整文件零写入；
- 按 `(sourceApp, sourceRecordId)` 去重；`contentHash` 相同则跳过；不同且修订号更大则追加新修订；
- 只把 V1 正式指标（对本 App 即 `spendAmount`）写入事实层；候选指标先留在导入台账，待字典扩展批准；
- **导入过程不得产生或修改任何评分**。

## 7. 协议状态与兼容

当前写入 `protocolVersion: "0.1.2"`。读取方可接受 `"0.1"` / `"0.1.1"` / `"0.1.2"`。本草案尚未冻结，指标字典（尤其是候选指标是否进入事实层）仍待审核。协议变更后本 App 会再对齐。
