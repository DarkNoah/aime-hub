import { useState } from 'react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Textarea,
} from '@app/plugin-ui';
import { NotebookPen } from 'lucide-react';
import type { Anchor } from './model';
import { pricePrecision, readoutTime } from '../readout-format';

export function NoteEditor({
  start,
  text,
  priceTick,
  onSave,
  onCancelCreate,
  onClose,
}: {
  start: Anchor;
  text?: string;
  priceTick: number;
  onSave: (value: string) => void;
  onCancelCreate: () => void;
  onClose: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const creating = text === undefined;
  const title = creating ? '添加备注' : '编辑备注';
  function dismiss() {
    if (creating) onCancelCreate();
    else setEditing(false);
  }
  return (
    <>
      {!creating && (
        <Button
          size="sm"
          variant="outline"
          aria-label={title}
          title={title}
          className="pointer-events-auto max-w-full bg-popover shadow-sm"
          onClick={() => {
            setDraft(text);
            setEditing(true);
          }}
        >
          <NotebookPen />
          {title}
        </Button>
      )}
      <Dialog
        open={creating || editing}
        onOpenChange={(open) => {
          if (!open) dismiss();
        }}
      >
        <DialogContent
          className="sm:max-w-md"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              锚点时间 {readoutTime(start.time)}（UTC+8） · 价格{' '}
              {start.price.toFixed(pricePrecision(priceTick))}
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!draft.trim()) return;
              setEditing(false);
              onSave(draft);
            }}
          >
            <Textarea
              aria-label="备注内容"
              placeholder="写下此处的观察或交易思路…"
              className="min-h-28 max-h-[45dvh]"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={dismiss}>
                取消
              </Button>
              <Button type="submit" disabled={!draft.trim()}>
                保存备注
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
