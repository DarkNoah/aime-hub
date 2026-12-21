import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Label,
  PasswordInput,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@app/plugin-ui';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';
import { paperReasonLimit, type PaperAccount } from '../../paper-trading';

const optionExample = {
  side: 'short',
  quantity: 1,
  contract: 'option',
  hint: '按三分之一时间价值从同月 MO 中选约。long 买入看涨，short 买入看跌，数量单位为手。最新分钟缺数时直接用前一分钟选约，按最新有效报价加滑点成交。仍无法选约或缺报价时每 3 秒重试，最多 30 秒。请求超时请设为 30 秒以上。',
};

const examples = {
  stock: {
    label: 'A 股',
    symbol: 'SSE.600000',
    side: 'long',
    quantity: 100,
    hint: '数量单位为股，按 100 股的整数倍下单。买入后从下一交易日起可卖出。',
  },
  future: {
    label: 'IM 主力期货',
    symbol: 'KQ.m@CFFEX.IM',
    side: 'long',
    quantity: 1,
    contract: 'future',
    hint: '数量单位为手。开仓时自动解析当前主力月份，平仓沿用原合约。',
  },
  option: {
    ...optionExample,
    label: 'IM 主力智能期权',
    symbol: 'KQ.m@CFFEX.IM',
  },
  nearFuture: {
    label: 'IM 近月期货',
    symbol: 'NEAR@CFFEX.IM',
    side: 'long',
    quantity: 1,
    contract: 'future',
    hint: '数量单位为手。开仓时按 IM 近月的最新报价确定实际合约。换月后平仓仍沿用原开仓合约。',
  },
  nearOption: {
    ...optionExample,
    label: 'IM 近月智能期权',
    symbol: 'NEAR@CFFEX.IM',
  },
  spot: {
    label: 'Binance 现货',
    symbol: 'BINANCE.BTCUSDT',
    side: 'long',
    quantity: 0.01,
    hint: '数量单位为基础币，此例为 BTC。现货只支持买入开仓和卖出平仓，数量须符合 Binance Demo 的步长和成交额限制。',
  },
  perpetual: {
    label: 'Binance USDT 永续',
    symbol: 'BINANCE.BTCUSDT-PERP',
    side: 'short',
    quantity: 0.01,
    leverage: 3,
    hint: '永续支持 long 和 short。开仓可传 1 至 20 倍杠杆，省略时使用账户杠杆。数量须符合 Binance Demo 的合约规则。',
  },
};
type Market = keyof typeof examples;
type Settings = { secret: string; notifications: boolean };
async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success('已复制');
  } catch {
    toast.error('复制失败，请手动选择并复制');
  }
}
function CopyButton({ label, value }: { label: string; value: string }) {
  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      title={label}
      aria-label={label}
      onClick={() => void copy(value)}
    >
      <Copy />
    </Button>
  );
}

export function PaperWebhookDialog({
  account,
  pluginId,
  onClose,
}: {
  account: PaperAccount;
  pluginId: string;
  onClose: () => void;
}) {
  const crypto = account.settings.accountType === 'crypto';
  const [market, setMarket] = useState<Market>(crypto ? 'spot' : 'future');
  const [action, setAction] = useState('open');
  const [settings, setSettings] = useState<Settings>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const path = '/paper-trading/groups/' + account.id + '/webhook';
  const url =
    window.location.origin +
    '/api/plugins/' +
    pluginId +
    '/webhooks/' +
    account.id;
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void pluginRequest<Settings>(pluginId, path, {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) setSettings(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [path, pluginId, retry]);
  async function setNotifications(notifications: boolean) {
    setSaving(true);
    try {
      setSettings(
        await pluginRequest<Settings>(pluginId, path, {
          method: 'POST',
          body: JSON.stringify({ notifications }),
        }),
      );
      toast.success(
        notifications ? '已开启交易结果通知' : '已关闭交易结果通知',
      );
    } catch {
      toast.error('保存通知设置失败');
    } finally {
      setSaving(false);
    }
  }
  const { label: marketName, hint, ...open } = examples[market];
  const body = JSON.stringify(
    {
      eventId: market + '-001',
      action,
      ...(action === 'open' && open),
      reason:
        action === 'close'
          ? '已达到止盈目标'
          : open.side === 'short'
            ? '价格跌破前一日低点'
            : '价格突破前一日高点',
    },
    null,
    2,
  );
  const markets: Market[] = crypto
    ? ['spot', 'perpetual']
    : ['future', 'option', 'nearFuture', 'nearOption', 'stock'];
  return (
    <Dialog
      open
      onOpenChange={(visible) => {
        if (!visible) onClose();
      }}
    >
      <DialogContent className="flex max-h-[90dvh] flex-col sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>交易 Webhook</DialogTitle>
          <DialogDescription>
            向「{account.name}」推送开仓或平仓事件。
          </DialogDescription>
        </DialogHeader>
        <ScrollArea
          className="min-h-0"
          viewportProps={{ className: 'max-h-[70dvh]' }}
        >
          {settings ? (
            <div className="space-y-4 pr-3">
              <div className="space-y-1">
                <Label>接收地址</Label>
                <div className="flex items-center gap-2 rounded-md border px-2 py-1">
                  <Badge variant="secondary">POST</Badge>
                  <code className="min-w-0 flex-1 select-all break-all text-xs">
                    {url}
                  </code>
                  <CopyButton label="复制接收地址" value={url} />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="paper-webhook-secret">认证密钥</Label>
                <div className="flex items-center gap-1">
                  <PasswordInput
                    id="paper-webhook-secret"
                    readOnly
                    value={settings.secret}
                    groupClassName="flex-1"
                  />
                  <CopyButton label="复制认证密钥" value={settings.secret} />
                </div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <code>{'Authorization: Bearer <认证密钥>'}</code>
                  <CopyButton
                    label="复制认证请求头"
                    value={`Authorization: Bearer ${settings.secret}`}
                  />
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 border-y py-3">
                <div className="space-y-1">
                  <Label htmlFor="paper-webhook-notify">交易结果通知</Label>
                  <p className="text-xs text-muted-foreground">
                    委托成交或被 Binance Demo 拒绝时通知此账号的所有者。
                  </p>
                </div>
                <Switch
                  id="paper-webhook-notify"
                  checked={settings.notifications}
                  disabled={saving}
                  onCheckedChange={setNotifications}
                />
              </div>
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Select
                    value={market}
                    onValueChange={(value) => setMarket(value as Market)}
                  >
                    <SelectTrigger aria-label="示例市场">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {markets.map((key) => (
                        <SelectItem key={key} value={key}>
                          {examples[key].label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Tabs value={action} onValueChange={setAction}>
                    <TabsList aria-label="示例事件">
                      <TabsTrigger value="open">开仓</TabsTrigger>
                      <TabsTrigger value="close">平仓</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  {hint}
                </p>
                <div className="overflow-hidden rounded-md border bg-muted/40">
                  <div className="flex items-center justify-between border-b px-3 py-1 text-xs font-medium">
                    <span>{marketName} · JSON Body</span>
                    <CopyButton label="复制 JSON Body" value={body} />
                  </div>
                  <pre className="whitespace-pre-wrap break-all p-3 font-mono text-xs leading-5">
                    {body}
                  </pre>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  每笔交易使用新的
                  eventId，开仓和平仓共用这个编号。重试时请原样发送请求。
                </p>
                <p className="text-xs leading-5 text-muted-foreground">
                  reason 可选，用于说明本次{action === 'open' ? '开仓' : '平仓'}
                  原因，最多 {paperReasonLimit} 字。成交后可在交易记录中查看。
                </p>
                {action === 'close' && (
                  <p className="text-xs leading-5 text-muted-foreground">
                    省略 quantity 平掉该笔全部剩余仓位，填写数量可部分平仓。同一
                    eventId 只能提交一笔平仓委托。
                  </p>
                )}
              </div>
            </div>
          ) : failed ? (
            <div role="alert" className="space-y-2 text-sm">
              读取 Webhook 设置失败。{' '}
              <Button
                size="sm"
                variant="outline"
                onClick={() => setRetry((n) => n + 1)}
              >
                重试
              </Button>
            </div>
          ) : (
            <p role="status" className="py-4 text-sm text-muted-foreground">
              正在读取 Webhook 设置…
            </p>
          )}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
