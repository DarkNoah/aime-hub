import {
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  closestCenter,
  DndContext,
  DragOverlay,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
} from '@dnd-kit/core';
import { GripVertical } from 'lucide-react';
import { cn } from '@/lib/utils';

export type SortableDragListeners = ReturnType<
  typeof useDraggable
>['listeners'];

export interface SortableItemControls {
  handle: ReactNode;
  setDragNodeRef: (element: HTMLElement | null) => void;
  dragListeners: SortableDragListeners;
  isDragging: boolean;
  canMove: boolean;
}

export interface SortableListProps<T> {
  items: readonly T[];
  getId: (item: T) => string;
  getLabel: (item: T) => string;
  onReorder: (fromId: string, toId: string) => void;
  renderOverlay?: (item: T) => ReactNode;
  handleTitle?: string;
  handleAriaLabel?: (item: T) => string;
  className?: string;
  children: (item: T, controls: SortableItemControls) => ReactNode;
}

const EDGE_SNAP_PX = 18;

const boundedCollision: CollisionDetection = (args) => {
  const direct = pointerWithin(args);
  if (direct.length > 0) return direct;
  const pointer = args.pointerCoordinates;
  if (!pointer || args.droppableContainers.length === 0) return [];
  let minLeft = Infinity;
  let maxRight = -Infinity;
  let minTop = Infinity;
  let maxBottom = -Infinity;
  for (const container of args.droppableContainers) {
    const rect = args.droppableRects.get(container.id);
    if (!rect) continue;
    minLeft = Math.min(minLeft, rect.left);
    maxRight = Math.max(maxRight, rect.right);
    minTop = Math.min(minTop, rect.top);
    maxBottom = Math.max(maxBottom, rect.bottom);
  }
  if (
    !Number.isFinite(minLeft) ||
    pointer.x < minLeft - EDGE_SNAP_PX ||
    pointer.x > maxRight + EDGE_SNAP_PX ||
    pointer.y < minTop - EDGE_SNAP_PX ||
    pointer.y > maxBottom + EDGE_SNAP_PX
  ) {
    return [];
  }
  return closestCenter(args);
};

export function SortableList<T>({
  items,
  getId,
  getLabel,
  onReorder,
  renderOverlay,
  handleTitle = '拖动排序',
  handleAriaLabel,
  className,
  children,
}: SortableListProps<T>) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 200, tolerance: 5 },
    }),
  );
  const [draggedId, setDraggedId] = useState<string>();
  const suppressClickRef = useRef(false);
  const sourceIndex =
    draggedId === undefined
      ? -1
      : items.findIndex((item) => getId(item) === draggedId);
  const dragged = sourceIndex >= 0 ? items[sourceIndex] : undefined;
  const canMove = items.length > 1;

  function clearDrag() {
    setDraggedId(undefined);
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
  }

  function stepItem(index: number, delta: -1 | 1) {
    const from = items[index];
    const to = items[index + delta];
    if (!from || !to) return;
    onReorder(getId(from), getId(to));
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={boundedCollision}
      onDragStart={({ active }) => {
        suppressClickRef.current = true;
        setDraggedId(String(active.id));
      }}
      onDragCancel={clearDrag}
      onDragEnd={({ active, over }) => {
        clearDrag();
        if (!over) return;
        const fromId = String(active.id);
        const toId = String(over.id);
        if (fromId !== toId) onReorder(fromId, toId);
      }}
    >
      <div
        className={className}
        onClickCapture={(event) => {
          if (!suppressClickRef.current) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {items.map((item, index) => {
          const id = getId(item);
          const label = handleAriaLabel
            ? handleAriaLabel(item)
            : `拖动排序 ${getLabel(item)}`;
          return (
            <SortableRow
              key={id}
              id={id}
              canMove={canMove}
              dropEdge={
                sourceIndex >= 0 && sourceIndex !== index
                  ? sourceIndex < index
                    ? 'bottom'
                    : 'top'
                  : undefined
              }
              handleTitle={handleTitle}
              handleAriaLabel={label}
              onStep={(delta) => stepItem(index, delta)}
            >
              {(controls) => children(item, controls)}
            </SortableRow>
          );
        })}
      </div>
      {typeof document !== 'undefined' &&
        createPortal(
          <DragOverlay dropAnimation={null} style={{ pointerEvents: 'none' }}>
            {dragged ? (
              renderOverlay ? (
                renderOverlay(dragged)
              ) : (
                <div className="flex h-8 w-max max-w-56 items-center gap-1.5 rounded-md border bg-popover px-2.5 text-xs font-medium text-popover-foreground shadow-md">
                  <GripVertical className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{getLabel(dragged)}</span>
                </div>
              )
            ) : null}
          </DragOverlay>,
          document.body,
        )}
    </DndContext>
  );
}

function SortableRow({
  id,
  canMove,
  dropEdge,
  handleTitle,
  handleAriaLabel,
  onStep,
  children,
}: {
  id: string;
  canMove: boolean;
  dropEdge?: 'top' | 'bottom';
  handleTitle: string;
  handleAriaLabel: string;
  onStep: (delta: -1 | 1) => void;
  children: (controls: SortableItemControls) => ReactNode;
}) {
  const {
    setNodeRef: setDragNodeRef,
    listeners: dragListeners,
    isDragging,
  } = useDraggable({
    id,
    disabled: !canMove,
  });
  const { setNodeRef: setDropNodeRef, isOver } = useDroppable({
    id,
    disabled: !canMove,
  });

  const handleProps: ComponentPropsWithoutRef<'button'> = {
    type: 'button',
    title: handleTitle,
    'aria-label': handleAriaLabel,
    'aria-keyshortcuts': 'ArrowUp ArrowDown',
    onKeyDown: (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      onStep(event.key === 'ArrowUp' ? -1 : 1);
    },
  };

  const handle = canMove ? (
    <button
      {...handleProps}
      className="flex w-6 shrink-0 touch-none cursor-grab items-center justify-center text-muted-foreground/45 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring active:cursor-grabbing group-hover:text-muted-foreground"
    >
      <GripVertical className="size-3.5" aria-hidden="true" />
    </button>
  ) : null;

  return (
    <div
      ref={setDropNodeRef}
      className={cn('group relative', isDragging && 'opacity-45')}
    >
      {children({
        handle,
        setDragNodeRef,
        dragListeners,
        isDragging,
        canMove,
      })}
      {isOver && !isDragging && dropEdge && (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-x-1 z-20 h-0.5 rounded-full bg-primary',
            dropEdge === 'bottom' ? 'bottom-0' : 'top-0',
          )}
        />
      )}
    </div>
  );
}
