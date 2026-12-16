import { useTranslation } from 'react-i18next';
import type { GroupChatAgent } from '@aime/shared/group-chats';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import { ChevronDown, LoaderCircle, RotateCcw, Square } from 'lucide-react';
import type { ReactNode } from 'react';

export function AgentRunButton({
  agent,
  compact = false,
  pending,
  onAction,
}: {
  agent: GroupChatAgent;
  compact?: boolean;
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
      variant={compact ? 'ghost' : 'outline'}
      size={compact ? 'icon-xs' : 'xs'}
      className={
        compact
          ? 'rounded-full hover:bg-destructive/10 hover:text-destructive focus-visible:ring-inset'
          : undefined
      }
      disabled={pending}
      aria-label={label}
      title={label}
      onClick={() => onAction(agent, retry ? 'retry' : 'stop')}
    >
      <Icon
        className={cn(
          pending && 'motion-safe:animate-spin',
          compact && !pending && !retry && 'size-2.5 fill-current',
        )}
        aria-hidden="true"
      />
      {!compact && t(retry ? 'chat.retry' : 'groupChat.stop')}
    </Button>
  );
}

// The room switcher and member controls leave different amounts of space.
const inlineAgentWidths = [
  '@[13rem]/activity:inline-flex',
  '@[23rem]/activity:inline-flex',
  '@[32rem]/activity:inline-flex',
];

export function WorkingAgents({
  agents,
  renderAction,
}: {
  agents: GroupChatAgent[];
  renderAction: (agent: GroupChatAgent, compact?: boolean) => ReactNode;
}) {
  const { t } = useTranslation();
  const label = `${t('groupChat.status.running')} (${agents.length})`;
  return (
    <div
      role="status"
      className="@container/activity flex min-w-0 flex-1 items-center gap-1.5"
    >
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-9 gap-1.5 text-muted-foreground tabular-nums data-[state=open]:bg-accent sm:h-8"
          >
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse"
            />
            {label}
            <ChevronDown aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-label={label}
          collisionPadding={8}
          className="max-w-[calc(100vw-1rem)] p-1"
        >
          <ScrollArea
            viewportProps={{
              tabIndex: 0,
              className:
                'max-h-[min(20rem,calc(var(--radix-popover-content-available-height)-1rem))] [&>div]:block!',
            }}
          >
            <ul className="divide-y px-2">
              {agents.map((agent) => (
                <li
                  key={agent.id}
                  className="flex items-center gap-3 py-2 text-xs"
                >
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {agent.name}
                  </span>
                  {renderAction(agent)}
                </li>
              ))}
            </ul>
          </ScrollArea>
        </PopoverContent>
      </Popover>
      {agents.slice(0, inlineAgentWidths.length).map((agent, index) => (
        <Badge
          key={agent.id}
          variant="secondary"
          className={cn(
            'hidden h-6 min-w-0 max-w-48 shrink gap-0 bg-emerald-500/10 py-0 text-emerald-800 has-[button]:pe-0 dark:text-emerald-300',
            inlineAgentWidths[index],
          )}
        >
          <span className="truncate" title={agent.name}>
            {agent.name}
          </span>
          {renderAction(agent, true)}
        </Badge>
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
