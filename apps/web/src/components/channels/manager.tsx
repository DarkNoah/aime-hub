import { MessagesSquare, Send } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChannelScope } from '@aime/shared/channels';
import { pluginManifests } from '@/features/plugins/generated';
import { api } from '@/lib/rpc';
import { ChannelCard } from './channel-card';
import { TelegramForm } from './telegram-form';
import { WeixinForm } from './weixin-form';
import { WebhookConnections } from './webhook-connections';

const loadTelegram: typeof api.channels.get = (...args) =>
  api.channels.get(...args);
const loadWeixin: typeof api.channels.getWeixin = (...args) =>
  api.channels.getWeixin(...args);

export function ChannelsManager({ projectId, pluginId }: ChannelScope) {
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
    <div
      key={JSON.stringify([projectId, pluginId])}
      className="min-w-0 space-y-3"
    >
      <p className="text-sm text-muted-foreground">{description}</p>
      <ChannelCard
        scope={{ projectId, pluginId }}
        name="Telegram"
        description={t('channels.telegramDescription')}
        hint={t('channels.description')}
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
        hint={t('channels.weixinHint')}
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
      <WebhookConnections scope={{ projectId, pluginId }} />
    </div>
  );
}
