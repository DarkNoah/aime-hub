import { createHash } from 'node:crypto';
import type {
  BuiltinFactorInfo,
  FactorDetail,
  FactorSummary,
} from '../../factor-types.js';
import { FACTOR_GROUPS, factorReferenceName } from '../../factor-groups.js';
import formulas from './builtins/formulas.json' with { type: 'json' };

const cryptoFormulas = [
  {
    key: '资金费率',
    expression: 'funding_rate',
    fields: ['funding_rate'],
    lookback: 1,
    formula: '最近一次已结算资金费率',
    notes: ['永续合约，取收盘前最近 24 小时内的实际结算记录，不使用预测费率。'],
  },
  {
    key: '持仓量变化率',
    expression: 'open_interest/delay(open_interest,1)-1',
    fields: ['open_interest'],
    lookback: 2,
    formula: '本期持仓量 / 上期持仓量 − 1',
    notes: [
      '永续合约，使用收盘时点的持仓量快照。最短周期 5 分钟，币安历史覆盖约一个月。',
    ],
  },
  {
    key: '主动买卖比',
    expression: 'taker_buy/(volume-taker_buy)',
    fields: ['taker_buy', 'volume'],
    lookback: 1,
    formula: '主动买入量 / 主动卖出量',
    notes: ['现货和永续均可用，按基础资产数量计算，主动卖出量为零时留空。'],
  },
  {
    key: '现货永续基差率',
    expression: 'close/spot_close-1',
    fields: ['close', 'spot_close'],
    lookback: 1,
    formula: '永续收盘价 / 同时点现货收盘价 − 1',
    notes: [
      '选择永续合约。现货参考价与永续按相同 UTC 收盘时点对齐，缺少对应现货时留空。',
    ],
  },
].map((row) => ({
  ...row,
  family: 'crypto',
  recursive: false,
  cross_sectional: false,
}));

const families: Record<string, { group: number; reference: string }> = {
  crypto: {
    group: 5,
    reference:
      'https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Open-Interest-Statistics',
  },
  worldquant101: { group: 1, reference: 'https://arxiv.org/abs/1601.00991' },
  gtja191: {
    group: 2,
    reference: 'https://guorn.com/static/upload/file/3/134065454575605.pdf',
  },
  qlib158: {
    group: 3,
    reference:
      'https://github.com/microsoft/qlib/blob/main/qlib/contrib/data/loader.py',
  },
  qlib360: {
    group: 4,
    reference:
      'https://github.com/microsoft/qlib/blob/main/qlib/contrib/data/loader.py',
  },
};

function stableId(key: string) {
  const hash = createHash('sha256').update(`quant-factor:${key}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

const records = new Map<string, FactorDetail>();
const versions = new Map<string, FactorDetail['versions'][number]>();
for (const formula of [...formulas, ...cryptoFormulas]) {
  const family = families[formula.family];
  const group = FACTOR_GROUPS[family.group];
  const id = stableId(`${formula.family}:${formula.key}`);
  const source = [
    'from quant_sdk.alpha import ExpressionFactor',
    '',
    `# ${group.name} ${formula.key}`,
    `# 原始公式: ${formula.formula}`,
    ...formula.notes.map((note) => `# 口径: ${note}`),
    'class BuiltinAlpha(ExpressionFactor):',
    `    family = ${JSON.stringify(formula.family)}`,
    `    expression = ${JSON.stringify(formula.expression)}`,
    '',
  ].join('\n');
  const hash = createHash('sha256').update(source).digest('hex');
  const version = {
    id: stableId(`${formula.family}:${formula.key}:v1:${hash}`),
    factor_id: id,
    number: 1,
    source,
    source_hash: hash,
    parameters: {},
    note: '内置公式 v1；计算口径及原文勘误见因子详情。',
    created_at: '2026-10-29T00:00:00.000Z',
  };
  const builtin: BuiltinFactorInfo = {
    ...formula,
    reference: family.reference,
  };
  records.set(id, {
    id,
    name: formula.key,
    description: `${group.name} · ${formula.formula}`,
    enabled: true,
    revision: 1,
    version_count: 1,
    updated_at: version.created_at,
    group_id: group.id,
    source,
    parameters: {},
    versions: [version],
    builtin,
  });
  versions.set(version.id, version);
}

export function builtinSummaries(): FactorSummary[] {
  return [...records.values()].map(
    ({
      id,
      name,
      description,
      enabled,
      revision,
      version_count,
      updated_at,
      group_id,
      builtin,
    }) => ({
      id,
      name,
      description,
      enabled,
      revision,
      version_count,
      updated_at,
      group_id,
      builtin: builtin && {
        family: builtin.family,
        key: builtin.key,
        fields: builtin.fields,
        cross_sectional: builtin.cross_sectional,
      },
    }),
  );
}
export const builtinDetail = (id: string) => records.get(id);
export const builtinVersion = (id: string) => versions.get(id);
export const builtinVersions = () => [...versions.values()];
export const builtinReferences = [...records.values()].map((factor) => ({
  id: factor.id,
  name: factor.name,
  qualifiedName: factorReferenceName(factor),
  version_id: factor.versions[0].id,
}));
