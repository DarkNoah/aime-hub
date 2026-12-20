import type { ThreadSearchService } from './search.js';
import { rpc, required } from '../../rpc/context.js';
import type { ThreadService } from './service.js';
import type { LanguageModelService } from '../models/language-model.js';

export function threadRouter(
  service?: ThreadService,
  models?: LanguageModelService,
  search?: ThreadSearchService,
) {
  const p = rpc.threads;
  const threads = () => required(service);
  return p.router({
    browser: p.browser.router({
      list: p.browser.list.handler(({ context }) =>
        threads().listBrowsers(context.userId),
      ),
      state: p.browser.state.handler(({ context, input }) =>
        threads().getBrowserState(context.userId, input.params.threadId),
      ),
      action: p.browser.action.handler(({ context, input }) =>
        threads().browserAction(
          context.userId,
          input.params.threadId,
          input.body,
        ),
      ),
    }),
    archived: p.archived.handler(({ context }) =>
      threads().listArchivedThreads(context.userId),
    ),
    restore: p.restore.handler(({ context, input }) =>
      threads().restoreThread(context.userId, input.params.threadId),
    ),
    removeArchived: p.removeArchived.handler(({ context, input }) =>
      threads().deleteArchivedThread(context.userId, input.params.threadId),
    ),
    search: p.search.handler(({ context, input }) =>
      required(search).search(context.userId, input.query),
    ),
    list: p.list.handler(({ context, input }) =>
      threads().listThreads(
        context.userId,
        input.query.page,
        input.query.projectId,
        input.query.perPage,
        input.query.plugin,
      ),
    ),
    create: p.create.handler(({ context, input }) =>
      threads().createThread(context.userId, {
        ...input.body,
        callerThreadId: context.callerThreadId,
      }),
    ),
    get: p.get.handler(({ context, input }) =>
      threads().getThreadOverview(
        context.userId,
        input.params.threadId,
        context.callerThreadId,
      ),
    ),
    acknowledgeResult: p.acknowledgeResult.handler(({ context, input }) =>
      threads().deleteThread(context.userId, input.params.threadId, {
        callerThreadId: context.callerThreadId,
        receipt: input.body,
      }),
    ),
    summary: p.summary.handler(({ context, input }) =>
      threads().getThreadSummary(context.userId, input.params.threadId),
    ),
    update: p.update.handler(({ context, input }) =>
      threads().updateThread(context.userId, input.params.threadId, input.body),
    ),
    remove: p.remove.handler(({ context, input }) =>
      threads().deleteThread(context.userId, input.params.threadId),
    ),
    skills: p.skills.handler(({ context, input }) =>
      threads().listSkills(context.userId, input.query),
    ),
    preferences: p.preferences.handler(({ context }) =>
      required(models).getPreferences(context.userId),
    ),
    savePreferences: p.savePreferences.handler(({ context, input }) =>
      required(models).setPreferences(context.userId, input.body),
    ),
    history: p.history.handler(({ context, input }) =>
      input.query.view === 'summary'
        ? threads().turnHistory(
            context.userId,
            input.params.threadId,
            input.query.cursor,
          )
        : threads()
            .history(
              context.userId,
              input.params.threadId,
              input.query.page,
              input.query.anchor,
            )
            .then((page) => threads().publicMessages(page)),
    ),
    turn: p.turn.handler(({ context, input }) =>
      threads()
        .turnDetail(
          context.userId,
          input.params.threadId,
          input.params.turnId,
          input.query.cursor,
        )
        .then((page) => threads().publicMessages(page)),
    ),
    toolDetail: p.toolDetail.handler(({ context, input }) =>
      threads().toolDetail(
        context.userId,
        input.params.threadId,
        input.params.turnId,
        input.params.toolCallId,
        input.query.cursor,
      ),
    ),
    taskDetail: p.taskDetail.handler(({ context, input }) =>
      threads().taskDetail(
        context.userId,
        input.params.threadId,
        input.query.kind,
        input.query.id,
      ),
    ),
    run: p.run.handler(({ context, input }) =>
      threads().run(context.userId, input.params.threadId, {
        ...input.body,
        createdBy: context.userId,
        createdAt: new Date().toISOString(),
      }),
    ),
    stopSpeech: p.stopSpeech.handler(({ context, input }) =>
      threads().stopSpeech(context.userId, input.params.threadId),
    ),
    abort: p.abort.handler(({ context, input }) =>
      threads().abort(context.userId, input.params.threadId),
    ),
    retry: p.retry.handler(({ context, input }) =>
      threads().retry(context.userId, input.params.threadId, input.body),
    ),
    continue: p.continue.handler(({ context, input }) =>
      threads().continueRun(context.userId, input.params.threadId),
    ),
    clearGoal: p.clearGoal.handler(({ context, input }) =>
      threads().clearGoal(context.userId, input.params.threadId),
    ),
    compact: p.compact.handler(({ context, input }) =>
      threads().compact(context.userId, input.params.threadId),
    ),
    cancelBackgroundTask: p.cancelBackgroundTask.handler(({ context, input }) =>
      threads().cancelBackgroundTask(
        context.userId,
        input.params.threadId,
        input.params.taskId,
      ),
    ),
    cleanupCommandSession: p.cleanupCommandSession.handler(
      ({ context, input }) =>
        threads().cleanupCommandSession(
          context.userId,
          input.params.threadId,
          input.params.sessionId,
        ),
    ),
    respondToTool: p.respondToTool.handler(({ context, input }) =>
      threads().respondToTool(
        context.userId,
        input.params.threadId,
        input.params.interactionId,
        input.body,
      ),
    ),
    respondToQuestions: p.respondToQuestions.handler(({ context, input }) =>
      threads().respondToQuestions(
        context.userId,
        input.params.threadId,
        input.params.interactionId,
        input.body.answers,
      ),
    ),
    queued: p.queued.handler(({ context, input }) =>
      threads().getQueued(
        context.userId,
        input.params.threadId,
        input.params.messageId,
      ),
    ),
    updateQueued: p.updateQueued.handler(({ context, input }) =>
      threads().updateQueued(
        context.userId,
        input.params.threadId,
        input.params.messageId,
        input.body,
      ),
    ),
    moveQueued: p.moveQueued.handler(({ context, input }) =>
      threads().moveQueued(
        context.userId,
        input.params.threadId,
        input.body.id,
        input.body.beforeId,
      ),
    ),
    cancelQueued: p.cancelQueued.handler(({ context, input }) =>
      threads().cancelQueued(
        context.userId,
        input.params.threadId,
        input.params.messageId,
      ),
    ),
    clearQueue: p.clearQueue.handler(({ context, input }) =>
      threads().clearQueue(context.userId, input.params.threadId),
    ),
  });
}
