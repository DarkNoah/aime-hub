import { useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { GripVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  orderSidebarItems,
  type useSidebarOrder,
  type SidebarOrderItem,
} from './sidebar-order';

export function SidebarSortList<T extends SidebarOrderItem>({
  preference,
  items,
  limit,
  children,
}: {
  preference: ReturnType<typeof useSidebarOrder>;
  items: T[];
  limit?: number;
  children: (item: T, handle: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const { order, move } = preference;
  const visible = useMemo(
    () => orderSidebarItems(items, order).slice(0, limit),
    [items, order, limit],
  );
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  );
  const [draggedId, setDraggedId] = useState<string>();
  const sourceIndex = visible.findIndex((item) => item.id === draggedId);
  const dragged = visible[sourceIndex];
  function reorder(from: T | undefined, to: T | undefined) {
    if (!from || !to || from.id === to.id || !!from.pinned !== !!to.pinned)
      return;
    move(visible, from.id, to.id);
    toast.success(t('nav.orderUpdated'), { id: 'sidebar-order' });
  }
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      onDragStart={({ active }) => setDraggedId(String(active.id))}
      onDragCancel={() => setDraggedId(undefined)}
      onDragEnd={({ active, over }) => {
        setDraggedId(undefined);
        reorder(
          visible.find((item) => item.id === active.id),
          visible.find((item) => item.id === over?.id),
        );
      }}
    >
      {visible.map((item, index) => (
        <SortRow
          key={item.id}
          item={item}
          dropEdge={
            dragged && dragged.pinned === item.pinned
              ? sourceIndex < index
                ? 'bottom'
                : 'top'
              : undefined
          }
          movable={[visible[index - 1], visible[index + 1]].some(
            (other) => other && !!other.pinned === !!item.pinned,
          )}
          onStep={(step) => reorder(item, visible[index + step])}
        >
          {(handle) => children(item, handle)}
        </SortRow>
      ))}
      {createPortal(
        <DragOverlay dropAnimation={null} style={{ pointerEvents: 'none' }}>
          {dragged && (
            <div className="flex h-8 w-max max-w-52 items-center gap-1 rounded-md border bg-popover px-2 text-xs font-medium text-popover-foreground shadow-md">
              <GripVertical className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{dragged.name}</span>
            </div>
          )}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}

function SortRow({
  item,
  dropEdge,
  movable,
  onStep,
  children,
}: {
  item: SidebarOrderItem;
  dropEdge?: 'top' | 'bottom';
  movable: boolean;
  onStep: (step: number) => void;
  children: (handle: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const { id, name } = item;
  const {
    setNodeRef: setHandle,
    listeners,
    isDragging,
  } = useDraggable({
    id,
    disabled: !movable,
  });
  const { setNodeRef: setRow, isOver } = useDroppable({ id });
  const label = t('nav.reorderNamed', { name });
  return (
    <div ref={setRow} className={cn('relative', isDragging && 'opacity-45')}>
      {children(
        movable && (
          <Button
            ref={setHandle}
            {...listeners}
            type="button"
            variant="ghost"
            size="icon-xs"
            className="h-7 w-5 touch-none cursor-grab text-muted-foreground/70 active:cursor-grabbing"
            title={label}
            aria-label={label}
            aria-keyshortcuts="ArrowUp ArrowDown"
            onKeyDown={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              onStep(event.key === 'ArrowUp' ? -1 : 1);
            }}
          >
            <GripVertical aria-hidden="true" />
          </Button>
        ),
      )}
      {isOver && !isDragging && dropEdge && (
        <span
          className={cn(
            'pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-primary',
            dropEdge === 'bottom' ? 'bottom-0' : 'top-0',
          )}
        />
      )}
    </div>
  );
}
