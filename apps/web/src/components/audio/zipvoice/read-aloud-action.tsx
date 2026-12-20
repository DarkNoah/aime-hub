import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import {
  AudioLines,
  Download,
  LoaderCircle,
  Play,
  Square,
  Volume2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { MessageAction } from '@/components/ai-elements/message';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import {
  getReadAloud,
  resumeReadAloud,
  startReadAloud,
  stopReadAloud,
  subscribeReadAloud,
} from './read-aloud';

function ReadAloudPanel() {
  const { t } = useTranslation();
  const state = useSyncExternalStore(subscribeReadAloud, getReadAloud);
  if (!state) return null;
  const { status, text, part, count, loaded, total } = state;
  const percent = total ? Math.floor(((loaded ?? 0) / total) * 100) : undefined;
  const Icon =
    status === 'downloading'
      ? Download
      : status === 'preparing' || status === 'generating'
        ? LoaderCircle
        : AudioLines;

  return (
    <Card
      role="region"
      aria-label={t('chat.readAloud.action')}
      className="pointer-events-auto fixed right-3 bottom-[max(1rem,env(safe-area-inset-bottom))] z-[60] w-80 max-w-[calc(100vw-1.5rem)] gap-2.5 p-3.5 shadow-lg sm:right-6 sm:bottom-6"
    >
      <div className="flex items-center gap-2">
        <Icon
          aria-hidden="true"
          className={`size-4 text-primary ${Icon === LoaderCircle ? 'motion-safe:animate-spin' : ''}`}
        />
        <span className="text-sm font-semibold">ZipVoice</span>
        <Badge role="status" variant="secondary">
          {t(`chat.readAloud.${status}`)}
        </Badge>
        <Button
          className="ml-auto"
          size="xs"
          variant="outline"
          onClick={stopReadAloud}
        >
          <Square className="size-3" aria-hidden="true" />
          {t('chat.readAloud.stop')}
        </Button>
      </div>
      {status === 'downloading' && total ? (
        <>
          <Progress
            value={percent}
            className="h-1.5"
            aria-label={t('chat.readAloud.downloading')}
          />
          <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
            <span>
              {((loaded ?? 0) / 1e6).toFixed(1)} / {(total / 1e6).toFixed(1)} MB
            </span>
            <span>{percent}%</span>
          </div>
        </>
      ) : (
        <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
          <p className="line-clamp-2 min-w-0 flex-1 break-words">{text}</p>
          {count > 1 && (
            <span className="shrink-0 tabular-nums">
              {part} / {count}
            </span>
          )}
        </div>
      )}
      {status === 'blocked' && (
        <Button size="sm" variant="secondary" onClick={resumeReadAloud}>
          <Play className="size-3.5" />
          {t('chat.speech.resume')}
        </Button>
      )}
    </Card>
  );
}

export function ReadAloudAction({ text }: { text: string }) {
  const { t } = useTranslation();
  const id = useId();
  const active = useSyncExternalStore(
    subscribeReadAloud,
    () => getReadAloud()?.id === id,
    () => false,
  );
  const [container, setContainer] = useState<HTMLElement | null>(null);
  useEffect(
    () => () => {
      if (getReadAloud()?.id === id) stopReadAloud();
    },
    [id],
  );
  useEffect(() => {
    if (!active) return;
    window.addEventListener('pagehide', stopReadAloud);
    return () => window.removeEventListener('pagehide', stopReadAloud);
  }, [active]);
  const label = t(active ? 'chat.readAloud.stop' : 'chat.readAloud.action');
  return (
    <>
      <MessageAction
        className="size-7 text-muted-foreground"
        label={label}
        tooltip={label}
        aria-pressed={active}
        onClick={(event) => {
          if (active) return stopReadAloud();
          setContainer(
            event.currentTarget.closest<HTMLElement>('[role="dialog"]') ??
              document.body,
          );
          startReadAloud(id, text, (notice) => {
            if (notice === 'uncached' || notice === 'empty')
              toast.info(t(`chat.readAloud.${notice}`));
            else toast.error(t(`chat.readAloud.${notice}`));
          });
        }}
      >
        {active ? (
          <Square className="size-3.5" />
        ) : (
          <Volume2 className="size-3.5" />
        )}
      </MessageAction>
      {active && container && createPortal(<ReadAloudPanel />, container)}
    </>
  );
}
