import type {
  GexSummary,
  IndicatorDefinition,
  IndicatorDashboard,
  IndicatorDrawing,
} from '../types.js';
import { replayBarEnd } from '../../../replay-types.js';
import { indexOptionFamily } from '../../../option-families.js';

const fmt = (n: number | null, digits: number, suffix = '') =>
  n === null
    ? '—'
    : n.toLocaleString('zh-CN', {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      }) + suffix;
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function gexLevels(s: GexSummary) {
  return [
    {
      name: 'Call Wall',
      value: s.callWall,
      contracts: s.callWallContracts,
      color: '#2886bb',
      style: 'solid',
    },
    {
      name: 'Gamma Flip',
      value: s.flip,
      contracts: undefined,
      color: '#9364bc',
      style: 'dashed',
    },
    {
      name: 'Put Wall',
      value: s.putWall,
      contracts: s.putWallContracts,
      color: '#bd772b',
      style: 'dotted',
    },
  ] as const;
}

export const gexIndicator: IndicatorDefinition = {
  id: 'gex',
  type: 'main',
  name: 'GEX · 期权 Gamma 敞口',
  defaultVisible: false,
  contextKey: 'gex',
  description:
    '按期权持仓量估算标的变动 1% 时的 Gamma 敞口，Call 记正、Put 记负。上证 50（IH）、沪深 300（IF）、中证 1000（IM）分别使用 HO、IO、MO 期权。BTC、ETH 使用 Binance 期权公布的 Gamma，金额以 USDT 计。',
  parameters: [
    {
      key: 'scope',
      label: '到期范围',
      type: 'select',
      default: 'near',
      options: [
        { value: 'near', label: '最近到期' },
        { value: 'next', label: '第二个到期日' },
        { value: 'both', label: '最近两个到期日' },
      ],
    },
    {
      key: 'showPanel',
      label: '显示 GEX 面板',
      type: 'boolean',
      default: true,
    },
    {
      key: 'showProfile',
      label: 'K 线右侧显示敞口分布',
      type: 'boolean',
      default: true,
    },
    {
      key: 'showLevels',
      label: '显示关键价位',
      type: 'boolean',
      default: true,
    },
    {
      key: 'details',
      label: '显示分侧敞口与平值 Gamma',
      type: 'boolean',
      default: false,
    },
  ],
  render: () => [],
  renderOverlay(bars, params, duration, context) {
    const data = context?.gex;
    if (!data || !bars.length) return { drawings: [] };
    const family = indexOptionFamily(bars[0].symbol);
    const panel: IndicatorDashboard = {
      id: 'gex-summary',
      resizable: true,
      title: bars[0].symbol.startsWith('BINANCE.')
        ? 'GEX · Binance 期权'
        : family
          ? `GEX · ${family.option} 期权`
          : 'GEX · 期权',
      position: 'top-left',
      rows: [],
    };
    const dashboards = params.showPanel ? [panel] : [];
    if ('message' in data) {
      panel.note = data.message;
      return {
        drawings: [],
        dashboards,
        warnings: dashboards.length ? [] : [data.message],
      };
    }
    const s = data.snapshot,
      basis = s.future - s.spot;
    const net = s.call !== null && s.put !== null ? s.call + s.put : null;
    const gross = s.call !== null && s.put !== null ? s.call - s.put : null;
    const money = (v: number | null) =>
      fmt(v === null ? null : v / 1e8, 2, ' 亿');
    const crypto = s.currency === 'USDT';
    const month = (e: string) =>
      crypto || !family
        ? e.slice(0, 10)
        : family.option + e.slice(2, 4) + e.slice(5, 7);
    const tenor = s.expiries.map(month).join(' / ');
    const time = clock.format(s.asOf * 1000);
    const digits = family && !family.future ? 2 : 1;
    panel.gexSummary = {
      tenor,
      time,
      currency: s.currency,
      futureProduct: family?.future,
      net,
      gross,
      call: s.call,
      put: s.put,
      spot: s.spot,
      future: s.future,
      basis,
      callWall: s.callWall,
      putWall: s.putWall,
      callWallContracts: s.callWallContracts,
      putWallContracts: s.putWallContracts,
      flip: s.flip,
      atmIv: s.atmIv,
      skew: s.skew,
      atmGamma: s.atmGamma,
      atmContract: s.atmContract,
      covered: s.covered,
      contracts: s.contracts,
      expiries: s.expiries,
      showDetails: Boolean(params.details),
      digits,
    };
    const gexProfile =
      params.showProfile && Array.isArray(s.strikes) && s.strikes.length > 0
        ? {
            strikes: s.strikes,
            basis,
            callWall: s.callWall,
            putWall: s.putWall,
            flip: s.flip,
            currency: s.currency,
            futureProduct: family?.future,
          }
        : undefined;
    panel.rows = [
      { label: '到期', value: tenor },
      { label: '净 GEX', value: money(net), status: true },
      { label: '总绝对 GEX', value: money(gross) },
      { label: '平值隐波', value: fmt(s.atmIv, 2, '%') },
      { label: '25Δ 偏度（C−P）', value: fmt(s.skew, 2, ' pp') },
    ];
    if (params.details)
      panel.rows.push(
        {
          label: 'Call / Put（亿）',
          value: money(s.call) + ' / ' + money(s.put),
        },
        { label: '平值 Γ', value: fmt(s.atmGamma, 6) },
        { label: 'Γ 合约', value: s.atmContract?.replace('CFFEX.', '') ?? '—' },
        ...(family?.future
          ? [{ label: '期现基差', value: fmt(basis, 1, ' 点') }]
          : []),
      );
    const drawings: IndicatorDrawing[] = [];
    // The reference levels are known at the end of this minute only.
    let index = bars.length - 1;
    while (index >= 0 && bars[index].time >= s.asOf) index--;
    const hasAnchor =
      index >= 0 && s.asOf <= replayBarEnd(bars[index].time, duration);
    for (const { name, value, color, style, contracts } of gexLevels(
      panel.gexSummary,
    )) {
      const price = value === null ? null : value + basis;
      panel.rows.push({ label: name, value: fmt(price, digits) });
      if (contracts?.length)
        panel.rows.push({
          label: name + ' 合约',
          value: contracts
            .map((c) => c.symbol.replace('CFFEX.', ''))
            .join(' / '),
        });
      if (params.details && family?.future && value !== null)
        panel.rows.push({ label: name + ' 指数位', value: fmt(value, 1) });
      if (hasAnchor && params.showLevels && price !== null)
        drawings.push({
          id: name,
          kind: 'line',
          from: index,
          to: index + 1,
          extendRight: true,
          top: price,
          bottom: price,
          color,
          style,
          lineWidth: 2,
          text: name + ' ' + fmt(price, digits),
          clampLabel: true,
          rightEdgeLabel: true,
          align: 'above',
          size: 'small',
        });
    }
    panel.note = [
      time,
      '有效合约 ' + s.covered + '/' + s.contracts,
      crypto
        ? '按持仓估算 · 亿 USDT / 指数变动 1%'
        : '按持仓估算 · 亿元 / 指数变动 1%',
      ...(s.expiries.length > 1
        ? ['隐波与偏度取 ' + month(s.expiries[0])]
        : []),
      ...(s.covered === 0
        ? ['缺少有效期权行情或持仓量。']
        : s.covered < s.contracts
          ? ['敞口按覆盖合约估算。']
          : []),
    ].join(' · ');
    return {
      drawings,
      dashboards,
      ...(gexProfile ? { gexProfile } : {}),
    };
  },
};
