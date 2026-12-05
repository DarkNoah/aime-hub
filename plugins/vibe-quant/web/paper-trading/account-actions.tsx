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
import { Ellipsis, Eraser, Settings2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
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
  const trigger = useRef<HTMLButtonElement>(null);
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
            <Settings2 /> 编辑手续费和滑点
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
              {clearing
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
