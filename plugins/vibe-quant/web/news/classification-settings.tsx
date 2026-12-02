import { useId, useState, type FormEvent } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  ModelSelector,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@app/plugin-ui';
import { toast } from 'sonner';
import {
  newsImpactCriteria,
  newsImpactThresholds,
  defaultNewsImpactThreshold,
  type NewsClassificationSettings,
  type NewsImpactThreshold,
} from '../../news-types';

export function ClassificationSettings({
  pluginId,
  settings,
  onSave,
  onClose,
}: {
  pluginId: string;
  settings: NewsClassificationSettings;
  onSave(settings: NewsClassificationSettings): void;
  onClose(): void;
}) {
  const id = useId();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [model, setModel] = useState(settings.model);
  const [impactThreshold, setImpactThreshold] = useState(
    settings.impactThreshold ?? defaultNewsImpactThreshold,
  );
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await pluginRequest<NewsClassificationSettings>(
        pluginId,
        '/news/classification',
        {
          method: 'PUT',
          body: JSON.stringify({ enabled, model, impactThreshold }),
        },
      );
      onSave(result);
      toast.success('正文分类配置已保存');
      onClose();
    } catch (error) {
      toast.error(
        error instanceof Error && error.message === 'MODEL_UNAVAILABLE'
          ? '分类模型不可用，请选择已启用的语言模型。'
          : '正文分类配置保存失败，请重试。',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>正文分类设置</DialogTitle>
          <DialogDescription>
            正文达到门槛后，才分析标的、多空、强度和时长。其余资讯标记为「不相关」。
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-5" onSubmit={submit}>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={id + '-enabled'}>启用正文分类</Label>
            <Switch
              id={id + '-enabled'}
              checked={enabled}
              disabled={busy}
              onCheckedChange={setEnabled}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={id + '-model'}>分类模型</Label>
            <ModelSelector
              id={id + '-model'}
              label="选择分类模型"
              noneLabel="选择语言模型"
              value={model}
              onValueChange={setModel}
              textOnly
              allowNone={false}
              disabled={busy}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={id + '-threshold'}>事件影响门槛</Label>
            <Select
              value={impactThreshold}
              onValueChange={(value) =>
                setImpactThreshold(value as NewsImpactThreshold)
              }
              disabled={busy}
            >
              <SelectTrigger
                id={id + '-threshold'}
                aria-describedby={id + '-criterion'}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {newsImpactThresholds.map((level) => (
                  <SelectItem key={level} value={level}>
                    {newsImpactCriteria[level].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={id + '-criterion'} className="text-xs text-muted-foreground">
              {newsImpactCriteria[impactThreshold].description}
            </p>
            {impactThreshold !==
              (settings.impactThreshold ?? defaultNewsImpactThreshold) && (
              <p className="text-xs text-muted-foreground">
                启用分类后，历史正文也会按新门槛重新筛选。
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type="submit" disabled={busy || (enabled && !model)}>
              {busy ? '保存中…' : '保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
