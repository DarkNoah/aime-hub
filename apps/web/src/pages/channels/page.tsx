import { Link, useParams } from '@tanstack/react-router';
import { ArrowLeft, MessagesSquare, Send, Webhook } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '@/components/page-header';
import { Button } from '@/components/ui/button';
import { pluginManifests } from '@/features/plugins/generated';
import { api } from '@/lib/rpc';
import { ChannelCard } from './channel-card';
import { TelegramForm } from './telegram-form';
import { WeixinForm } from './weixin-form';
import { WebhookForm } from './webhook-form';

const loadTelegram: typeof api.channels.get = (...args) =>
  api.channels.get(...args);
const loadWeixin: typeof api.channels.getWeixin = (...args) =>
  api.channels.getWeixin(...args);
const loadWebhook: typeof api.channels.getWebhook = (...args) =>
  api.channels.getWebhook(...args);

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
      <div
        key={JSON.stringify([projectId, pluginId])}
        className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
      >
        <ChannelCard
          scope={{ projectId, pluginId }}
          name="Telegram"
          description={t('channels.telegramDescription')}
          dialogDescription={t('channels.description')}
          icon={
            <span
              aria-hidden
              className="flex size-10 items-center justify-center rounded-xl bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300"
            >
              <Send className="size-5" />
            </span>
          }
          load={loadTelegram}
          Form={TelegramForm}
        />
        <ChannelCard
          scope={{ projectId, pluginId }}
          name={t('channels.weixinName')}
          description={t('channels.weixinDescription')}
          dialogDescription={t('channels.weixinHint')}
          icon={
            <span
              aria-hidden
              className="flex size-10 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
            >
              <MessagesSquare className="size-5" />
            </span>
          }
          load={loadWeixin}
          Form={WeixinForm}
          needsLogin={(connection) => connection.needsLogin}
        />
        <ChannelCard
          scope={{ projectId, pluginId }}
          name="Webhook"
          description={t('channels.webhookDescription')}
          dialogDescription={t('channels.webhookHint')}
          icon={
            <span
              aria-hidden
              className="flex size-10 items-center justify-center rounded-xl bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300"
            >
              <Webhook className="size-5" />
            </span>
          }
          load={loadWebhook}
          Form={WebhookForm}
        />
      </div>
    </div>
  );
}
