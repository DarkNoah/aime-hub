import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { Bar, Instrument } from '../../shared.js';
import { indexOptionSeries } from '../../option-families.js';
import { optionMode, type OptionPreview } from '../../option-selection.js';
import { monitorFillSettings } from '../../signal-types.js';
import type { MarketStore } from '../clickhouse.js';
import { optionVolumePrefix } from '../strategies/option-chain.js';
import type { ProductSyncStore } from './store.js';

type Picks = Pick<OptionPreview, 'call' | 'put'>;
interface PreviewInput {
  source: Bar;
  spot: Bar;
  contracts: Instrument[];
  bars: Bar[];
  prefix: Awaited<ReturnType<typeof optionVolumePrefix>>;
  participationRate: number;
  mode: typeof optionMode;
}

export function createPreviewCalculator(
  root: string,
  prepare: (signal: AbortSignal) => Promise<string>,
) {
  let interpreter: Promise<string> | undefined;
  return async (input: PreviewInput, signal: AbortSignal): Promise<Picks> => {
    signal.throwIfAborted();
    interpreter ??= prepare(AbortSignal.timeout(20 * 60_000)).catch((error) => {
      interpreter = undefined;
      throw error;
    });
    const python = await interpreter;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = execFile(
        python,
        ['-B', join(root, 'worker/option_preview.py'), join(root, 'sdk')],
        { signal, timeout: 10000, maxBuffer: 64 * 1024 },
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
      child.stdin!.end(JSON.stringify(input));
    });
  };
}

export async function readOptionPreview(
  products: Pick<ProductSyncStore, 'syncedOptions'>,
  market: Pick<MarketStore, 'bars' | 'rows' | 'table'>,
  calculate: ReturnType<typeof createPreviewCalculator>,
  userId: string,
  symbol: string,
  mode: typeof optionMode | undefined,
  signal: AbortSignal,
): Promise<OptionPreview> {
  const contracts = await products.syncedOptions(userId, symbol, !mode);
  if (!contracts.length || !mode) return { available: !!contracts.length };
  const [source] = await market.bars('tqsdk', symbol, 60, {
    before: Math.floor(Date.now() / 60000) * 60,
    limit: 1,
    rebuildTicks: false,
  });
  if (!source) return { available: true, waitingFor: symbol };
  const result = {
    available: true,
    asOf: source.time + 60,
    call: null,
    put: null,
  };
  const underlying = indexOptionSeries(symbol)?.underlying ?? symbol;
  const spot =
    underlying === symbol
      ? source
      : (
          await market.bars('tqsdk', underlying, 60, {
            before: source.time + 1,
            after: source.time - 1,
            limit: 1,
            rebuildTicks: false,
          })
        )[0];
  if (!spot || spot.close <= 0) return { ...result, waitingFor: underlying };

  const bars: Bar[] = [];
  const prefix: PreviewInput['prefix'] = [];
  for (let offset = 0; offset < contracts.length; offset += 100) {
    signal.throwIfAborted();
    const symbols = contracts
      .slice(offset, offset + 100)
      .map((item) => item.symbol);
    const batch = await market.rows<Bar>(
      `SELECT symbol, duration, toFloat64(time) AS time, open, high, low, close, volume
       FROM ${market.table('bars')} FINAL WHERE engine='tqsdk' AND duration=60 AND time={minute:UInt64}
       AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)'))) AND volume > 0`,
      { minute: String(source.time), symbols: JSON.stringify(symbols) },
    );
    if (!batch.length) continue;
    bars.push(...batch);
    prefix.push(
      ...(await optionVolumePrefix(
        market,
        'tqsdk',
        batch.map((row) => row.symbol),
        source.time,
      )),
    );
  }
  if (!bars.length) return result;
  const { participation_rate } = monitorFillSettings({
    symbol,
    execution_model: 'actual_contract',
    option_execution: { mode },
  });
  return {
    ...result,
    ...(await calculate(
      {
        source,
        spot,
        contracts,
        bars,
        prefix,
        participationRate: participation_rate,
        mode,
      },
      signal,
    )),
  };
}
