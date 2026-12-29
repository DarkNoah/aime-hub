import { useTranslation } from 'react-i18next';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { cn } from '@/lib/utils';
import { roomParticipantStyles } from './room-participant-styles';

export function RoomAgentAvatar({
  name,
  image,
  className,
  external = false,
  onMention,
}: {
  name: string;
  image?: string;
  className?: string;
  external?: boolean;
  onMention?: () => void;
}) {
  const { t } = useTranslation();
  const { icon: Icon, color } =
    roomParticipantStyles[external ? 'a2a' : 'agent'];
  const avatar = (
    <Avatar
      title={name}
      aria-label={onMention ? undefined : name}
      className={cn('rounded-md', className)}
    >
      {image && <AvatarImage src={image} alt="" className="object-cover" />}
      <AvatarFallback className={cn('rounded-none', color)}>
        <Icon className="size-4" aria-hidden="true" />
      </AvatarFallback>
    </Avatar>
  );
  return onMention ? (
    <button
      type="button"
      onClick={onMention}
      aria-label={t('groupChat.mentionNamed', { name })}
      title={t('groupChat.mentionNamed', { name })}
      className="h-fit shrink-0 rounded-md outline-none transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {avatar}
    </button>
  ) : (
    avatar
  );
}
