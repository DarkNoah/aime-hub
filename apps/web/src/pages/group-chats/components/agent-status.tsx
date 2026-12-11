import { useTranslation } from 'react-i18next';
import type { GroupChatAgent } from '@aime/shared/group-chats';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { LoaderCircle, RotateCcw, Square } from 'lucide-react';
import type { ReactNode } from 'react';

export function AgentRunButton({
  agent,
  pending,
  onAction,
}: {
  agent: GroupChatAgent;
  pending: boolean;
  onAction: (agent: GroupChatAgent, action: 'retry' | 'stop') => void;
}) {
  const { t } = useTranslation();
  if (!agent.enabled || agent.status === 'idle') return null;
  const retry = agent.status === 'failed';
  const Icon = pending ? LoaderCircle : retry ? RotateCcw : Square;
  const label = t(retry ? 'groupChat.retryAgent' : 'groupChat.stopAgent', {
    name: agent.name,
  });
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={pending}
      aria-label={label}
      title={label}
      onClick={() => onAction(agent, retry ? 'retry' : 'stop')}
    >
      <Icon
        className={pending ? 'motion-safe:animate-spin' : undefined}
        aria-hidden="true"
      />
      {t(retry ? 'chat.retry' : 'groupChat.stop')}
    </Button>
  );
}

export function WorkingAgents({
  agents,
  renderAction,
}: {
  agents: GroupChatAgent[];
  renderAction: (agent: GroupChatAgent) => ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div role="status" className="flex min-w-0 flex-wrap items-center gap-1">
      <span className="me-0.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground">
        <span
          aria-hidden="true"
          className="size-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse"
        />
        {t('groupChat.status.running')}
      </span>
      {agents.map((agent) => (
        <span
          key={agent.id}
          className="inline-flex max-w-full min-w-0 items-center gap-1"
        >
          <Badge
            variant="secondary"
            className="min-w-0 shrink bg-emerald-500/10 px-1.5 py-0 text-[11px] leading-4 wrap-anywhere whitespace-normal text-emerald-800 dark:text-emerald-300"
          >
            {agent.name}
          </Badge>
          {renderAction(agent)}
        </span>
      ))}
    </div>
  );
}

export function AgentStatus({ agent }: { agent: GroupChatAgent }) {
  const { t } = useTranslation();
  return (
    <Badge
      variant={
        agent.enabled && agent.status === 'failed' ? 'destructive' : 'secondary'
      }
    >
      {t(
        !agent.enabled
          ? 'groupChat.status.disabled'
          : `groupChat.status.${agent.status}`,
      )}
    </Badge>
  );
}
