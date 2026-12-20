import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Bot,
  ChevronRight,
  FileText,
  MessageSquare,
  PencilLine,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type {
  ChatToolDetail,
  ChatToolSummary,
  ChatTurnSummary,
  ToolCategory,
} from '@aime/shared/chat-turns';
import {
  ChainOfThought,
  ChainOfThoughtContent,
  ChainOfThoughtHeader,
  ChainOfThoughtStep,
} from '@/components/ai-elements/chain-of-thought';
import { getStatusBadge } from '@/components/ai-elements/tool';
import { Badge } from '@/components/ui/badge';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { ChatToolAttachments } from './chat-tool-attachments';
import { useMessagePreview } from './message-preview/context';
import { ChatMessagePreview } from './message-preview/chat-message-preview';
import type { ToolSelection } from './message-preview/selection';

const icons = {
  read: FileText,
  write: PencilLine,
  search: Search,
  execute: Terminal,
  generate: Sparkles,
  interact: MessageSquare,
  delegate: Bot,
  other: Wrench,
} satisfies Record<ToolCategory, LucideIcon>;

export function ChatToolChain({
  steps,
  media,
  turn,
  threadId,
}: {
  steps: ChatToolSummary[];
  media: ChatToolDetail[];
  turn: ChatTurnSummary;
  threadId: string;
}) {
  const { t } = useTranslation();
  const openPreview = useMessagePreview();
  const [open, setOpen] = useState(false);
  const [local, setLocal] = useState<ToolSelection | null>(null);
  const selected =
    local && steps.find((step) => step.toolCallId === local.toolCallId);
  const running = steps.filter((step) => !step.state.startsWith('output-'));
  const failed = steps.filter(
    (step) => step.state === 'output-error' || step.state === 'output-denied',
  ).length;
  const current = running.at(-1) ?? steps.at(-1)!;

  function preview(toolCallId: string) {
    const target: ToolSelection = {
      kind: 'detail',
      toolCallId,
      turnId: turn.id,
      messageId: turn.assistant!.id,
      cursor: turn.cursor,
    };
    if (openPreview) openPreview(target);
    else setLocal(target);
  }

  return (
    <>
      <ChainOfThought
        open={open}
        onOpenChange={setOpen}
        className="@container/chain my-1 min-w-0 space-y-1"
        data-chat-tool-chain={steps[0].toolCallId}
      >
        <ChainOfThoughtHeader className="min-h-9 rounded-md px-1 hover:bg-muted/50 [&>span]:min-w-0 [&>svg]:shrink-0">
          <span className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-xs font-medium">
              {t('chat.toolChain', { count: steps.length })}
            </span>
            <span
              className="min-w-0 flex-1 truncate text-xs"
              title={current.displayDescription}
            >
              {!open && (
                <span className="hidden @[24rem]/chain:inline">
                  {current.name} {current.displayDescription}
                </span>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1" role="status">
              {running.length > 0 && (
                <Badge variant="secondary" className="gap-1 text-xs">
                  <span className="size-1.5 rounded-full bg-blue-500 motion-safe:animate-pulse" />
                  {t('chat.toolChain.running')} {running.length}
                </Badge>
              )}
              {failed > 0 && (
                <Badge variant="destructive" className="text-xs">
                  {t('chat.toolChain.failed')} {failed}
                </Badge>
              )}
              {!running.length && !failed && (
                <Badge
                  variant="outline"
                  className="text-xs text-muted-foreground"
                >
                  {t('chat.toolChain.success')}
                </Badge>
              )}
            </span>
          </span>
        </ChainOfThoughtHeader>
        <ChainOfThoughtContent className="mt-0 space-y-0 px-1 pb-1">
          {open &&
            steps.map((step) => (
              <ChainOfThoughtStep
                key={step.toolCallId}
                icon={icons[step.category] ?? Wrench}
                status={
                  step.state.startsWith('output-')
                    ? 'complete'
                    : step.state === 'input-streaming'
                      ? 'pending'
                      : 'active'
                }
                className="[&>div:first-child]:mt-2.5 last:[&>div:first-child>div]:hidden"
                label={
                  <button
                    type="button"
                    data-chat-tool={step.toolCallId}
                    data-state={step.state}
                    data-category={step.category}
                    className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs outline-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => preview(step.toolCallId)}
                  >
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 leading-5">
                      <span
                        className="max-w-full truncate font-medium text-foreground"
                        title={step.name}
                      >
                        {step.name}
                      </span>
                      {step.displayDescription && (
                        <span
                          className="min-w-0 flex-1 basis-32 truncate text-muted-foreground"
                          title={step.displayDescription}
                        >
                          {step.displayDescription}
                        </span>
                      )}
                    </span>
                    {getStatusBadge(step.state)}
                    <ChevronRight className="size-3.5 shrink-0" aria-hidden />
                  </button>
                }
              />
            ))}
        </ChainOfThoughtContent>
      </ChainOfThought>
      {!!media.length && (
        <ChatToolAttachments tools={media} threadId={threadId} />
      )}
      {local && selected && (
        <Sheet
          open
          onOpenChange={(open) => {
            if (!open) setLocal(null);
          }}
        >
          <SheetContent showCloseButton={false} className="gap-0">
            <SheetTitle className="sr-only">{selected.name}</SheetTitle>
            <ChatMessagePreview
              selection={local}
              part={{ type: 'data-tool-summary', data: selected }}
              threadId={threadId}
              onClose={() => setLocal(null)}
            />
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}
