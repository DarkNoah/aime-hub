import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  defaultChannelTarget,
  type ChannelScope,
  type ChannelTarget,
} from '@aime/shared/channels';
import { api } from '@/lib/rpc';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

type ThreadOption = { id: string; title: string };

export function ChannelTargetField({
  scope,
  value,
  onChange,
  disabled = false,
}: {
  scope: ChannelScope;
  value: ChannelTarget;
  onChange: (value: ChannelTarget) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const lastThreadId = useRef<string | undefined>(undefined);
  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor={id + '-target'}>{t('channels.target')}</Label>
        <Select
          value={value.type}
          onValueChange={(type) => {
            if (value.type === 'thread') lastThreadId.current = value.threadId;
            onChange(
              type === 'thread'
                ? { type: 'thread', threadId: lastThreadId.current }
                : defaultChannelTarget,
            );
          }}
          disabled={disabled}
        >
          <SelectTrigger id={id + '-target'} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="room">{t('channels.room')}</SelectItem>
            <SelectItem value="thread">{t('channels.thread')}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {value.type === 'thread' && (
        <ThreadSelect
          id={id + '-thread'}
          scope={scope}
          threadId={value.threadId ?? ''}
          onChange={(threadId) =>
            onChange({ type: 'thread', threadId: threadId || undefined })
          }
          disabled={disabled}
        />
      )}
    </>
  );
}

function ThreadSelect({
  id,
  scope: { projectId, pluginId },
  threadId,
  onChange,
  disabled,
}: {
  id: string;
  scope: ChannelScope;
  threadId: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [threads, setThreads] = useState<ThreadOption[]>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api.channels
      .threads(
        { scope: { projectId, pluginId } },
        { signal: controller.signal },
      )
      .then((result) => {
        if (!controller.signal.aborted) {
          setThreads(result);
          setError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [projectId, pluginId, attempt]);
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t('channels.thread')}</Label>
      <Select
        value={threadId || 'auto'}
        onValueChange={(v) => onChange(v === 'auto' ? '' : v)}
        disabled={disabled}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="auto">{t('channels.autoThread')}</SelectItem>
          {threadId && !threads?.some((item) => item.id === threadId) && (
            <SelectItem value={threadId} disabled>
              {threadId}
            </SelectItem>
          )}
          {threads?.map((item) => (
            <SelectItem value={item.id} key={item.id}>
              {item.title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
        >
          {t('channels.threadLoadError')}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('chat.retry')}
          </Button>
        </div>
      )}
    </div>
  );
}
