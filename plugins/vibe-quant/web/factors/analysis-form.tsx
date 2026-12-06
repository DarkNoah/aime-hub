import { useId, useState } from 'react';
import {
  Badge,
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@app/plugin-ui';
import { X } from 'lucide-react';
import {
  factorMarket,
  factorMarkets,
  factorPeriods,
  type FactorMarket,
  type FactorAnalysisInput,
} from '../../factor-types';
import { InstrumentInput } from '../components/instrument-input';

export function AnalysisForm({
  value,
  missing,
  onChange,
  pluginId,
  disabled,
}: {
  value: FactorAnalysisInput;
  missing: string[];
  onChange: (value: FactorAnalysisInput) => void;
  pluginId: string;
  disabled: boolean;
}) {
  const market = value.market ?? factorMarket(value.symbols[0]);
  const crypto = market !== 'futures';
  const duration = value.duration ?? 86400;
  const [symbol, setSymbol] = useState('');
  const [batch, setBatch] = useState(false);
  const [batchText, setBatchText] = useState('');
  const inputId = useId();
  const update = <K extends keyof FactorAnalysisInput>(
    key: K,
    next: FactorAnalysisInput[K],
  ) => onChange({ ...value, [key]: next });
  const add = (next: string) => {
    const text = next.trim();
    if (text && !value.symbols.includes(text))
      update('symbols', [...value.symbols, text]);
    setSymbol('');
  };
  return (
    <fieldset disabled={disabled} className="space-y-4">
      <legend className="mb-3 text-sm font-semibold">
        分析设置{' '}
        <Badge variant="outline" className="ml-2">
          {market === 'perpetual' ? 'UTC' : '北京时间'} ·{' '}
          {crypto ? '全年交易' : '交易日历'}
        </Badge>
      </legend>
      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-2">
          <Label className="text-xs">市场</Label>
          <Select
            disabled={disabled}
            value={market}
            onValueChange={(v) => {
              if (v === market) return;
              setSymbol('');
              setBatchText('');
              onChange({ ...value, market: v as FactorMarket, symbols: [] });
            }}
          >
            <SelectTrigger className="w-full" aria-label="分析市场">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(factorMarkets).map(([key, label]) => (
                <SelectItem key={key} value={key}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-2">
          <Label className="text-xs">K 线周期</Label>
          <Select
            disabled={disabled}
            value={String(duration)}
            onValueChange={(v) => update('duration', Number(v))}
          >
            <SelectTrigger className="w-full" aria-label="K 线周期">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {factorPeriods.map(([seconds, label]) => (
                <SelectItem key={seconds} value={String(seconds)}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {missing.length > 0 && (
        <p role="alert" className="text-xs text-destructive">
          当前市场或周期缺少必要字段：{missing.join('、')}
        </p>
      )}
      {value.symbols.some((s) => factorMarket(s) !== market) && (
        <p role="alert" className="text-xs text-destructive">
          请只添加{factorMarkets[market]}标的。
        </p>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Label className="grid gap-2 text-xs">
          开始日期
          <Input
            type="date"
            value={value.start}
            onChange={(e) => update('start', e.target.value)}
          />
        </Label>
        <Label className="grid gap-2 text-xs">
          结束日期
          <Input
            type="date"
            value={value.end}
            onChange={(e) => update('end', e.target.value)}
          />
        </Label>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <Label className="grid gap-2 text-xs">
          调仓间隔（根）
          <Input
            type="number"
            min={1}
            max={60}
            value={value.holding_days}
            onChange={(e) => update('holding_days', Number(e.target.value))}
            aria-label="调仓间隔（K 线根数）"
          />
        </Label>
        <Label className="grid gap-2 text-xs">
          分组数
          <Input
            type="number"
            min={2}
            max={10}
            value={value.groups}
            onChange={(e) => update('groups', Number(e.target.value))}
          />
        </Label>
        <div className="grid gap-2">
          <Label className="text-xs">因子方向</Label>
          <Select
            disabled={disabled}
            value={String(value.direction)}
            onValueChange={(v) => update('direction', Number(v) as 1 | -1)}
          >
            <SelectTrigger className="w-full" aria-label="因子方向">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="1">正向</SelectItem>
              <SelectItem value="-1">反向</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor={inputId} className="text-xs">
            标的池 · {value.symbols.length} 个
          </Label>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setBatchText(value.symbols.join('\n'));
              setBatch(!batch);
            }}
          >
            {batch ? '搜索添加' : '批量输入'}
          </Button>
        </div>
        {batch ? (
          <Textarea
            id={inputId}
            aria-label="批量合约代码"
            value={batchText}
            rows={4}
            placeholder={
              crypto
                ? '每行一个完整代码，例如 BINANCE.BTCUSDT' +
                  (market === 'perpetual' ? '-PERP' : '')
                : '每行一个完整代码，例如 KQ.m@SHFE.rb'
            }
            onChange={(e) => {
              setBatchText(e.target.value);
              update('symbols', [
                ...new Set(e.target.value.split(/[\s,，]+/).filter(Boolean)),
              ]);
            }}
          />
        ) : (
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <InstrumentInput
                pluginId={pluginId}
                futuresOnly={!crypto}
                cryptoMarket={market === 'futures' ? undefined : market}
                includeContinuous
                label={'添加' + factorMarkets[market]}
                value={symbol}
                onChange={setSymbol}
                onSelect={(item) => add(item.symbol)}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              className="mt-6"
              disabled={!symbol.trim() || value.symbols.length >= 50}
              onClick={() => add(symbol)}
            >
              添加
            </Button>
          </div>
        )}
        {!batch && (
          <div className="flex flex-wrap gap-1.5">
            {value.symbols.map((item) => (
              <Badge
                key={item}
                variant="secondary"
                className="max-w-full gap-1 font-mono text-xs"
              >
                <span className="truncate">{item}</span>
                <button
                  type="button"
                  aria-label={`移除 ${item}`}
                  className="rounded-sm p-0.5 hover:bg-muted focus-visible:outline-2"
                  onClick={() =>
                    update(
                      'symbols',
                      value.symbols.filter((s) => s !== item),
                    )
                  }
                >
                  <X className="size-3" />
                </button>
              </Badge>
            ))}
          </div>
        )}
        <p className="text-xs leading-5 text-muted-foreground">
          选择同一市场至少 3
          个标的，数量不少于分组数。切换市场会清空标的池。仅使用已采集的 K
          线，最多 25 万根。
          {crypto && '加密货币专属因子按需读取币安公开数据。'}
        </p>
      </div>
    </fieldset>
  );
}
