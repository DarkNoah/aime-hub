import { Button } from '@app/plugin-ui';
import { Check, Palette, Pipette, Trash2 } from 'lucide-react';

const COLORS = [
  ['蓝色', '#2563eb'],
  ['红色', '#dc4c5c'],
  ['绿色', '#16a085'],
  ['橙色', '#d97706'],
  ['紫色', '#8b5cf6'],
] as const;

export function DrawingSelectionToolbar({
  color,
  isNote,
  onColor,
  onDelete,
}: {
  color?: string;
  isNote: boolean;
  onColor: (color: string | undefined) => void;
  onDelete: () => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="选中划线操作"
      className="pointer-events-auto flex max-w-full flex-wrap items-center rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
    >
      <Button
        variant={color ? 'ghost' : 'secondary'}
        size="icon-sm"
        aria-label="默认配色"
        title="默认配色"
        aria-pressed={!color}
        onClick={() => onColor(undefined)}
      >
        <Palette />
      </Button>
      {COLORS.map(([name, value]) => (
        <Button
          key={value}
          variant="ghost"
          size="icon-sm"
          aria-label={name}
          title={name}
          aria-pressed={color === value}
          onClick={() => onColor(value)}
        >
          <span
            className="grid size-4 place-items-center rounded-full"
            style={{ backgroundColor: value }}
          >
            {color === value && <Check className="size-3 text-white" />}
          </span>
        </Button>
      ))}
      <Button
        asChild
        variant={
          color && !COLORS.some(([, value]) => value === color)
            ? 'secondary'
            : 'ghost'
        }
        size="icon-sm"
        className="relative focus-within:ring-2 focus-within:ring-ring"
      >
        <label title="自定义颜色">
          <Pipette style={{ color }} />
          <input
            type="color"
            aria-label="自定义划线颜色"
            value={color ?? '#2563eb'}
            onChange={(event) => onColor(event.currentTarget.value)}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
        </label>
      </Button>
      <span aria-hidden="true" className="mx-1 h-5 border-l" />
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={isNote ? '删除此备注' : '删除此划线'}
        title={isNote ? '删除此备注' : '删除此划线'}
        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        onClick={onDelete}
      >
        <Trash2 />
      </Button>
    </div>
  );
}
