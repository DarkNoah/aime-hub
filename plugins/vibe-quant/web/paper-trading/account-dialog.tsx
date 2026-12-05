import { useState } from 'react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/plugin-ui';
import {
  defaultPaperSettings,
  type PaperAccountSettings,
  type PaperFeeRule,
} from '../../paper-trading';

function FeeField({ label, field }: { label: string; field: string }) {
  const [mode, setMode] = useState<PaperFeeRule['mode']>('fixed');
  return (
    <div className="grid gap-2">
      <Label htmlFor={field}>{label}</Label>
      <div className="grid grid-cols-2 gap-2">
        <Select
          name={field + 'Mode'}
          value={mode}
          onValueChange={(value) => setMode(value as PaperFeeRule['mode'])}
        >
          <SelectTrigger aria-label={label + '计费方式'}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="fixed">固定金额（元/笔）</SelectItem>
            <SelectItem value="percent">成交额比例（%）</SelectItem>
          </SelectContent>
        </Select>
        <Input
          id={field}
          name={field}
          type="number"
          required
          min="0"
          step={mode === 'fixed' ? '0.01' : 'any'}
          max={mode === 'percent' ? 100 : undefined}
          defaultValue="0"
        />
      </div>
    </div>
  );
}

export function AccountDialog({
  busy,
  onClose,
  onCreate,
}: {
  busy: boolean;
  onClose: () => void;
  onCreate: (name: string, settings: PaperAccountSettings) => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>创建模拟交易账户</DialogTitle>
          <DialogDescription>
            手动下单和账户内的策略共用资金与成交设置。
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            const form = new FormData(event.currentTarget);
            const fee = (field: string): PaperFeeRule => ({
              mode:
                form.get(field + 'Mode') === 'percent' ? 'percent' : 'fixed',
              value: Number(form.get(field)),
            });
            onCreate(String(form.get('name')).trim(), {
              initialCapital: Number(form.get('initialCapital')),
              entryFee: fee('entryFee'),
              exitFee: fee('exitFee'),
              slippageTicks: Number(form.get('slippageTicks')),
            });
          }}
        >
          <ScrollArea
            viewportProps={{ className: 'max-h-[calc(100dvh-14rem)]' }}
          >
            <fieldset disabled={busy} className="grid gap-4 p-1">
              <Label className="grid gap-2">
                账户名称
                <Input
                  name="name"
                  autoFocus
                  required
                  pattern=".*\S.*"
                  maxLength={80}
                  autoComplete="off"
                />
              </Label>
              <Label className="grid gap-2">
                初始资金（元）
                <Input
                  name="initialCapital"
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  defaultValue={defaultPaperSettings.initialCapital}
                />
              </Label>
              <FeeField label="入场手续费" field="entryFee" />
              <FeeField label="离场手续费" field="exitFee" />
              <Label className="grid gap-2">
                滑点（最小跳动数）
                <Input
                  name="slippageTicks"
                  type="number"
                  required
                  min="0"
                  step="1"
                  defaultValue={defaultPaperSettings.slippageTicks}
                />
              </Label>
              <p className="text-xs text-muted-foreground">
                每跳等于合约的最小价格变动。买入上调成交价，卖出下调成交价。
              </p>
            </fieldset>
          </ScrollArea>
          <DialogFooter className="mt-4">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? '创建中…' : '创建账户'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
