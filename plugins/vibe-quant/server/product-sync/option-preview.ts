import { createHash } from 'node:crypto';
import { ReadCache } from '../read-cache.js';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { Bar, Instrument } from '../../shared.js';
import { indexOptionSeries } from '../../option-families.js';
import { optionMode, type OptionPreview } from '../../option-selection.js';
import { monitorFillSettings } from '../../signal-types.js';
import type { MarketStore } from '../clickhouse.js';
import type { StrategyFeed } from '../sdk/feed.js';
import { optionVolumePrefix } from '../strategies/option-chain.js';
import type { ProductSyncStore } from './store.js';

export interface SelectionPreview extends OptionPreview {
  rejections?: Partial<Record<'call' | 'put', Record<string, number>>>;
  participationRate?: number;
}
type Picks = Pick<
  SelectionPreview,
  'call' | 'put' | 'fallback' | 'waitingForTrade' | 'rejections'
>;
const previewMinutes = 5;
interface PreviewInput {
  source: Bar;
  spots: Bar[];
  contracts: Instrument[];
  bars: Bar[];
  prefix: Awaited<ReturnType<typeof optionVolumePrefix>>;
  participationRate: number;
  mode: typeof optionMode;
  executionQuantity?: number;
  executionEnd?: number;
}

export function createPreviewCalculator(
  root: string,
  prepare: (signal: AbortSignal) => Promise<string>,
) {
  const results = new ReadCache<Picks>(60_000, 128);
  let interpreter: Promise<string> | undefined;
  return async (input: PreviewInput, signal: AbortSignal): Promise<Picks> => {
    signal.throwIfAborted();
    interpreter ??= prepare(AbortSignal.timeout(20 * 60_000)).catch((error) => {
      interpreter = undefined;
      throw error;
    });
    const python = await interpreter;
    signal.throwIfAborted();
    // The input contains the authorised chain, prices and cumulative volumes.
    // Late candles or selection changes therefore produce a different result key.
    const body = JSON.stringify(input);
    const key = createHash('sha256').update(body).digest('base64');
    return results.read(
      key,
      () =>
        new Promise<Picks>((resolve, reject) => {
          const child = execFile(
            python,
            ['-B', join(root, 'worker/option_preview.py'), join(root, 'sdk')],
            { timeout: 10000, maxBuffer: 64 * 1024 },
            (error, stdout) => {
              if (error) return reject(error);
              try {
                resolve(JSON.parse(stdout));
              } catch (cause) {
                reject(cause);
              }
            },
          );
          child.stdin!.on('error', reject);
          child.stdin!.end(body);
        }),
    );
  };
}

export async function readOptionPreview(
  products: Pick<ProductSyncStore, 'syncedOptions'>,
  market: Pick<
    MarketStore,
    'bars' | 'rows' | 'table' | 'minuteSnapshot' | 'localMinutes'
  >,
  calculate: ReturnType<typeof createPreviewCalculator>,
  userId: string,
  symbol: string,
  mode: typeof optionMode | undefined,
  signal: AbortSignal,
  execution?: {
    time: number;
    quantity: number;
    feed?: Pick<StrategyFeed, 'closedMinutes'>;
  },
): Promise<SelectionPreview> {
  const contracts = await products.syncedOptions(userId, symbol, !mode);
  signal.throwIfAborted();
  if (!contracts.length || !mode) return { available: !!contracts.length };
  const underlying = indexOptionSeries(symbol)?.underlying ?? symbol;
  const before = Math.floor((execution?.time ?? Date.now() / 1000) / 60) * 60;
  // As in the monitor, a confirmed collector row can precede its archive write.
  const live =
    execution?.feed?.closedMinutes(
      new Set([symbol, underlying, ...contracts.map((item) => item.symbol)]),
      before - 120,
      before,
    ) ?? [];
  const mergeMinutes = (saved: Bar[], symbols: Set<string>, end: number) => {
    if (!live.length) return saved;
    const merged = new Map(
      saved.map((bar) => [`${bar.symbol}:${bar.time}`, bar]),
    );
    for (const bar of live)
      if (symbols.has(bar.symbol) && bar.time < end)
        merged.set(`${bar.symbol}:${bar.time}`, bar);
    return [...merged.values()].sort((a, b) => a.time - b.time);
  };
  const readMinutes = async (ticker: string, end: number, limit: number) => {
    const saved = await market.bars('tqsdk', ticker, 60, {
      before: end,
      limit,
      rebuildTicks: false,
    });
    return mergeMinutes(saved, new Set([ticker]), end).filter(
      (bar) => bar.close > 0,
    );
  };
  const futures = await readMinutes(
    symbol,
    before,
    underlying === symbol ? previewMinutes : 1,
  );
  const latest = futures.at(-1);
  signal.throwIfAborted();
  const missingSource = execution && latest?.time !== before - 60;
  if (missingSource && latest?.time !== before - 120)
    return { available: true, waitingFor: symbol };
  const spotBars =
    underlying === symbol
      ? futures
      : await readMinutes(
          underlying,
          latest ? latest.time + 1 : before,
          previewMinutes,
        );
  const source = latest ?? spotBars.at(-1);
  if (!source) return { available: true, waitingFor: underlying };
  const since = source.time - (previewMinutes - 1) * 60;
  const spots = spotBars.filter((bar) => bar.time >= since);
  const missingSpot = execution && spots.at(-1)?.time !== source.time;
  if (missingSpot && spots.at(-1)?.time !== before - 120)
    return { available: true, waitingFor: underlying };

  const bars: Bar[] = [];
  const prefix: PreviewInput['prefix'] = [];
  for (let offset = 0; offset < contracts.length; offset += 100) {
    signal.throwIfAborted();
    const symbols = contracts
      .slice(offset, offset + 100)
      .map((item) => item.symbol);
    const [batch, volumes] = await Promise.all([
      market.minuteSnapshot('tqsdk', symbols, source.time, since),
      optionVolumePrefix(market, 'tqsdk', symbols, since),
    ]);
    signal.throwIfAborted();
    bars.push(
      ...mergeMinutes(batch, new Set(symbols), source.time + 60).filter(
        (bar) => bar.volume > 0 || (execution && bar.time >= source.time - 60),
      ),
    );
    prefix.push(...volumes);
  }
  const { participation_rate } = monitorFillSettings({
    symbol,
    execution_model: 'actual_contract',
    option_execution: { mode },
  });
  const picked = await calculate(
    {
      source,
      spots,
      contracts,
      bars,
      prefix,
      participationRate: participation_rate,
      mode,
      executionQuantity: execution?.quantity,
      executionEnd: execution ? before : undefined,
    },
    signal,
  );
  return {
    available: true,
    asOf: source.time + 60,
    ...((missingSource || missingSpot) &&
      (!picked.call || !picked.put) && {
        waitingFor: missingSource ? symbol : underlying,
      }),
    ...picked,
    ...(picked.rejections && { participationRate: participation_rate }),
  };
}
