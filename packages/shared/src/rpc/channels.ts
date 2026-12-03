import { type } from '@orpc/contract';
import { z } from 'zod';
import {
  channelScopeSchema,
  channelTargetSchema,
  telegramSettingsSchema,
  weixinSettingsSchema,
  webhookEndpointIdSchema,
  webhookSettingsSchema,
  webhookConnectionSchema,
  type WebhookConnection,
  type WeixinConnection,
  type WeixinLoginStatus,
  type TelegramConnection,
} from '../channels.js';
import { procedure } from './base.js';

const scoped = z.object({ scope: channelScopeSchema });
const scopedConnection = scoped.extend({ connectionId: z.uuid() });
const localChannel = procedure.meta({ localApi: true });
export const channelsContract = {
  get: procedure.input(scoped).output(type<TelegramConnection | null>()),
  getWebhook: procedure.input(scoped).output(type<WebhookConnection | null>()),
  listWebhooks: localChannel
    .route({
      summary: '列出指定范围的 Webhook 连接',
      description:
        'scope 为空对象时使用个人范围，或指定 projectId、pluginId 之一。返回连接 ID、设置和接收路径。',
    })
    .input(scoped)
    .output(z.array(webhookConnectionSchema)),
  createWebhook: localChannel
    .route({
      summary: '创建 Webhook 连接',
      description:
        '首次创建须传 data.secret。可用 endpointId 指定接收地址末段，已占用时返回 409。同一次创建重试时复用 requestId，返回已创建的连接。',
    })
    .input(
      scoped.extend({
        requestId: z.uuid(),
        endpointId: webhookEndpointIdSchema.optional(),
        data: webhookSettingsSchema,
      }),
    )
    .output(webhookConnectionSchema),
  saveWebhook: localChannel
    .route({
      summary: '修改 Webhook 的名称、启用状态、目标或密钥',
      description:
        '从列表选取 connectionId。提交 enabled 和目标 target，省略 secret 保留已有密钥。省略 connectionId 会操作旧版默认连接。',
    })
    .input(
      scoped.extend({
        connectionId: z.uuid().optional(),
        data: webhookSettingsSchema,
      }),
    )
    .output(webhookConnectionSchema),
  removeWebhook: localChannel
    .route({
      summary: '删除指定的 Webhook 连接',
      description:
        '传入列表返回的 connectionId，删除后其接收地址立即失效。省略 connectionId 会操作旧版默认连接。',
      successStatus: 204,
    })
    .input(scoped.extend({ connectionId: z.uuid().optional() }))
    .output(type<void>()),
  triggerWebhook: localChannel
    .route({
      summary: '向当前用户配置的 Webhook 投递 JSON 事件',
      description:
        '使用已启用的连接及其绑定目标。同一连接内复用 deliveryId 会去重。返回接收回执。',
    })
    .input(
      scopedConnection.extend({
        deliveryId: z.string().trim().min(1).max(256),
        kind: z.string().trim().min(1).max(128).default('event'),
        payload: z.json(),
      }),
    )
    .output(z.object({ accepted: z.literal(true), duplicate: z.boolean() })),
  threads: localChannel
    .route({ summary: '查询 Webhook 可绑定的聊天线程' })
    .input(scoped)
    .output(z.array(z.object({ id: z.string(), title: z.string() }))),
  getTarget: procedure.input(scopedConnection).output(channelTargetSchema),
  setTarget: procedure
    .input(scopedConnection.extend({ target: channelTargetSchema }))
    .output(channelTargetSchema),
  getWeixin: procedure.input(scoped).output(type<WeixinConnection | null>()),
  startWeixinLogin: procedure
    .input(scoped)
    .output(type<{ qr: string; ticket: string }>()),
  checkWeixinLogin: procedure
    .input(
      scoped.extend({
        ticket: z.string().max(16_384),
        pin: z.string().max(16).optional(),
      }),
    )
    .output(type<WeixinLoginStatus>()),
  saveWeixin: procedure
    .input(scoped.extend({ data: weixinSettingsSchema }))
    .output(type<WeixinConnection>()),
  removeWeixin: procedure.input(scoped).output(type<void>()),
  saveTelegram: procedure
    .input(scoped.extend({ data: telegramSettingsSchema }))
    .output(type<TelegramConnection>()),
  registerTelegram: procedure.input(scoped).output(type<void>()),
  removeTelegram: procedure.input(scoped).output(type<void>()),
};
