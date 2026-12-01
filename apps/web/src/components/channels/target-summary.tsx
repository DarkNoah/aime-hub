import { MessageSquare, MessagesSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChannelTarget } from '@aime/shared/channels';

export function ChannelTargetSummary({ target }: { target: ChannelTarget }) {
  const { t } = useTranslation();
  const thread = target.type === 'thread';
  const Icon = thread ? MessageSquare : MessagesSquare;
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span>
        <span className="sr-only">{t('channels.target')} </span>
        {t(thread ? 'channels.thread' : 'channels.room')}
      </span>
    </div>
  );
}
