import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Badge, ScrollArea } from '@app/plugin-ui';
import { GripVertical, MoveDiagonal2, RotateCcw } from 'lucide-react';
import type { IndicatorDashboard } from './types';
import { GexSummaryPanel } from './main/gex/profile';
import {
  parsePanelPositions,
  panelPosition,
  panelPositionKey,
  resizedPanel,
  type PanelPosition,
} from './dashboard-position';
import { useSymbolSetting } from './use-symbol-setting';

const positions = [
  'top-left',
  'top-center',
  'top-right',
  'right-center',
] as const;
const placement = {
  'top-left': 'top-2 left-2',
  'top-center':
    'top-2 left-2 @min-[700px]/indicator-panels:left-1/2 @min-[700px]/indicator-panels:-translate-x-1/2',
  'top-right': 'top-2 right-16',
  'right-center': 'top-1/2 right-16 -translate-y-1/2',
};
const panelWidth = 'w-44 max-w-[calc(50%-2.5rem)]';
const gexPanelWidth = 'w-64 max-w-[calc(100%-4.5rem)]';
const keyOf = (p: IndicatorDashboard) => p.id + ':' + p.position;

export function IndicatorDashboards({
  symbol,
  dashboards,
}: {
  symbol: string;
  dashboards: IndicatorDashboard[];
}) {
  const host = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useSymbolSetting(
    symbol,
    panelPositionKey,
    parsePanelPositions,
  );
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
    resize: boolean;
    position?: PanelPosition;
  } | null>(null);
  function remember(key: string, position?: PanelPosition) {
    setSaved((current) => {
      const updated = { ...current };
      if (position) updated[key] = position;
      else delete updated[key];
      return updated;
    });
  }
  function start(
    e: PointerEvent<HTMLButtonElement>,
    key: string,
    resize = false,
  ) {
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
      resize,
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
    d.position = d.resize
      ? resizedPanel(
          d.startX - d.dx - box.left,
          d.startY - d.dy - box.top,
          d.width + e.clientX - d.startX,
          d.height + e.clientY - d.startY,
          box,
        )
      : {
          ...saved[d.key],
          ...panelPosition(
            e.clientX - box.left - d.dx,
            e.clientY - box.top - d.dy,
            box.width - d.width,
            box.height - d.height,
          ),
        };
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
  function keyboard(
    e: KeyboardEvent<HTMLButtonElement>,
    key: string,
    resize = false,
  ) {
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
      resize
        ? resizedPanel(
            box.left - bounds.left,
            box.top - bounds.top,
            box.width + shift[0] * step,
            box.height + shift[1] * step,
            bounds,
          )
        : {
            ...saved[key],
            ...panelPosition(
              box.left - bounds.left + shift[0] * step,
              box.top - bounds.top + shift[1] * step,
              bounds.width - box.width,
              bounds.height - box.height,
            ),
          },
    );
    const handle = e.currentTarget;
    requestAnimationFrame(() => {
      // Undocking replaces the handle. Restore focus only if it was lost.
      if (handle.isConnected || document.activeElement !== document.body)
        return;
      host.current
        ?.querySelector<HTMLButtonElement>(
          '[' + (resize ? 'data-resize' : 'data-move') + '="' + key + '"]',
        )
        ?.focus();
    });
  }
  const placed = moving ? { ...saved, [moving.key]: moving.position } : saved;
  function content(panel: IndicatorDashboard) {
    const key = keyOf(panel);
    const sized = !!placed[key]?.size;
    const summary = (
      <ScrollArea
        className={sized ? 'min-h-0 flex-1' : 'min-h-0'}
        viewportProps={{
          className: sized
            ? 'h-full [&>div]:!block'
            : 'max-h-48 [&>div]:!block',
        }}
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
                  <Badge variant="secondary" className="px-1 py-0 text-[10px]">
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
    );
    return (
      <section
        key={key}
        aria-label={panel.title}
        className={
          'pointer-events-auto relative flex max-h-full min-w-0 flex-col rounded-md border px-2.5 py-2 text-[11px] text-foreground shadow-xs ' +
          (panel.gexSummary || sized
            ? 'w-full bg-card/95 backdrop-blur-xs'
            : 'w-44 max-w-full bg-card/95') +
          (sized ? ' h-full' : '') +
          (panel.resizable ? ' pb-4' : '')
        }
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
        {panel.gexSummary ? (
          <GexSummaryPanel
            summary={panel.gexSummary}
            note={panel.note}
            sized={sized}
          />
        ) : (
          summary
        )}
        {panel.resizable && (
          <button
            type="button"
            aria-label={'调整' + panel.title + '面板大小，方向键微调'}
            title="拖动调整大小，方向键微调"
            data-resize={key}
            className="absolute bottom-0 right-0 grid size-5 touch-none cursor-nwse-resize place-items-center rounded text-muted-foreground hover:bg-muted"
            onPointerDown={(e) => start(e, key, true)}
            onKeyDown={(e) => keyboard(e, key, true)}
          >
            <MoveDiagonal2 aria-hidden className="size-3" />
          </button>
        )}
      </section>
    );
  }
  if (!dashboards.length) return null;
  return (
    <div
      ref={host}
      className="pointer-events-none absolute inset-0 z-10 @container/indicator-panels"
      style={{ containerType: 'size' }}
      onPointerMove={move}
      onPointerUp={(e) => end(e, true)}
      onPointerCancel={(e) => end(e, false)}
      onLostPointerCapture={(e) => end(e, false)}
    >
      {positions.map((position) => {
        const docked = dashboards.filter(
          (p) => p.position === position && !placed[keyOf(p)],
        );
        const wide = docked.some((p) => p.gexSummary);
        return docked.length ? (
          <div
            key={position}
            className={
              'absolute ' +
              (wide ? gexPanelWidth : panelWidth) +
              ' ' +
              placement[position]
            }
          >
            <ScrollArea
              className="pointer-events-auto"
              viewportProps={{
                className: wide
                  ? 'max-h-[calc(100cqh-1rem)] [&>div]:!block'
                  : 'max-h-64 [&>div]:!block',
              }}
            >
              <div
                className={
                  'flex flex-col gap-2 ' +
                  (position === 'top-left' ? 'items-start' : 'items-end pr-2')
                }
              >
                {docked.map(content)}
              </div>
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
            className={
              'absolute max-h-full ' +
              (panel.gexSummary ? gexPanelWidth : panelWidth)
            }
            style={{
              left: x,
              top: y,
              transform: 'translate(-' + x + ', -' + y + ')',
              ...(p.size
                ? {
                    width: 'min(' + p.size.width + 'px, 100cqw)',
                    maxWidth: '100%',
                    height: 'min(' + p.size.height + 'px, 100cqh)',
                  }
                : {}),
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
