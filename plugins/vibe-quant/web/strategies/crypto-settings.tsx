import { Input, Label } from '@app/plugin-ui';
import {
  cryptoSettings,
  type CryptoStrategySettings,
} from '../../strategy-types';
import { isPerpetual } from '../../shared';

export function CryptoSettingsFields({
  symbol,
  value,
  onChange,
}: {
  symbol: string;
  value?: CryptoStrategySettings;
  onChange: (settings: CryptoStrategySettings) => void;
}) {
  const resolved = cryptoSettings(symbol, value);
  function field(
    key: keyof CryptoStrategySettings,
    label: string,
    step: string,
  ) {
    return (
      <Label className="grid gap-2 text-xs">
        {label}
        <Input
          type="number"
          required
          min={key === 'leverage' ? 1 : 0}
          max={key === 'leverage' ? 125 : 1}
          step={step}
          value={Number.isFinite(resolved[key]) ? resolved[key] : ''}
          onChange={(e) =>
            onChange({ ...value, [key]: e.target.valueAsNumber })
          }
        />
      </Label>
    );
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {field('fee_rate', '单边成交费率（0.001 = 0.1%）', 'any')}
      {isPerpetual(symbol) && (
        <>
          {field('leverage', '默认逐仓杠杆（倍）', '1')}
          {field('maintenance_rate', '模拟维持保证金率（0.005 = 0.5%）', 'any')}
        </>
      )}
    </div>
  );
}
