import { useState } from 'react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@app/plugin-ui';
import { optionModeName } from '../../option-selection';
import { optionContractTargets } from '../../option-families';
import {
  isPerpetual,
  paperFutureProduct,
  paperTradable,
} from '../../paper-trading';
import type { Engine, Instrument } from '../../shared';
import { MarketOptionPreview } from '../components/market-option-preview';
import type { PaperOrderTarget } from './order-ticket';

export function PaperContractChoices({
  pluginId,
  target,
  item,
  pairs,
  engine,
  busy,
  onChange,
}: {
  pluginId: string;
  target: PaperOrderTarget;
  item?: Instrument;
  pairs: Instrument[];
  engine?: Engine;
  busy: boolean;
  onChange: (target: PaperOrderTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  const { symbol } = target;
  const spot = symbol.replace(/-PERP$/, '');
  if (spot.startsWith('BINANCE.')) {
    return (
      <div
        role="group"
        aria-label="交易合约"
        className="flex flex-wrap gap-2 empty:hidden"
      >
        {[spot + '-PERP', spot].map((code) => {
          if (
            !pairs.some((pair) => pair.symbol === code && paperTradable(pair))
          )
            return null;
          return (
            <Button
              key={code}
              size="sm"
              variant={code === symbol ? 'secondary' : 'outline'}
              aria-pressed={code === symbol}
              disabled={busy}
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
    item?.expired ||
    item?.historyOnly
  )
    return null;
  return (
    <div role="group" aria-label="交易合约" className="flex flex-wrap gap-2">
      <Button
        size="sm"
        variant={source === symbol ? 'secondary' : 'outline'}
        aria-pressed={source === symbol}
        disabled={busy}
        onClick={() => onChange({ symbol: source })}
      >
        {product.split('.')[1]} 期货交易
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <Button size="sm" variant="outline" disabled={busy}>
            智能选约
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>智能选约</DialogTitle>
            <DialogDescription>
              {source} · {optionModeName}
            </DialogDescription>
          </DialogHeader>
          {open && (
            <MarketOptionPreview
              pluginId={pluginId}
              source={source}
              disabled={busy}
              onSelectContract={(next) => {
                setOpen(false);
                onChange({ symbol: next, optionSource: source });
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
