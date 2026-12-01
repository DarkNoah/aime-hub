import { Link, linkOptions } from '@tanstack/react-router';
import { Cable } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChannelScope } from '@aime/shared/channels';
import { Button } from '@/components/ui/button';

export function ChannelsLink({
  projectId,
  pluginId,
  compact,
}: ChannelScope & { compact?: boolean }) {
  const { t } = useTranslation();
  const destination = projectId
    ? linkOptions({
        to: '/projects/$projectId/channels',
        params: { projectId },
      })
    : pluginId
      ? linkOptions({ to: '/plugins/$pluginId/channels', params: { pluginId } })
      : linkOptions({ to: '/channels' });

  return (
    <Button
      asChild
      variant={compact ? 'ghost' : 'outline'}
      size={compact ? 'icon-sm' : 'default'}
    >
      <Link
        {...destination}
        aria-label={t('channels.heading')}
        title={compact ? t('channels.heading') : undefined}
      >
        <Cable />
        {!compact && t('channels.heading')}
      </Link>
    </Button>
  );
}
