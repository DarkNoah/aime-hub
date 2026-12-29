import type { MemberProfile } from '@aime/shared/group-chats';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';

export function MemberAvatar({
  member,
  label,
  size = 'default',
  fallbackClassName,
}: {
  member?: MemberProfile;
  label: string;
  size?: 'sm' | 'default';
  fallbackClassName?: string;
}) {
  return (
    <Avatar size={size} title={label} aria-label={label}>
      {member?.image && <AvatarImage src={member.image} alt="" />}
      <AvatarFallback className={fallbackClassName}>
        {label.slice(0, 1).toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}
