import timers from 'node:timers/promises';
import type { PaperSide } from '../../paper-trading.js';
import type { SelectionPreview } from '../product-sync/option-preview.js';
import { TradeError } from './orders.js';

const retryMs = 3_000;
const timeoutMs = 30_000;

export class WebhookOptionError extends TradeError {
  constructor(
    readonly reason: string,
    readonly detail: string,
    readonly rejections?: Record<string, number>,
    code = 'WEBHOOK_OPTION_UNAVAILABLE',
  ) {
    super(code);
  }

  response() {
    return {
      code: this.message,
      reason: this.reason,
      message: `等待期权行情 ${timeoutMs / 1000} 秒后仍无法开仓。${this.detail}`,
      rejections: this.rejections,
    };
  }
}

export function selectedOption(
  picked: SelectionPreview,
  source: string,
  direction: PaperSide,
  quantity: number,
  time: number,
) {
  const key = direction === 'long' ? 'call' : 'put';
  const symbol = picked[key];
  if (symbol) return symbol;
  const side = key === 'call' ? '看涨' : '看跌';
  if (!picked.available)
    throw new WebhookOptionError(
      'NO_SYNCED_OPTIONS',
      `当前用户未同步与 ${source} 匹配的有效期权。`,
    );

  const minute = Math.floor(time / 60) * 60 - 60;
  const stamp = new Date((minute + 8 * 3600) * 1000)
    .toISOString()
    .slice(11, 16);
  if (picked.waitingFor)
    throw new WebhookOptionError(
      picked.waitingFor === source
        ? 'FUTURE_MINUTE_MISSING'
        : 'UNDERLYING_MINUTE_MISSING',
      `缺少 ${picked.waitingFor} 北京时间 ${stamp} 的有效分钟线。`,
    );
  const counts = picked.rejections?.[key] ?? {};
  const reasons = Object.keys(counts);
  if (!reasons.length)
    throw new WebhookOptionError(
      'NO_VALID_CONTRACTS',
      `${source} 已同步的期权中没有有效的${side}合约。`,
    );

  const rate = picked.participationRate;
  const labels: Record<string, string> = {
    OPTION_MINUTE_MISSING: '缺少期权分钟线',
    NO_TRADES: '该分钟无成交',
    INVALID_PREMIUM: '权利金无效',
    DAY_VOLUME_MISSING: '缺少当日累计成交量',
    UNDERLYING_MINUTE_MISSING: '缺少同分钟标的价格',
    INSUFFICIENT_VOLUME: rate
      ? `成交量不足（参与率 ${rate * 100}%，开仓 ${quantity} 手要求单份合约该分钟至少成交 ${Math.ceil(quantity / rate)} 手）`
      : '成交量不足',
    BELOW_INTRINSIC: '权利金低于内在价值',
  };
  const detail = reasons
    .map((reason) => `${counts[reason]} 份${labels[reason] ?? reason}`)
    .join('，');
  throw new WebhookOptionError(
    reasons.length === 1 ? reasons[0] : 'MULTIPLE_FILTERS',
    `${source} 北京时间 ${stamp} 的${side}期权均未通过筛选，${detail}。`,
    counts,
  );
}

// Only race read-only market work. A timed-out read must never resume into an order write.
export async function readOptionMarket<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
) {
  signal.throwIfAborted();
  let abort: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([read(), stopped]);
  } catch (error) {
    // A single ClickHouse request can time out before the overall market deadline.
    if (
      !signal.aborted &&
      error instanceof Error &&
      error.name === 'TimeoutError'
    )
      throw new WebhookOptionError('MARKET_DATA_TIMEOUT', '查询期权行情超时。');
    throw error;
  } finally {
    signal.removeEventListener('abort', abort!);
  }
}

export async function waitForWebhookOption<T>(
  request: AbortSignal,
  attempt: (signal: AbortSignal) => Promise<T>,
) {
  const deadline = Date.now() + timeoutMs;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const signal = AbortSignal.any([request, timeout.signal]);
  let last: WebhookOptionError | undefined;
  try {
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const next = Date.now() + retryMs;
      try {
        return await attempt(signal);
      } catch (error) {
        if (!(error instanceof WebhookOptionError)) throw error;
        last = error;
      }
      // Each attempt has finished its transaction and released the account lock.
      const remaining = Math.min(next, deadline) - Date.now();
      if (remaining > 0)
        await timers.setTimeout(remaining, undefined, { signal: request });
    }
  } catch (error) {
    request.throwIfAborted();
    if (!timeout.signal.aborted || error !== timeout.signal.reason) throw error;
  } finally {
    clearTimeout(timer);
  }
  throw (
    last ?? new WebhookOptionError('MARKET_DATA_TIMEOUT', '查询期权行情超时。')
  );
}
