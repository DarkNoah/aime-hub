import { type } from '@orpc/contract';
import { z } from 'zod';
import { procedure, id, threadId, page, perPage } from './base.js';
import {
  chatSettingsSchema,
  createThreadSchema,
  threadResultReceiptSchema,
  type ThreadResultReceipt,
  runInputSchema,
  updateThreadSchema,
  toolResponseSchema,
  askUserAnswerSchema,
  updateQueuedMessageSchema,
  moveQueuedMessageSchema,
  type QueuedMessageDetail,
  type ChatSettings,
  type ChatSkill,
  type ThreadList,
  type ThreadSearchPage,
  type ThreadSummary,
  type MessagePage,
  type ThreadBackgroundTask,
  type ThreadCommandSession,
} from '../threads.js';
import type { UIMessage } from 'ai';
import type {
  ChatTurnDetail,
  ChatTurnPage,
  ChatTurnSnapshot,
  ChatToolDetail,
} from '../chat-turns.js';
import { browserContract } from './browser.js';

export const threadsContract = {
  browser: browserContract,
  archived: procedure
    .route({
      method: 'GET',
      path: '/threads/archived',
      inputStructure: 'detailed',
    })
    .output(type<ThreadSummary[]>()),
  restore: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/restore',
      inputStructure: 'detailed',
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<ThreadSummary>()),
  removeArchived: procedure
    .route({
      method: 'DELETE',
      path: '/threads/archived/{threadId}',
      inputStructure: 'detailed',
      successStatus: 204,
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<void>()),
  search: procedure
    .route({
      method: 'GET',
      path: '/threads/search',
      inputStructure: 'detailed',
    })
    .input(
      z.object({
        query: z.object({
          keyword: z.string().trim().min(1).max(200),
          projectId: threadId.optional(),
          page,
        }),
      }),
    )
    .output(type<ThreadSearchPage>()),
  list: procedure
    .meta({ localApi: true })
    .route({
      method: 'GET',
      path: '/threads',
      inputStructure: 'detailed',
      summary: '列出当前用户的个人或指定项目线程',
    })
    .input(
      z.object({
        query: z.object({
          page,
          perPage: perPage.default(10),
          projectId: threadId.optional(),
          plugin: createThreadSchema.shape.plugin,
        }),
      }),
    )
    .output(type<ThreadList>()),
  create: procedure
    .meta({ localApi: true })
    .route({
      method: 'POST',
      path: '/threads',
      inputStructure: 'detailed',
      successStatus: 201,
      summary: '创建线程，不自动发送消息',
    })
    .input(z.object({ body: createThreadSchema }))
    .output(type<ThreadSummary>()),
  get: procedure
    .meta({ localApi: true })
    .route({
      method: 'GET',
      path: '/threads/{threadId}',
      summary:
        '读取线程状态和最近 20 轮展示消息，保留全部用户消息和助手文本，点击工具时通过 toolDetail 加载单次调用详情；较早轮次通过 history 的 summary 视图读取',
      description:
        '一次性线程的创建方读取成功结果时可获得 resultReceipt。内置本机 API 脚本自动确认领取；直接调用 HTTP 时先保存所需结果，再提交回执。',
      inputStructure: 'detailed',
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<ChatTurnSnapshot & { resultReceipt?: ThreadResultReceipt }>()),
  acknowledgeResult: procedure
    .meta({ localApi: true })
    .route({
      method: 'POST',
      path: '/threads/{threadId}/acknowledge-result',
      inputStructure: 'detailed',
      summary: '创建方确认已领取一次性线程的结果，按现有规则清理线程',
      description:
        '传入 threads.get 返回的 resultReceipt。内置本机 API 脚本在收到结果后自动确认。',
      successStatus: 204,
    })
    .input(
      z.object({
        params: z.object({ threadId }),
        body: threadResultReceiptSchema,
      }),
    )
    .output(type<void>()),
  summary: procedure
    .meta({ localApi: true })
    .route({
      method: 'GET',
      path: '/threads/{threadId}/summary',
      summary: '仅读取线程状态和设置，不加载消息历史',
      inputStructure: 'detailed',
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<ThreadSummary>()),
  update: procedure
    .route({
      method: 'PATCH',
      path: '/threads/{threadId}',
      inputStructure: 'detailed',
    })
    .input(
      z.object({ params: z.object({ threadId }), body: updateThreadSchema }),
    )
    .output(type<ThreadSummary>()),
  remove: procedure
    .route({
      method: 'DELETE',
      path: '/threads/{threadId}',
      inputStructure: 'detailed',
      successStatus: 204,
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<void>()),
  skills: procedure
    .route({
      method: 'GET',
      path: '/threads/skills',
      inputStructure: 'detailed',
    })
    .input(
      z.object({
        query: z
          .object({
            threadId: threadId.optional(),
            projectId: threadId.optional(),
          })
          .strict(),
      }),
    )
    .output(type<ChatSkill[]>()),
  preferences: procedure
    .route({
      method: 'GET',
      path: '/threads/preferences',
      inputStructure: 'detailed',
    })
    .output(type<ChatSettings>()),
  savePreferences: procedure
    .route({
      method: 'PUT',
      path: '/threads/preferences',
      inputStructure: 'detailed',
    })
    .input(z.object({ body: chatSettingsSchema }))
    .output(type<ChatSettings>()),
  history: procedure
    .meta({ localApi: true })
    .route({
      method: 'GET',
      path: '/threads/{threadId}/history',
      summary: '分页读取消息历史或轮次摘要',
      inputStructure: 'detailed',
    })
    .input(
      z.object({
        params: z.object({ threadId }),
        query: z.object({
          page,
          anchor: z.iso.datetime().optional(),
          view: z.enum(['full', 'summary']).default('full'),
          cursor: z.string().optional(),
        }),
      }),
    )
    .output(type<MessagePage<UIMessage> | ChatTurnPage>()),
  turn: procedure
    .meta({ localApi: true })
    .route({
      method: 'GET',
      path: '/threads/{threadId}/turns/{turnId}',
      summary: '读取指定轮次的详情',
      inputStructure: 'detailed',
    })
    .input(
      z.object({
        params: z.object({ threadId, turnId: id }),
        query: z.object({ cursor: z.string().optional() }),
      }),
    )
    .output(type<ChatTurnDetail>()),
  toolDetail: procedure
    .meta({ localApi: true })
    .route({
      method: 'GET',
      path: '/threads/{threadId}/turns/{turnId}/tools/{toolCallId}',
      summary: '按需读取单次工具调用的输入、输出和状态',
      inputStructure: 'detailed',
    })
    .input(
      z.object({
        params: z.object({ threadId, turnId: id, toolCallId: z.string() }),
        query: z.object({ cursor: z.string().optional() }),
      }),
    )
    .output(type<ChatToolDetail>()),
  taskDetail: procedure
    .route({
      method: 'GET',
      path: '/threads/{threadId}/task-detail',
      summary: '预览后台任务或命令会话',
      inputStructure: 'detailed',
    })
    .input(
      z.object({
        params: z.object({ threadId }),
        query: z.object({
          kind: z.enum(['background', 'command']),
          id: z.string(),
        }),
      }),
    )
    .output(type<ThreadBackgroundTask | ThreadCommandSession>()),
  run: procedure
    .meta({ localApi: true })
    .route({
      method: 'POST',
      path: '/threads/{threadId}/messages',
      inputStructure: 'detailed',
      successStatus: 202,
      summary: '向线程发送消息',
      description:
        '先读取目标线程，沿用其 model、agentId、reasoningEffort，除非用户要求修改。每条新消息提供唯一 id 与 parts。运行中默认在下一步插入，传 isImmediate: false 则等当前轮结束。202 表示已接收，不代表回复完成。',
    })
    .input(z.object({ params: z.object({ threadId }), body: runInputSchema }))
    .output(type<ThreadSummary>()),
  stopSpeech: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/speech/stop',
      inputStructure: 'detailed',
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(z.void()),
  abort: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/abort',
      inputStructure: 'detailed',
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<ThreadSummary>()),
  retry: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/retry',
      inputStructure: 'detailed',
      successStatus: 202,
    })
    .input(
      z.object({
        params: z.object({ threadId }),
        body: chatSettingsSchema.optional(),
      }),
    )
    .output(type<ThreadSummary>()),
  continue: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/continue',
      inputStructure: 'detailed',
      successStatus: 202,
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<ThreadSummary>()),
  compact: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/compact',
      inputStructure: 'detailed',
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(z.object({ observed: z.boolean() })),
  clearGoal: procedure
    .route({
      method: 'DELETE',
      path: '/threads/{threadId}/goal',
      inputStructure: 'detailed',
      successStatus: 204,
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<void>()),
  cancelBackgroundTask: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/background-tasks/{taskId}/cancel',
      inputStructure: 'detailed',
      successStatus: 204,
    })
    .input(z.object({ params: z.object({ threadId, taskId: id }) }))
    .output(type<void>()),
  cleanupCommandSession: procedure
    .route({
      method: 'DELETE',
      path: '/threads/{threadId}/command-sessions/{sessionId}',
      inputStructure: 'detailed',
      successStatus: 204,
    })
    .input(
      z.object({
        params: z.object({
          threadId,
          sessionId: z.coerce.number().int().min(1).max(2_147_483_647),
        }),
      }),
    )
    .output(type<void>()),
  respondToTool: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/tool-interactions/{interactionId}',
      inputStructure: 'detailed',
      successStatus: 202,
    })
    .input(
      z.object({
        params: z.object({ threadId, interactionId: id }),
        body: toolResponseSchema,
      }),
    )
    .output(type<ThreadSummary>()),
  respondToQuestions: procedure
    .route({
      method: 'POST',
      path: '/threads/{threadId}/tool-interactions/{interactionId}/answers',
      inputStructure: 'detailed',
      successStatus: 202,
    })
    .input(
      z.object({
        params: z.object({ threadId, interactionId: id }),
        body: z.object({ answers: z.array(askUserAnswerSchema).min(1) }),
      }),
    )
    .output(type<ThreadSummary>()),
  queued: procedure
    .route({
      method: 'GET',
      path: '/threads/{threadId}/queue/{messageId}',
      inputStructure: 'detailed',
    })
    .input(z.object({ params: z.object({ threadId, messageId: id }) }))
    .output(type<QueuedMessageDetail>()),
  updateQueued: procedure
    .route({
      method: 'PATCH',
      path: '/threads/{threadId}/queue/{messageId}',
      inputStructure: 'detailed',
      successStatus: 204,
    })
    .input(
      z.object({
        params: z.object({ threadId, messageId: id }),
        body: updateQueuedMessageSchema,
      }),
    )
    .output(type<void>()),
  moveQueued: procedure
    .route({
      method: 'PATCH',
      path: '/threads/{threadId}/queue',
      inputStructure: 'detailed',
      successStatus: 204,
    })
    .input(
      z.object({
        params: z.object({ threadId }),
        body: moveQueuedMessageSchema,
      }),
    )
    .output(type<void>()),
  cancelQueued: procedure
    .route({
      method: 'DELETE',
      path: '/threads/{threadId}/queue/{messageId}',
      inputStructure: 'detailed',
      successStatus: 204,
    })
    .input(z.object({ params: z.object({ threadId, messageId: id }) }))
    .output(type<void>()),
  clearQueue: procedure
    .route({
      method: 'DELETE',
      path: '/threads/{threadId}/queue',
      inputStructure: 'detailed',
    })
    .input(z.object({ params: z.object({ threadId }) }))
    .output(type<ThreadSummary>()),
};
