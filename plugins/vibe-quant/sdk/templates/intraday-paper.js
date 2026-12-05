/* global state, positions, lastOrders, enter, exit, triggerAgent */
/* eslint @typescript-eslint/no-unused-vars: ["error", { "varsIgnorePattern": "^(signalSymbol|symbols|onMarket)$" }] */
const signalSymbol = 'KQ.m@CFFEX.IM';
const index = 'SSE.000852';
const symbols = [index];

// 示例参数。指数点位用来决定方向，以下百分比作用于实际买入的期权权利金。
const breakout = 7000;
const hardStopPercent = 5;
const armTrailPercent = 10;
const trailPercent = 5;
const entryCutoff = 14 * 60 + 45;
const flattenAt = 14 * 60 + 50;

function shanghaiDay(seconds) {
  return Math.floor((seconds + 8 * 3600) / 86400);
}

// 仅在新的已收盘分钟线上判断。断流、缺失分钟和午休均打断连续确认。
function confirmedBreakout(market) {
  if (market.gap) state.closes = [];
  let updated = false;
  for (const bar of market.bars) {
    if (bar.symbol !== index || bar.duration !== 60 || !(bar.close > 0))
      continue;
    if (
      bar.time <= (state.lastMinute ?? 0) ||
      bar.time + 60 > market.receivedAt
    )
      continue;
    if (bar.time !== state.lastMinute + 60) state.closes = [];
    state.closes.push(bar.close);
    state.closes = state.closes.slice(-3);
    state.lastMinute = bar.time;
    updated = true;
  }
  if (!updated || market.receivedAt - (state.lastMinute + 60) > 15)
    return false;
  const [baseline, first, second] = state.closes;
  return baseline <= breakout && first > breakout && second > breakout;
}

function protect(position, risk, market, minute) {
  if (
    minute >= flattenAt ||
    shanghaiDay(position.entryTime) < shanghaiDay(market.receivedAt)
  ) {
    risk.exitReason ??= '日内清仓';
  }
  for (const q of market.quotes) {
    if (risk.exitReason) break;
    if (
      q.symbol !== position.symbol ||
      !(q.last > 0) ||
      q.time < position.entryTime
    )
      continue;
    risk.high = Math.max(risk.high, q.last);
    if (
      !risk.trailing &&
      risk.high * 100 >= position.entryPrice * (100 + armTrailPercent)
    ) {
      risk.trailing = true;
      triggerAgent(
        `${position.symbol} 已启动移动保护。请复核实时行情和本账户持仓，脚本继续管理离场。`,
      );
    }
    if (q.last * 100 <= position.entryPrice * (100 - hardStopPercent)) {
      risk.exitReason = '固定止损';
    } else if (
      risk.trailing &&
      q.last * 100 <= risk.high * (100 - trailPercent)
    ) {
      risk.exitReason = '移动止盈';
    }
  }

  if (!risk.exitReason) return;
  const rejected = lastOrders.find(
    (r) =>
      r.action.type === 'exit' &&
      r.action.entryId === position.entryId &&
      r.error,
  );
  if (rejected && !risk.reported) {
    risk.reported = true;
    triggerAgent(
      `${position.symbol} 的${risk.exitReason}委托被拒（${rejected.error}）。请检查仓位和报价，脚本将继续重试。`,
    );
  }
  if (market.receivedAt >= (risk.retryAt ?? 0)) {
    exit(position.entryId);
    risk.retryAt = market.receivedAt + 5;
  }
}

function onMarket(market) {
  const day = shanghaiDay(market.receivedAt);
  const minute = Math.floor(((market.receivedAt + 8 * 3600) % 86400) / 60);
  if (state.waitingEntry) {
    const rejected = lastOrders.find(
      (r) => r.action.type === 'enter' && r.error,
    );
    if (rejected)
      triggerAgent(
        `突破入场被拒（${rejected.error}）。请检查期权链和缓存报价，本次突破不再追单。`,
      );
    state.waitingEntry = false;
  }

  // 先保护实际仓位。拒单后保留离场意图，直到仓位从模拟账本消失。
  const held = {};
  for (const position of positions) {
    const risk = state.protection?.[position.entryId] ?? {
      high: position.entryPrice,
    };
    protect(position, risk, market, minute);
    held[position.entryId] = risk;
  }
  state.protection = held;

  const signal = confirmedBreakout(market);
  const entrySession =
    (minute >= 570 && minute < 690) || (minute >= 780 && minute < entryCutoff);
  if (
    signal &&
    entrySession &&
    positions.length === 0 &&
    state.attemptDay !== day
  ) {
    state.attemptDay = day;
    state.waitingEntry = true;
    enter('long', 1);
  }
}
