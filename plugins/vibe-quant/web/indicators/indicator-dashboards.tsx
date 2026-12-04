import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Badge, ScrollArea } from '@app/plugin-ui';
import { GripVertical, RotateCcw } from 'lucide-react';
import type { IndicatorDashboard } from './types';
import {
  loadPanelPositions,
  panelPosition,
  panelPositionKey,
  type PanelPosition,
} from './dashboard-position';

const positions = ['top-center', 'top-right', 'right-center'] as const;
const placement = {
  'top-center':
    'top-2 left-2 @min-[700px]/indicator-panels:left-1/2 @min-[700px]/indicator-panels:-translate-x-1/2',
  'top-right': 'top-2 right-16',
  'right-center': 'top-1/2 right-16 -translate-y-1/2',
};
const panelWidth = 'w-44 max-w-[calc(50%-2.5rem)]';
const keyOf = (p: IndicatorDashboard) => p.id + ':' + p.position;

export function IndicatorDashboards({
  dashboards,
}: {
  dashboards: IndicatorDashboard[];
}) {
  const host = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useState(loadPanelPositions);
  const [moving, setMoving] = useState<{
    key: string;
    position: PanelPosition;
  } | null>(null);
  const drag = useRef<{
    key: string;
    pointer: number;
    dx: number;
    dy: number;
    startX: number;
    startY: number;
    width: number;
    height: number;
    position?: PanelPosition;
  } | null>(null);
  function remember(key: string, position?: PanelPosition) {
    // Merge with other chart instances each time; storage is optional.
    const updated = { ...saved, ...loadPanelPositions() };
    if (position) updated[key] = position;
    else delete updated[key];
    setSaved(updated);
    try {
      localStorage.setItem(panelPositionKey, JSON.stringify(updated));
    } catch {
      /* Retain in this chart. */
    }
  }
  function start(e: PointerEvent<HTMLButtonElement>, key: string) {
    if (!e.isPrimary || e.button !== 0 || !host.current) return;
    const box = e.currentTarget.closest('section')!.getBoundingClientRect();
    drag.current = {
      key,
      pointer: e.pointerId,
      dx: e.clientX - box.left,
      dy: e.clientY - box.top,
      startX: e.clientX,
      startY: e.clientY,
      width: box.width,
      height: box.height,
    };
    host.current.setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId || !host.current) return;
    if (
      !d.position &&
      Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 3
    )
      return;
    const box = host.current.getBoundingClientRect();
    d.position = panelPosition(
      e.clientX - box.left - d.dx,
      e.clientY - box.top - d.dy,
      box.width - d.width,
      box.height - d.height,
    );
    setMoving({ key: d.key, position: d.position });
  }
  function end(e: PointerEvent<HTMLDivElement>, commit: boolean) {
    const d = drag.current;
    if (d?.pointer !== e.pointerId) return;
    if (commit && d.position) remember(d.key, d.position);
    drag.current = null;
    setMoving(null);
    if (host.current?.hasPointerCapture(e.pointerId))
      host.current.releasePointerCapture(e.pointerId);
  }
  function keyboard(e: KeyboardEvent<HTMLButtonElement>, key: string) {
    const shifts: Record<string, readonly [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    const shift = shifts[e.key];
    if (!shift || !host.current) return;
    e.preventDefault();
    e.stopPropagation();
    const box = e.currentTarget.closest('section')!.getBoundingClientRect(),
      bounds = host.current.getBoundingClientRect(),
      step = e.shiftKey ? 32 : 8;
    remember(
      key,
      panelPosition(
        box.left - bounds.left + shift[0] * step,
        box.top - bounds.top + shift[1] * step,
        bounds.width - box.width,
        bounds.height - box.height,
      ),
    );
    requestAnimationFrame(() =>
      host.current
        ?.querySelector<HTMLButtonElement>('[data-move="' + key + '"]')
        ?.focus(),
    );
  }
  const placed = moving ? { ...saved, [moving.key]: moving.position } : saved;
  function content(panel: IndicatorDashboard) {
    const key = keyOf(panel);
    return (
      <section
        key={key}
        aria-label={panel.title}
        className="pointer-events-auto flex max-h-full w-full min-w-0 flex-col rounded-md border bg-card/95 px-2.5 py-2 text-[11px] text-foreground"
      >
        <div className="mb-1 flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="flex min-w-0 flex-1 touch-none cursor-grab select-none items-center gap-1 text-left font-semibold active:cursor-grabbing"
            aria-label={'移动' + panel.title + '面板，方向键微调'}
            data-move={key}
            onPointerDown={(e) => start(e, key)}
            onKeyDown={(e) => keyboard(e, key)}
          >
            <GripVertical
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            {panel.title}
          </button>
          {placed[key] && (
            <button
              type="button"
              aria-label={'复位' + panel.title + '面板'}
              className="rounded p-1 text-muted-foreground hover:text-foreground"
              onClick={() => remember(key)}
            >
              <RotateCcw aria-hidden className="size-3" />
            </button>
          )}
        </div>
        <ScrollArea
          className="min-h-0"
          viewportProps={{ className: 'max-h-48 [&>div]:!block' }}
        >
          <dl className="space-y-1 pr-1">
            {panel.rows.map((row) => (
              <div
                key={row.label}
                className="flex flex-wrap items-center justify-between gap-x-2"
              >
                <dt className="text-muted-foreground">{row.label}</dt>
                <dd className="break-all tabular-nums">
                  {row.status ? (
                    <Badge
                      variant="secondary"
                      className="px-1 py-0 text-[10px]"
                    >
                      {row.value}
                    </Badge>
                  ) : (
                    row.value
                  )}
                </dd>
              </div>
            ))}
          </dl>
          {panel.note && (
            <p className="mt-2 border-t pt-1.5 text-[10px] text-muted-foreground">
              {panel.note}
            </p>
          )}
        </ScrollArea>
      </section>
    );
  }
  if (!dashboards.length) return null;
  return (
    <div
      ref={host}
      className="pointer-events-none absolute inset-0 z-10 @container/indicator-panels"
      onPointerMove={move}
      onPointerUp={(e) => end(e, true)}
      onPointerCancel={(e) => end(e, false)}
      onLostPointerCapture={(e) => end(e, false)}
    >
      {positions.map((position) => {
        const docked = dashboards.filter(
          (p) => p.position === position && !placed[keyOf(p)],
        );
        return docked.length ? (
          <div
            key={position}
            className={'absolute ' + panelWidth + ' ' + placement[position]}
          >
            <ScrollArea
              className="pointer-events-auto"
              viewportProps={{ className: 'max-h-64 [&>div]:!block' }}
            >
              <div className="space-y-2 pr-2">{docked.map(content)}</div>
            </ScrollArea>
          </div>
        ) : null;
      })}
      {dashboards.map((panel) => {
        const key = keyOf(panel),
          p = placed[key];
        if (!p) return null;
        const x = p.x * 100 + '%',
          y = p.y * 100 + '%';
        return (
          <div
            key={key}
            className={'absolute max-h-full ' + panelWidth}
            style={{
              left: x,
              top: y,
              transform: 'translate(-' + x + ', -' + y + ')',
              zIndex: moving?.key === key ? 1 : undefined,
            }}
          >
            {content(panel)}
          </div>
        );
      })}
    </div>
  );
}
