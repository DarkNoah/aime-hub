import { Link, useParams } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '@/components/page-header';
import { Button } from '@/components/ui/button';
import { pluginManifests } from '@/features/plugins/generated';
import { TelegramCard } from './telegram-card';

export function ChannelsPage() {
  const { projectId, pluginId } = useParams({ strict: false });
  const { t } = useTranslation();
  const description = pluginId
    ? t('channels.pluginDescription', {
        name:
          pluginManifests.find((plugin) => plugin.id === pluginId)?.name ??
          pluginId,
      })
    : t(
        projectId
          ? 'channels.projectDescription'
          : 'channels.personalDescription',
      );

  return (
    <div className="space-y-6">
      {projectId && (
        <Button asChild variant="ghost" size="sm">
          <Link to="/projects/$projectId" params={{ projectId }}>
            <ArrowLeft />
            {t('projects.dashboard')}
          </Link>
        </Button>
      )}
      {pluginId && (
        <Button asChild variant="ghost" size="sm">
          <Link to="/group-chats/plugins/$pluginId" params={{ pluginId }}>
            <ArrowLeft />
            {t('groupChat.heading')}
          </Link>
        </Button>
      )}
      <PageHeader title={t('channels.heading')} description={description} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <TelegramCard
          key={JSON.stringify([projectId, pluginId])}
          projectId={projectId}
          pluginId={pluginId}
        />
      </div>
    </div>
  );
}
