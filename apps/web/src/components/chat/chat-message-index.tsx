import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { toString } from 'mdast-util-to-string';
import { useStickToBottomContext } from 'use-stick-to-bottom';
import type { ChatTurnSummary } from '@aime/shared/chat-turns';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import { indexTurn, userExcerpt } from './turns';

type Entry = NonNullable<ReturnType<typeof indexTurn>>;
const markerWidths = ['w-4/5', 'w-3/5', 'w-2/5', 'w-[30%]'];

function replyExcerpt(text: string) {
  const excerpt = text.slice(0, 512);
  return (
    fromMarkdown(excerpt)
      .children.map((node) => toString(node, { includeHtml: false }))
      .join(' ')
      .trim() || excerpt
  );
}

function useVisibleTurn(entries: Entry[]) {
  const { scrollRef, contentRef } = useStickToBottomContext();
  const [current, setCurrent] = useState<string>();

  useEffect(() => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content || !entries.length) return;
    const ids = new Set(entries.map((entry) => entry.id));
    const rows = [
      ...content.querySelectorAll<HTMLElement>('[data-chat-turn]'),
    ].filter((row) => ids.has(row.dataset.chatTurn ?? ''));
    let frame = 0;
    const update = () => {
      frame = 0;
      if (
        viewport.scrollTop + viewport.clientHeight >=
        viewport.scrollHeight - 2
      ) {
        setCurrent(rows.at(-1)?.dataset.chatTurn);
        return;
      }
      // Search by position so long histories only require a few layout reads.
      const top = viewport.getBoundingClientRect().top + 48;
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (rows[mid].getBoundingClientRect().top <= top) low = mid + 1;
        else high = mid;
      }
      setCurrent(rows[Math.max(0, low - 1)]?.dataset.chatTurn);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(content);
    observer.observe(viewport);
    viewport.addEventListener('scroll', schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      viewport.removeEventListener('scroll', schedule);
    };
  }, [contentRef, scrollRef, entries]);

  return current;
}

export function ChatMessageIndex({
  turns,
  pendingTurnId,
}: {
  turns: ChatTurnSummary[];
  pendingTurnId?: string;
}) {
  const { t } = useTranslation();
  const { scrollRef, stopScroll } = useStickToBottomContext();
  const entries = useMemo(
    () => turns.flatMap((turn) => indexTurn(turn, pendingTurnId) ?? []),
    [turns, pendingTurnId],
  );
  const current = useVisibleTurn(entries);
  const rail = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);
  const [preview, setPreview] = useState<{ id: string; top: number }>();
  const selectedIndex = entries.findIndex((entry) => entry.id === preview?.id);
  const selected = entries[selectedIndex];
  const user = selected?.user;
  const reply = selected?.reply;
  const question = useMemo(
    () => user && (userExcerpt(user) || t('chat.readFile.attachment')),
    [user, t],
  );
  const answer = useMemo(() => reply && replyExcerpt(reply), [reply]);

  useEffect(() => {
    const viewport = rail.current;
    if (!viewport || preview) return;
    const active = viewport.querySelector<HTMLElement>('[aria-current]');
    if (!active) return;
    const follow = () => {
      const rect = active.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom)
        viewport.scrollTop +=
          rect.top - bounds.top - bounds.height / 2 + rect.height / 2;
    };
    const observer = new ResizeObserver(follow);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [current, entries.length, preview]);

  function show(entry: Entry, button: HTMLElement) {
    if (!nav.current) return;
    const rect = button.getBoundingClientRect();
    setPreview({
      id: entry.id,
      top: rect.top - nav.current.getBoundingClientRect().top + rect.height / 2,
    });
  }

  function jump(entry: Entry, reply = !entry.user) {
    const viewport = scrollRef.current;
    const row = viewport?.querySelector<HTMLElement>(
      `[data-chat-turn="${CSS.escape(entry.id)}"]`,
    );
    const target = reply
      ? row?.querySelector<HTMLElement>('[data-chat-reply]')
      : row;
    if (!viewport || !target) return;
    setPreview(undefined);
    const top =
      viewport.scrollTop +
      target.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top -
      24;
    if (top < viewport.scrollHeight - viewport.clientHeight) stopScroll();
    const reduced = window.matchMedia(
      '(prefers-reduced-motion: reduce)',
    ).matches;
    viewport.scrollTo({ top, behavior: reduced ? 'instant' : 'smooth' });
    target.focus({ preventScroll: true });
    if (!reduced)
      target.animate(
        {
          backgroundColor: [
            'color-mix(in srgb, var(--primary) 12%, transparent)',
            'transparent',
          ],
        },
        { duration: 1200, easing: 'ease-in' },
      );
  }

  if (!entries.length) return null;
  return (
    <nav
      ref={nav}
      aria-label={t('chat.messageIndex')}
      aria-live="off"
      className="pointer-events-none absolute inset-x-0 top-0 bottom-[var(--chat-composer-height)] z-10 flex items-center [--step:0.75rem] pointer-coarse:[--step:1.5rem]"
      onMouseLeave={() => setPreview(undefined)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setPreview(undefined);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && preview) {
          event.stopPropagation();
          rail.current?.querySelector<HTMLElement>('[data-preview]')?.focus();
          setPreview(undefined);
        }
      }}
    >
      <ScrollArea
        className="pointer-events-auto w-4 shrink-0 pointer-coarse:w-6 @lg/chat:w-6 @[52rem]/chat:ml-3 @[52rem]/chat:w-10 [&_[data-slot=scroll-area-scrollbar]]:hidden"
        style={{ height: `min(70%, calc(var(--step) * ${entries.length}))` }}
        viewportProps={{
          ref: rail,
          tabIndex: -1,
          className: 'overscroll-contain',
        }}
      >
        {entries.map((entry, index) => {
          const active = current === entry.id;
          const hovered = entry.id === selected?.id;
          return (
            <button
              key={entry.id}
              type="button"
              aria-label={t('chat.messageIndex.turn', { number: index + 1 })}
              aria-current={active ? 'location' : undefined}
              data-preview={hovered || undefined}
              tabIndex={
                entry.id === (selected?.id ?? current ?? entries[0].id) ? 0 : -1
              }
              className="flex h-[var(--step)] w-full cursor-pointer items-center pl-1 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring @lg/chat:pl-1.5 @[52rem]/chat:pl-2"
              onMouseEnter={(event) => show(entry, event.currentTarget)}
              onFocus={(event) => show(entry, event.currentTarget)}
              onClick={(event) => {
                if (
                  event.detail &&
                  window.matchMedia('(hover: none)').matches
                ) {
                  event.currentTarget.focus({ preventScroll: true });
                  show(entry, event.currentTarget);
                } else jump(entry);
              }}
              onKeyDown={(event) => {
                const button = event.currentTarget;
                const next =
                  event.key === 'ArrowUp'
                    ? button.previousElementSibling
                    : event.key === 'ArrowDown'
                      ? button.nextElementSibling
                      : null;
                if (next instanceof HTMLElement) {
                  event.preventDefault();
                  next.focus();
                }
              }}
            >
              <span
                className={cn(
                  'h-0.5 min-w-1.5 rounded-full bg-foreground/25 transition-[width,background-color] motion-reduce:transition-none',
                  (selected && markerWidths[Math.abs(index - selectedIndex)]) ||
                    'w-1.5',
                  active && 'w-3/5 bg-foreground/70',
                  hovered && 'w-4/5 bg-foreground',
                )}
              />
            </button>
          );
        })}
      </ScrollArea>
      {preview && selected && (
        <div className="relative h-full min-w-0 flex-1">
          <div
            className="pointer-events-auto absolute inset-x-0 mr-2 max-w-80 -translate-y-1/2 rounded-xl border bg-popover p-1 text-[13px] leading-5 text-popover-foreground shadow-lg transition-none dark:bg-muted"
            style={{ top: `clamp(3.5rem, ${preview.top}px, 100% - 3.5rem)` }}
          >
            {question && (
              <button
                type="button"
                aria-label={t('chat.messageIndex.user')}
                aria-description={question}
                className="block w-full cursor-pointer truncate rounded-lg px-2 py-0.5 text-left font-medium hover:bg-accent focus-visible:bg-accent"
                onClick={() => jump(selected)}
              >
                {question}
              </button>
            )}
            {answer && (
              <button
                type="button"
                aria-label={t('chat.messageIndex.reply')}
                aria-description={answer}
                className="block w-full cursor-pointer rounded-lg px-2 py-0.5 text-left text-popover-foreground/85 hover:bg-accent focus-visible:bg-accent"
                onClick={() => jump(selected, true)}
              >
                <span className="line-clamp-3 [overflow-wrap:anywhere]">
                  {answer}
                </span>
              </button>
            )}
          </div>
        </div>
      )}
    </nav>
  );
}
