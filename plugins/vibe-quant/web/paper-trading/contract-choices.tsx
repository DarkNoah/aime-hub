import { Button } from '@app/plugin-ui';
import { optionContractTargets } from '../../option-families';
import {
  isPerpetual,
  paperFutureProduct,
  paperTradable,
} from '../../paper-trading';
import { NEAR_PREFIX, type Engine, type Instrument } from '../../shared';
import { MarketOptionPreview } from '../components/market-option-preview';
import type { PaperOrderTarget } from './order-ticket';

export function PaperContractChoices({
  pluginId,
  target,
  item,
  pairs,
  loadingPairs,
  engine,
  busy,
  onChange,
}: {
  pluginId: string;
  target: PaperOrderTarget;
  item?: Instrument;
  pairs: Instrument[];
  loadingPairs: boolean;
  engine?: Engine;
  busy: boolean;
  onChange: (target: PaperOrderTarget) => void;
}) {
  const { symbol } = target;
  const spot = symbol.replace(/-PERP$/, '');
  if (spot.startsWith('BINANCE.')) {
    return (
      <div
        role="group"
        aria-label="交易合约"
        aria-busy={loadingPairs}
        className="flex flex-wrap gap-1 empty:hidden"
      >
        {[spot + '-PERP', spot].map((code) => {
          const available = pairs.some(
            (pair) => pair.symbol === code && paperTradable(pair),
          );
          if (!loadingPairs && !available) return null;
          return (
            <Button
              key={code}
              size="sm"
              variant={code === symbol ? 'secondary' : 'outline'}
              aria-pressed={code === symbol}
              disabled={busy || !available}
              onClick={() => onChange({ symbol: code })}
            >
              {isPerpetual(code) ? '永续合约' : '现货交易'}
            </Button>
          );
        })}
      </div>
    );
  }
  const related = optionContractTargets(symbol);
  const source =
    target.optionSource ?? related?.future ?? related?.underlying ?? symbol;
  const product = paperFutureProduct(source);
  if (
    engine !== 'tqsdk' ||
    !product ||
    source.startsWith('KQ.') ||
    source.startsWith(NEAR_PREFIX) ||
    item?.expired ||
    item?.historyOnly
  )
    return null;
  return (
    <div
      role="group"
      aria-label="交易合约"
      className="flex min-w-0 flex-wrap items-center gap-1"
    >
      <Button
        size="sm"
        variant={source === symbol ? 'secondary' : 'outline'}
        aria-pressed={source === symbol}
        disabled={busy}
        onClick={() => onChange({ symbol: source })}
      >
        {product.split('.')[1]} 期货交易
      </Button>
      <MarketOptionPreview
        pluginId={pluginId}
        source={source}
        selectedSymbol={symbol}
        disabled={busy}
        onSelectContract={(next) =>
          onChange({ symbol: next, optionSource: source })
        }
      />
    </div>
  );
}
