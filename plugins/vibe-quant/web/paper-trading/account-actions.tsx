import { useRef, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@app/plugin-ui';
import { Ellipsis, Eraser, Settings2, Trash2, Webhook } from 'lucide-react';
import { toast } from 'sonner';
import { PaperWebhookDialog } from './webhook-dialog';
import type { PaperAccount } from '../../paper-trading';

export interface RemainingAccounts {
  groups: PaperAccount[];
  selectedGroupId: string | null;
}

export function AccountActions({
  pluginId,
  account,
  busy,
  onBusy,
  onEdit,
  onCleared,
  onDeleted,
}: {
  pluginId: string;
  account: PaperAccount;
  busy: boolean;
  onBusy: (value: boolean) => void;
  onEdit: () => void;
  onCleared: () => void;
  onDeleted: (remaining?: RemainingAccounts) => void;
}) {
  const [action, setAction] = useState<'clear' | 'delete'>();
  const [webhook, setWebhook] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const crypto = account.settings.accountType === 'crypto';
  const clearing = action === 'clear';
  const label = clearing ? '清空记录' : '删除账户';
  async function confirm() {
    if (!action || busy) return;
    onBusy(true);
    try {
      const path = '/paper-trading/groups/' + account.id;
      if (clearing) {
        await pluginRequest(pluginId, path + '/fills', { method: 'DELETE' });
        onCleared();
      } else {
        const remaining = await pluginRequest<RemainingAccounts>(
          pluginId,
          path,
          { method: 'DELETE' },
        );
        onDeleted(remaining);
      }
      setAction(undefined);
      toast.success(clearing ? '已清空交易记录' : '已删除交易账户');
    } catch (error) {
      if (error instanceof Error && error.message === 'PAPER_GROUP_MISSING') {
        onDeleted();
        toast.error('交易账户已不存在');
      } else if (
        error instanceof Error &&
        error.message === 'DEMO_ORDER_IN_PROGRESS'
      ) {
        toast.error('账户有委托等待 Binance 确认，请在确认后重试');
      } else {
        toast.error(label + '失败，请重试');
      }
    } finally {
      onBusy(false);
    }
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            size="icon-sm"
            variant="outline"
            disabled={busy}
            aria-label="管理交易账户"
            title="管理交易账户"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onEdit}>
            <Settings2 /> {crypto ? 'Binance Demo 设置' : '编辑手续费和滑点'}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setWebhook(true)}>
            <Webhook /> 交易 Webhook
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setAction('clear')}>
            <Eraser /> 清空记录
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => setAction('delete')}
          >
            <Trash2 /> 删除账户
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {webhook && (
        <PaperWebhookDialog
          account={account}
          pluginId={pluginId}
          onClose={() => setWebhook(false)}
        />
      )}
      <Dialog
        open={!!action}
        onOpenChange={(open) => {
          if (!open && !busy) setAction(undefined);
        }}
      >
        <DialogContent
          showCloseButton={false}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription className="break-words">
              {account.settings.execution === 'binance-demo'
                ? clearing
                  ? '清空本应用保存的成交批次，Binance Demo 仍保留账户余额和持仓。清空前可先在本应用平仓。'
                  : '删除本应用的账户、密钥、策略和成交记录。Binance Demo 的余额与持仓仍可在交易所查看。'
                : clearing
                  ? `将清空「${account.name}」的全部成交和持仓，可用资金恢复为初始资金。已启用的策略会继续交易。`
                  : `将永久删除「${account.name}」及其全部成交、持仓和账户策略。`}
              此操作无法撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setAction(undefined)}
            >
              取消
            </Button>
            <Button variant="destructive" disabled={busy} onClick={confirm}>
              {label}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
