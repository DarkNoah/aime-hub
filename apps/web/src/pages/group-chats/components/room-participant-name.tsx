import { useTranslation } from 'react-i18next';
import type { GroupChatMessage } from '@aime/shared/group-chats';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { roomParticipantStyles } from './room-participant-styles';

export function RoomParticipantName({
  name,
  kind,
  detail,
}: {
  name: string;
  kind: GroupChatMessage['senderKind'];
  detail?: string;
}) {
  const { t } = useTranslation();
  const { icon: Icon, color } = roomParticipantStyles[kind];
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
      <span
        className="max-w-48 truncate font-medium text-foreground"
        title={name}
      >
        {name}
      </span>
      <Badge variant="secondary" className={cn('px-1.5 py-0', color)}>
        <Icon aria-hidden="true" />
        {t(`groupChat.identity.${kind}`)}
      </Badge>
      {detail && (
        <span className="shrink-0 text-xs text-muted-foreground">{detail}</span>
      )}
    </span>
  );
}
