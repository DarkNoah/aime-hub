import { hasAdminRole } from '@aime/shared';
import { useAuthSession } from '@/features/auth/session-context';
import {
  useCallback,
  useContext,
  useMemo,
  useState,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import type { UIMessage } from 'ai';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, MessageSquare, Users } from 'lucide-react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type {
  GroupChatAgent,
  GroupChatA2AMember,
  GroupChatMessage,
} from '@aime/shared/group-chats';
import { ChatConversation } from '@/components/chat/chat-conversation';
import { ChatHistoryLoader } from '@/components/chat/chat-history-loader';
import { ChatWorkspace } from '@/components/chat/chat-workspace';
import {
  ChatWorkspaceMenuContext,
  ChatWorkspacePanelContext,
} from '@/components/chat/layout-context';
import { ConversationEmptyState } from '@/components/ai-elements/conversation';
import { MemberAvatar } from '@/components/member-avatar';
import { AvatarGroup, AvatarGroupCount } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import { useRoom } from '../use-room';
import { RoomComposer, type RoomComposerHandle } from './room-composer';
import { RoomReadMarker } from './room-read-marker';
import { RoomMessage } from './room-message';
import { RoomMessageNavigation } from './room-message-navigation';
import { RoomAgentEditor } from './room-agent-editor';
import { RoomMembersPanel } from './room-members-panel';
import { AgentRunButton, AgentStatus, WorkingAgents } from './agent-status';
import { RoomMemberEditor } from './room-member-editor';
import { RoomAgentPicker } from './room-agent-picker';
import { RoomA2aEditor } from './room-a2a-editor';

export function RoomPanel({
  roomId,
  projectId,
  pluginId,
  userId,
  roomSwitcher,
}: {
  roomId: string;
  projectId?: string;
  pluginId?: string;
  userId: string;
  roomSwitcher?: ReactNode;
}) {
  const { t } = useTranslation();
  const { data: session } = useAuthSession();
  const { agentId } = useSearch({ strict: false });
  const navigate = useNavigate();
  const clearThreadRequest = () => {
    if (!agentId) return;
    void navigate(
      pluginId
        ? {
            to: '/group-chats/plugins/$pluginId',
            params: { pluginId },
            search: { roomId },
            replace: true,
          }
        : projectId
          ? {
              to: '/projects/$projectId/group-chats',
              params: { projectId },
              search: { roomId },
              replace: true,
            }
          : { to: '/group-chats', search: { roomId }, replace: true },
    );
  };
  const state = useRoom(roomId, projectId, pluginId);
  const composer = useRef<RoomComposerHandle>(null);
  const [editor, setEditor] = useState<GroupChatAgent | 'new' | null>(null);
  const [memberEditor, setMemberEditor] = useState(false);
  const [a2aEditor, setA2aEditor] = useState<GroupChatA2AMember | 'new' | null>(
    null,
  );
  const visibleMessages = useMemo<UIMessage[]>(
    () =>
      state.messages.map((message) => ({
        id: message.id,
        role: message.senderKind === 'user' ? 'user' : 'assistant',
        metadata: { senderId: message.senderId, createdAt: message.createdAt },
        parts: [
          {
            type: 'text',
            text: [
              message.text,
              ...(message.files ?? []).map(
                (file) =>
                  `${file.name}: ${'url' in file ? file.url : file.path}`,
              ),
            ]
              .filter(Boolean)
              .join('\n'),
          },
        ],
      })),
    [state.messages],
  );
  if (state.loading)
    return (
      <div
        className="flex flex-1 flex-col gap-6 p-6"
        aria-label={t('chat.loading')}
      >
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-16 w-2/3" />
        <Skeleton className="ml-auto h-16 w-1/2" />
      </div>
    );
  if (state.error || !state.room)
    return (
      <div
        role="alert"
        className="flex flex-1 flex-col items-center justify-center gap-4 p-6"
      >
        <p>{state.error ? t(state.error) : t('groupChat.unavailable')}</p>
        <Button onClick={state.retry}>{t('chat.retry')}</Button>
      </div>
    );
  const room = state.room;
  const renderAgentAction = (agent: GroupChatAgent) =>
    room.canManage && (
      <AgentRunButton
        agent={agent}
        pending={state.pendingAgentIds.has(agent.id)}
        onAction={state.controlAgent}
      />
    );
  const canManageChannels = room.pluginId
    ? hasAdminRole(session?.user.role)
    : room.projectId
      ? room.canManageMembers
      : room.createdBy === userId;
  const bot = room.agents?.find((agent) => agent.id === room.botAgentId);
  return (
    <ChatWorkspace
      channelScope={
        canManageChannels
          ? {
              projectId: room.projectId ?? undefined,
              pluginId: room.pluginId ?? undefined,
            }
          : undefined
      }
      threadId={bot?.threadId}
      messages={visibleMessages}
      projectId={projectId}
      defaultFileScope={projectId || pluginId ? 'thread' : 'shared'}
      allowSharedFiles={!pluginId}
      extraPanel={{
        title: t('groupChat.participants'),
        icon: Users,
        requestId:
          agentId && state.room.agents.some((agent) => agent.id === agentId)
            ? `${roomId}:${agentId}`
            : undefined,
        render: (onClose) => (
          <RoomMembersPanel
            room={state.room!}
            profiles={state.profiles}
            userId={userId}
            requestedAgentId={agentId}
            onThreadAgentChange={clearThreadRequest}
            onEdit={setEditor}
            renderAgentAction={renderAgentAction}
            onAddMember={() => setMemberEditor(true)}
            onMemberRemoved={state.removeMember}
            onMemberUpdated={state.updateMember}
            onEditA2a={setA2aEditor}
            onA2aUpdated={state.updateA2aMember}
            onA2aRemoved={state.removeA2aMember}
            onAgentUpdated={state.updateAgent}
            onAgentRemoved={state.removeAgent}
            onMention={(agent) => {
              onClose(() => composer.current?.mention(agent));
            }}
            onClose={() => {
              clearThreadRequest();
              onClose();
            }}
          />
        ),
      }}
      assetRevision={state.messages
        .filter((message) => message.files?.some((file) => 'path' in file))
        .map((message) => message.id)
        .join(',')}
    >
      <RoomContent
        state={state}
        composer={composer}
        roomId={roomId}
        projectId={projectId}
        userId={userId}
        onEditAgent={setEditor}
        renderAgentAction={renderAgentAction}
        roomSwitcher={roomSwitcher}
      />
      {editor === 'new' && (
        <RoomAgentPicker
          roomId={roomId}
          projectId={projectId}
          agents={state.room.agents}
          onSaved={state.updateAgent}
          onClose={() => setEditor(null)}
        />
      )}
      {editor && editor !== 'new' && state.room.canManage && (
        <RoomAgentEditor
          key={editor.id}
          roomId={roomId}
          projectId={projectId}
          agent={editor}
          avatarUrl={state.room.agentAvatarUrls?.[editor.id]}
          onAvatarSaved={state.updateAgentAvatar}
          onSaved={state.updateAgent}
          onClose={() => setEditor(null)}
        />
      )}
      {memberEditor && state.room.canManageMembers && (
        <RoomMemberEditor
          roomId={roomId}
          projectId={projectId}
          pluginId={pluginId}
          onAdded={state.addMember}
          onClose={() => setMemberEditor(false)}
        />
      )}
      {a2aEditor && state.room.canManageMembers && (
        <RoomA2aEditor
          key={a2aEditor === 'new' ? 'new' : a2aEditor.id}
          roomId={roomId}
          member={a2aEditor === 'new' ? undefined : a2aEditor}
          onSaved={state.updateA2aMember}
          onClose={() => setA2aEditor(null)}
        />
      )}
    </ChatWorkspace>
  );
}

function RoomContent({
  state,
  composer,
  roomId,
  projectId,
  userId,
  onEditAgent,
  renderAgentAction,
  roomSwitcher,
}: {
  state: ReturnType<typeof useRoom>;
  composer: RefObject<RoomComposerHandle | null>;
  roomId: string;
  projectId?: string;
  userId: string;
  onEditAgent: (agent: GroupChatAgent) => void;
  renderAgentAction: (agent: GroupChatAgent) => ReactNode;
  roomSwitcher?: ReactNode;
}) {
  const { t } = useTranslation();
  const workspaceMenu = useContext(ChatWorkspaceMenuContext);
  const openMembersPanel = useContext(ChatWorkspacePanelContext);
  const [reply, setReply] = useState<GroupChatMessage | null>(null);
  const [jumpTarget, setJumpTarget] = useState<string | null>(null);
  const completeJump = useCallback((id: string) => {
    setJumpTarget((current) => (current === id ? null : current));
  }, []);
  const room = state.room!;
  const agents = room.agents ?? [];
  const failedAgents = agents.filter(
    (agent) => agent.enabled && agent.status === 'failed',
  );
  const workingAgents = agents.filter(
    (agent) => agent.enabled && agent.status === 'running',
  );
  const bot = agents.find((agent) => agent.id === room.botAgentId);
  const a2aMembers = room.a2aMembers ?? [];
  const mentionMembers = new Map(
    [
      ...agents.filter((agent) => agent.enabled),
      ...a2aMembers.filter((agent) => agent.enabled && !agent.revokedAt),
    ].map((agent) => [agent.id, agent]),
  );
  function mention(memberId: string) {
    const member = mentionMembers.get(memberId);
    if (member) composer.current?.mention(member);
  }
  const members = room.memberIds.length + agents.length + a2aMembers.length;
  const name = (id: string, fallback?: string | null) =>
    agents.find((agent) => agent.id === id)?.name ||
    a2aMembers.find((member) => member.id === id)?.name ||
    state.profiles.get(id)?.name ||
    state.profiles.get(id)?.username ||
    fallback ||
    t('groupChat.unknownMember');
  const byId = new Map(state.messages.map((message) => [message.id, message]));
  const ownChoiceResponses = new Map<string, string[]>();
  for (const message of state.messages) {
    if (
      message.senderKind === 'user' &&
      message.senderId === userId &&
      message.choiceResponse
    ) {
      ownChoiceResponses.set(
        message.choiceResponse.sourceMessageId,
        message.choiceResponse.selectedOptions,
      );
    }
  }
  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      aria-label={t('groupChat.heading')}
    >
      <header
        data-chat-header
        className="flex min-h-13 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 border-b px-3 py-0.5 sm:min-h-16 sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-3"
      >
        {projectId && (
          <Button
            asChild
            variant="ghost"
            size="icon-sm"
            className="size-11 sm:size-8"
          >
            <Link
              to="/projects/$projectId"
              params={{ projectId }}
              aria-label={t('projects.dashboard')}
            >
              <ArrowLeft />
            </Link>
          </Button>
        )}
        <div className="contents sm:block sm:min-w-0 sm:flex-1">
          <div className="min-w-0 flex-1 sm:contents">
            {roomSwitcher ?? (
              <h1 className="truncate text-sm font-semibold">
                {t('groupChat.heading')}
              </h1>
            )}
          </div>
          <div
            className={cn(
              'flex min-w-0 flex-wrap items-center gap-1.5 sm:mt-1',
              workingAgents.length > 0 &&
                'max-sm:order-last max-sm:basis-full max-sm:pb-1',
            )}
          >
            <Badge
              variant="secondary"
              className="hidden text-[10px] sm:inline-flex"
            >
              {t(
                room.pluginId
                  ? 'groupChat.plugin'
                  : room.projectId
                    ? 'groupChat.project'
                    : 'groupChat.personal',
              )}
            </Badge>
            {workingAgents.length > 0 ? (
              <WorkingAgents
                agents={workingAgents}
                renderAction={renderAgentAction}
              />
            ) : (
              bot && <AgentStatus agent={bot} />
            )}
          </div>
        </div>
        <button
          data-group-chat-members
          type="button"
          onClick={() => openMembersPanel?.()}
          className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md p-1 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:min-w-0"
          aria-label={t('groupChat.members', { count: members })}
        >
          {room.projectId && (
            <AvatarGroup className="hidden sm:flex">
              {room.memberIds.slice(0, 4).map((id) => (
                <MemberAvatar
                  key={id}
                  member={state.profiles.get(id)}
                  label={name(id)}
                  size="sm"
                />
              ))}
              {room.memberIds.length > 4 && (
                <AvatarGroupCount className="size-6 text-xs">
                  +{room.memberIds.length - 4}
                </AvatarGroupCount>
              )}
            </AvatarGroup>
          )}
          <Users className="size-4 sm:hidden" />
          <span
            className="text-xs text-muted-foreground sm:hidden"
            aria-hidden="true"
          >
            {members}
          </span>
          <span className="hidden text-xs text-muted-foreground sm:inline">
            {t('groupChat.members', { count: members })}
          </span>
        </button>
        {workspaceMenu && (
          <div className="flex shrink-0 items-center max-sm:[&_button]:size-11">
            {workspaceMenu}
          </div>
        )}
      </header>
      {failedAgents.length > 0 && (
        <ScrollArea
          viewportProps={{ className: 'max-h-[25dvh] [&>div]:block!' }}
        >
          {failedAgents.map((agent) => (
            <div
              key={agent.id}
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 border-b bg-destructive/5 px-4 py-2 text-xs"
            >
              <span className="min-w-0 flex-auto basis-48 wrap-anywhere text-destructive">
                <strong>
                  {t('groupChat.agentError', { name: agent.name })}
                </strong>
                {agent.error && <span className="ms-2">{agent.error}</span>}
              </span>
              {room.canManage && (
                <div className="flex items-center gap-1">
                  {renderAgentAction(agent)}
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => onEditAgent(agent)}
                  >
                    {t('groupChat.configure')}
                  </Button>
                </div>
              )}
            </div>
          ))}
        </ScrollArea>
      )}
      {state.syncError && (
        <div
          role="status"
          className="border-b px-4 py-2 text-xs text-muted-foreground"
        >
          {t('groupChat.reconnecting')}
        </div>
      )}
      <ChatConversation
        contentClassName="mx-auto w-full max-w-3xl gap-5"
        composer={
          <RoomComposer
            ref={composer}
            roomId={roomId}
            fileThreadId={bot?.threadId}
            agents={agents}
            a2aMembers={a2aMembers}
            userId={userId}
            reply={
              reply
                ? {
                    id: reply.id,
                    name: name(reply.senderId, reply.senderName),
                    text:
                      reply.text ||
                      reply.ui?.title ||
                      t('groupChat.replyMessage'),
                  }
                : undefined
            }
            onCancelReply={() => setReply(null)}
            onSend={async (id, text, replyToId, files) => {
              await state.send(id, text, replyToId, files);
              setReply(null);
            }}
          />
        }
      >
        <RoomMessageNavigation
          targetId={jumpTarget}
          firstMessageId={state.messages[0]?.id}
          hasEarlier={state.hasEarlier}
          loadingEarlier={state.loadingEarlier}
          loadEarlier={state.loadEarlier}
          onComplete={completeJump}
        />
        <ChatHistoryLoader
          hasEarlier={state.hasEarlier}
          loading={state.loadingEarlier || jumpTarget !== null}
          loadEarlier={state.loadEarlier}
          firstTurnId={state.messages[0]?.id}
        />
        {!state.messages.length && (
          <ConversationEmptyState
            icon={<MessageSquare className="size-8" />}
            title={t('groupChat.emptyMessages')}
            description={t(
              room.pluginId
                ? 'groupChat.pluginMessageHint'
                : room.projectId
                  ? 'groupChat.projectMessageHint'
                  : 'groupChat.personalMessageHint',
            )}
          />
        )}
        {state.messages.map((message) => (
          <RoomMessage
            key={message.id}
            message={message}
            fileThreadId={bot?.threadId}
            reply={message.replyToId ? byId.get(message.replyToId) : undefined}
            userId={userId}
            label={name(message.senderId, message.senderName)}
            profile={state.profiles.get(message.senderId)}
            agentAvatarUrl={
              message.senderKind === 'agent'
                ? room.agentAvatarUrls?.[message.senderId]
                : undefined
            }
            targetName={
              message.targetAgentId ? name(message.targetAgentId) : undefined
            }
            onReply={() => setReply(message)}
            onJumpToReply={() => {
              if (message.replyToId) setJumpTarget(message.replyToId);
            }}
            loadingReply={
              jumpTarget !== null && jumpTarget === message.replyToId
            }
            onMention={
              message.senderKind !== 'user' &&
              mentionMembers.has(message.senderId)
                ? () => mention(message.senderId)
                : undefined
            }
            onReact={(emoji, active) => state.react(message.id, emoji, active)}
            onRespondUi={(id, data) => state.respondUi(message.id, id, data)}
            submittedChoices={ownChoiceResponses.get(message.id)}
            onRespondChoices={(id, selectedOptions) =>
              state.respondChoices(message.id, id, selectedOptions)
            }
          />
        ))}
        <RoomReadMarker
          roomId={roomId}
          sequence={state.messages.at(-1)?.sequence}
        />
      </ChatConversation>
    </section>
  );
}
