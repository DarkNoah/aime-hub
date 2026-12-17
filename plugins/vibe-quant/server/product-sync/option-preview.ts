import { createHash } from 'node:crypto';
import { ReadCache } from '../read-cache.js';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { Bar, Instrument } from '../../shared.js';
import { indexOptionSeries } from '../../option-families.js';
import { optionMode, type OptionPreview } from '../../option-selection.js';
import { monitorFillSettings } from '../../signal-types.js';
import type { MarketStore } from '../clickhouse.js';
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
  execution?: { time: number; quantity: number },
): Promise<SelectionPreview> {
  const contracts = await products.syncedOptions(userId, symbol, !mode);
  signal.throwIfAborted();
  if (!contracts.length || !mode) return { available: !!contracts.length };
  const underlying = indexOptionSeries(symbol)?.underlying ?? symbol;
  const before = Math.floor((execution?.time ?? Date.now() / 1000) / 60) * 60;
  const readMinutes = async (ticker: string, end: number, limit: number) =>
    (
      await market.bars('tqsdk', ticker, 60, {
        before: end,
        limit,
        rebuildTicks: false,
      })
    ).filter((bar) => bar.close > 0);
  const futures = await readMinutes(
    symbol,
    before,
    underlying === symbol ? previewMinutes : 1,
  );
  const latest = futures.at(-1);
  signal.throwIfAborted();
  if (execution && latest?.time !== before - 60)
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
  if (execution && spots.at(-1)?.time !== source.time)
    return { available: true, waitingFor: underlying };

  const bars: Bar[] = [];
  const prefix: PreviewInput['prefix'] = [];
  for (let offset = 0; offset < contracts.length; offset += 100) {
    signal.throwIfAborted();
    const symbols = contracts
      .slice(offset, offset + 100)
      .map((item) => item.symbol);
    const batch = await market.minuteSnapshot(
      'tqsdk',
      symbols,
      source.time,
      since,
    );
    signal.throwIfAborted();
    bars.push(
      ...batch.filter(
        (bar) => bar.volume > 0 || (execution && bar.time === source.time),
      ),
    );
    prefix.push(...(await optionVolumePrefix(market, 'tqsdk', symbols, since)));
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
    },
    signal,
  );
  return {
    available: true,
    asOf: source.time + 60,
    ...picked,
    ...(picked.rejections && { participationRate: participation_rate }),
  };
}
