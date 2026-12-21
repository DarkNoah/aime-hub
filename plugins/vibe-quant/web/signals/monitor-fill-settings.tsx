import { useState } from 'react';
import { Input, Label } from '@app/plugin-ui';
import {
  monitorFillSettings,
  usesVolumeParticipation,
  type MonitorFillSettings,
} from '../../signal-types';

export function useMonitorFillFields(
  config: Parameters<typeof monitorFillSettings>[0],
) {
  const current = monitorFillSettings(config);
  const showParticipation = usesVolumeParticipation(config);
  const [draft, setDraft] = useState<
    Partial<Record<keyof MonitorFillSettings, string>>
  >({});
  const rate = draft.participation_rate ?? String(current.participation_rate);
  const slip = draft.slippage_ticks ?? String(current.slippage_ticks);
  const settings = {
    participation_rate: showParticipation ? Number(rate) : 1,
    slippage_ticks: Number(slip),
  };
  const invalidRate =
    showParticipation &&
    !(settings.participation_rate > 0 && settings.participation_rate <= 1);
  const invalidSlip =
    !slip.trim() ||
    !Number.isFinite(settings.slippage_ticks) ||
    settings.slippage_ticks < 0;
  return {
    rate,
    slip,
    settings,
    showParticipation,
    optionExecution: !!config.option_execution,
    invalidRate,
    invalidSlip,
    changed:
      settings.participation_rate !== current.participation_rate ||
      settings.slippage_ticks !== current.slippage_ticks,
    setField: (key: keyof MonitorFillSettings, value: string) =>
      setDraft((previous) => ({ ...previous, [key]: value })),
  };
}

export function MonitorFillFields({
  fields,
  disabled,
}: {
  fields: ReturnType<typeof useMonitorFillFields>;
  disabled: boolean;
}) {
  return (
    <fieldset disabled={disabled} className="space-y-3 rounded-lg border p-3.5">
      <legend className="px-1 text-sm font-medium">模拟成交设置</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.showParticipation && (
          <Label className="grid gap-2">
            成交量参与率
            <Input
              type="number"
              min="0"
              max="1"
              step="any"
              required
              value={fields.rate}
              aria-invalid={fields.invalidRate}
              onChange={(e) =>
                fields.setField('participation_rate', e.target.value)
              }
            />
          </Label>
        )}
        <Label className="grid gap-2">
          滑点（最小跳动数）
          <Input
            type="number"
            min="0"
            step="any"
            required
            value={fields.slip}
            aria-invalid={fields.invalidSlip}
            onChange={(e) => fields.setField('slippage_ticks', e.target.value)}
          />
        </Label>
      </div>
      {fields.showParticipation && (
        <p className="text-xs text-muted-foreground">
          {fields.optionExecution
            ? '参与率为 0.1 时，买入 1 手需选约分钟至少成交 10 手。实时缺数时可用前一分钟选约，按最新报价加滑点成交。历史计算还会检查下一分钟的成交量。'
            : '0.1 表示每根 K 线最多使用 10% 的成交量。'}
        </p>
      )}
      {fields.invalidRate && (
        <p role="alert" className="text-xs text-destructive">
          参与率须大于 0 且不超过 1。
        </p>
      )}
      {fields.invalidSlip && (
        <p role="alert" className="text-xs text-destructive">
          滑点须为大于或等于 0 的数值。
        </p>
      )}
    </fieldset>
  );
}
