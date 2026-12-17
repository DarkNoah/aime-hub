import type {
  ThreadBackgroundTask,
  ThreadCommandSession,
} from '@aime/shared/threads';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ToolInput, ToolOutput } from '@/components/ai-elements/tool';
import { Badge } from '@/components/ui/badge';
import { commandRecord, parseCommandResult } from './command-data';
import { CommandInput } from './command-input';
import { CommandTerminal } from './command-terminal';
import { ExecPreview } from './exec';
import type { PreviewTask } from './selection';
import { useCommandOutput } from './use-command-output';

const taskStatuses = {
  running: 'chat.toolRunning',
  pending: 'chat.queuedLabel',
  suspended: 'chat.status.suspended',
  failed: 'chat.toolFailed',
  timed_out: 'chat.backgroundTaskTimedOut',
  completed: 'chat.toolDone',
  cancelled: 'chat.command.cancelled',
} as const;

function commandInput(session: ThreadCommandSession) {
  const { cmd, workdir, tty, login, shell, yield_time_ms, max_output_tokens } =
    session;
  return { cmd, workdir, tty, login, shell, yield_time_ms, max_output_tokens };
}

function progressText(task?: ThreadBackgroundTask) {
  const value = task?.lastOutput;
  const chunk = commandRecord(value);
  const output =
    chunk?.type === 'tool-output'
      ? (commandRecord(chunk.payload)?.output ?? value)
      : value;
  return typeof output === 'string'
    ? output
    : (JSON.stringify(output, null, 2) ?? '');
}

export function RunningTaskPreview({
  task,
  threadId,
}: {
  task: PreviewTask | null;
  threadId: string;
}) {
  const { t } = useTranslation();
  // A numeric handle disappears as soon as its owner reads the final result.
  // Keep the opened command visible until this preview closes.
  const [initialSession] = useState(() =>
    task && 'sessionId' in task ? task : null,
  );
  const item = task ?? initialSession;
  const session = item && 'sessionId' in item ? item : undefined;
  const background = item && 'toolName' in item ? item : undefined;
  const name = background?.toolName ?? 'exec_command';
  const shell = name === 'exec_command';
  const script = name === 'exec';
  const live = useCommandOutput(
    threadId,
    task && 'sessionId' in task
      ? task.sessionId
      : (shell || script) && task?.status === 'running'
        ? task.id
        : undefined,
  );
  if (!item || live.status === 'revoked')
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">
        {t('chat.backgroundTaskNotFound')}
      </p>
    );

  const result = shell ? parseCommandResult(background?.result) : null;
  const exitCode = session?.exitCode ?? result?.exitCode ?? live.exitCode;
  const running =
    !!task &&
    exitCode === undefined &&
    (task.status === 'running' ||
      task.status === 'starting' ||
      task.status === 'stopping');
  const failed =
    (exitCode !== undefined && exitCode !== 0) ||
    item.status === 'failed' ||
    item.status === 'timed_out';
  const showResult = result && (!result.truncated || !live.output);
  const output = showResult
    ? result.output
    : live.output || progressText(background);
  const terminal = (
    <>
      {running && live.status && (
        <p role="status" className="text-xs text-muted-foreground">
          {t(
            live.status === 'reconnecting'
              ? 'chat.commandSessions.reconnecting'
              : 'chat.command.outputUnavailable',
          )}
        </p>
      )}
      <CommandTerminal
        follow
        pending={running}
        title={t(running ? 'chat.command.liveOutput' : 'chat.toolResult')}
        output={output}
        empty={t(
          !running
            ? 'chat.command.noOutput'
            : shell
              ? 'chat.command.waiting'
              : 'chat.backgroundTaskWaiting',
        )}
      />
      {(showResult ? result.truncated : live.truncated) && (
        <p role="note" className="text-xs text-muted-foreground">
          {t(
            showResult
              ? 'chat.command.truncatedHint'
              : 'chat.command.outputTail',
          )}
        </p>
      )}
    </>
  );

  if (script && background && (running || background.status === 'completed')) {
    const tool = {
      type: 'dynamic-tool',
      toolName: name,
      toolCallId: background.toolCallId,
      input: background.args,
    } as const;
    return (
      <div className="p-4">
        <ExecPreview
          background
          part={
            running
              ? { ...tool, state: 'input-available' }
              : {
                  ...tool,
                  state: 'output-available',
                  output: background.result,
                }
          }
          liveOutput={running ? terminal : undefined}
        />
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto break-all text-sm font-medium">
          {session
            ? t('chat.commandSessions.session', { id: session.sessionId })
            : t('chat.backgroundTask', { toolName: name })}
        </h3>
        <Badge variant={failed ? 'destructive' : 'secondary'}>
          {!task
            ? t('chat.commandSessions.released')
            : 'sessionId' in task
              ? t(`chat.commandSessions.status.${task.status}`)
              : t(taskStatuses[task.status])}
        </Badge>
        {exitCode !== undefined && (
          <Badge variant={failed ? 'destructive' : 'outline'}>
            {t('chat.command.exitCode', { value: exitCode })}
          </Badge>
        )}
      </div>
      {shell ? (
        <CommandInput
          input={
            session
              ? commandInput(session)
              : {
                  ...background?.args,
                  _background: { disposition: 'deferred' },
                }
          }
        />
      ) : (
        <ToolInput input={background?.args} />
      )}
      <section className="min-w-0 space-y-3 border-t pt-4">
        {shell || running || output ? terminal : null}
        <ToolOutput
          output={shell && result ? undefined : background?.result}
          errorText={background?.error?.message}
        />
      </section>
    </div>
  );
}
