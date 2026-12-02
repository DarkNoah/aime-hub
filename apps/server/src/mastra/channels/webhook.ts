import type { Agent, AgentExecutionOptions } from '@mastra/core/agent';
import type { SendNotificationSignalInput } from '@mastra/core/notifications';
import {
  WebhookSignalProvider,
  type SignalProviderTarget,
} from '@mastra/core/signals';
import type { MastraModelOutput } from '@mastra/core/stream';
import type { RunInput } from '@aime/shared/threads';

export type ChannelWebhookEvent = {
  connectionId: string;
  kind: string;
  payload: unknown;
};

// The durable subscription is the channel's database binding. Recreate the SDK
// subscription for the authenticated request, including after a server restart.
export async function sendChannelWebhook(
  agent: Agent,
  target: SignalProviderTarget,
  event: ChannelWebhookEvent,
  input: RunInput,
  options: AgentExecutionOptions,
  consume: (output: MastraModelOutput<unknown>) => void,
) {
  class ChannelProvider extends WebhookSignalProvider {
    // Mastra's generic provider drops the idle stream options and wake output.
    // Use the same author, tools and stream observer as a normal channel turn.
    protected override async notify(
      notification: SendNotificationSignalInput,
      destination: SignalProviderTarget,
    ) {
      const result = await agent.sendNotificationSignal(notification, {
        ...destination,
        ifIdle: { streamOptions: { ...options, untilIdle: true } },
      });
      const accepted = await result.accepted;
      if (accepted?.action === 'wake') consume(accepted.output);
      else if (accepted?.action !== 'deliver') {
        throw new Error('Webhook notification was not accepted by the thread');
      }
    }
  }

  const provider = new ChannelProvider({
    extractResourceId: () => event.connectionId,
    buildNotification: (payload) => ({
      source: 'webhook',
      kind: event.kind,
      priority: 'urgent',
      summary: input.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n\n'),
      payload,
      dedupeKey: input.id,
      metadata: {
        channelWebhook: true,
        clientMessageId: input.id,
        createdBy: input.createdBy,
        chatSettings: {
          agentId: input.agentId,
          model: input.model,
          reasoningEffort: input.reasoningEffort,
        },
      },
    }),
  });
  provider.subscribeThread(target, event.connectionId);
  const { body } = await provider.handleWebhook({
    body: event.payload,
    headers: {},
  });
  if (
    !body ||
    typeof body !== 'object' ||
    !('matched' in body) ||
    body.matched !== 1
  )
    throw new Error('Webhook notification delivery failed');
}
