import type {
  IndicatorDefinition,
  IndicatorDashboard,
  IndicatorDrawing,
} from '../types.js';
import { replayBarEnd } from '../../../replay-types.js';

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
export const gexIndicator: IndicatorDefinition = {
  id: 'gex',
  type: 'main',
  name: 'GEX · MO 期权',
  defaultVisible: false,
  contextKey: 'gex',
  description:
    '按 MO 持仓量估算 Gamma 敞口。Call 记正、Put 记负，单位为指数变动 1% 时的名义金额。墙位取各侧敞口最大行权价，按同分钟 IM − 指数基差映射。Flip 取固定持仓与隐波时最近的净敞口变号点。平值 IV 和 25Δ 偏度（Put − Call）取所选首个月份，使用零利率及平价隐含远期。',
  parameters: [
    {
      key: 'scope',
      label: '到期范围',
      type: 'select',
      default: 'near',
      options: [
        { value: 'near', label: '近月 MO' },
        { value: 'next', label: '次月 MO' },
        { value: 'both', label: '近月 + 次月 MO' },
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
      label: '显示行权价敞口分布',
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
    const panel: IndicatorDashboard = {
      id: 'gex-summary',
      resizable: true,
      title: 'GEX · MO 期权',
      position: 'top-right',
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
    const month = (e: string) => 'MO' + e.slice(2, 4) + e.slice(5, 7);
    const tenor = s.expiries.map(month).join(' / ');
    const time = clock.format(s.asOf * 1000);
    if (params.showProfile && Array.isArray(s.strikes))
      panel.gexProfile = { snapshot: s, time, tenor, net, basis };
    panel.rows = [
      { label: '到期', value: tenor },
      { label: '净 GEX', value: money(net), status: true },
      { label: '总绝对 GEX', value: money(gross) },
      { label: '平值隐波', value: fmt(s.atmIv, 2, '%') },
      { label: '25Δ 偏度', value: fmt(s.skew, 2, ' pp') },
    ];
    if (params.details)
      panel.rows.push(
        {
          label: 'Call / Put（亿）',
          value: money(s.call) + ' / ' + money(s.put),
        },
        { label: '平值 Γ', value: fmt(s.atmGamma, 6) },
        { label: 'Γ 合约', value: s.atmContract?.replace('CFFEX.', '') ?? '—' },
        { label: '期现基差', value: fmt(basis, 1, ' 点') },
      );
    const drawings: IndicatorDrawing[] = [];
    // The reference levels are known at the end of this minute only.
    let index = bars.length - 1;
    while (index >= 0 && bars[index].time >= s.asOf) index--;
    const hasAnchor =
      index >= 0 && s.asOf <= replayBarEnd(bars[index].time, duration);
    for (const [name, value, color, style] of [
      ['Call Wall', s.callWall, '#2886bb', 'solid'],
      ['Gamma Flip', s.flip, '#9364bc', 'dashed'],
      ['Put Wall', s.putWall, '#bd772b', 'dotted'],
    ] as const) {
      const price = value === null ? null : value + basis;
      panel.rows.push({ label: name, value: fmt(price, 1) });
      if (params.details && value !== null)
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
          text: name + ' ' + fmt(price, 1),
          clampLabel: true,
          rightEdgeLabel: true,
          align: 'above',
          size: 'small',
        });
    }
    panel.note = [
      time,
      '有效合约 ' + s.covered + '/' + s.contracts,
      '按持仓估算 · 亿元 / 指数变动 1%',
      ...(s.expiries.length > 1
        ? ['隐波与偏度取 ' + month(s.expiries[0])]
        : []),
      ...(s.covered === 0
        ? ['缺少有效期权报价或持仓量，请检查 MO 品种同步。']
        : s.covered < s.contracts
          ? ['敞口按覆盖合约估算。']
          : []),
    ].join(' · ');
    return { drawings, dashboards };
  },
};
