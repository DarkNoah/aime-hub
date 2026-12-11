import { rpc, required } from '../../rpc/context.js';
import type { GroupChatService } from './service.js';
import type { ThreadService } from '../threads/service.js';
import {
  getRoomAgentAvatarUrls,
  saveRoomAgentAvatar,
} from './agent-avatars.js';
import { AVATAR_MAX_BYTES } from '@aime/shared/profile';
import { AvatarError, renderAvatar } from '../profile/avatars.js';
import type { ToolService } from '../tools/service.js';

export function groupChatRouter(
  service?: GroupChatService,
  threads?: Pick<
    ThreadService,
    'invalidateProject' | 'refreshNavigation' | 'withWorkspaceFiles'
  >,
  tools?: Pick<ToolService, 'generateImage'>,
) {
  const p = rpc.groupChats;
  const rooms = () => required(service);
  return p.router({
    unread: p.unread.handler(({ context }) => rooms().unread(context.userId)),
    markRead: p.markRead.handler(({ context, input }) =>
      rooms().markRead(context.userId, input.params.roomId, input.body),
    ),
    removeA2aMember: p.removeA2aMember.handler(({ context, input }) =>
      rooms().removeA2aMember(
        context.userId,
        input.params.roomId,
        input.params.memberId,
      ),
    ),
    createA2aMember: p.createA2aMember.handler(({ context, input }) =>
      rooms().createA2aMember(context.userId, input.params.roomId, input.body),
    ),
    updateA2aMember: p.updateA2aMember.handler(({ context, input }) =>
      rooms().updateA2aMember(
        context.userId,
        input.params.roomId,
        input.params.memberId,
        input.body,
      ),
    ),
    revokeA2aMember: p.revokeA2aMember.handler(({ context, input }) =>
      rooms().revokeA2aMember(
        context.userId,
        input.params.roomId,
        input.params.memberId,
      ),
    ),
    searchUsers: p.searchUsers.handler(({ context, input }) =>
      rooms().searchUsers(
        context.userId,
        input.params.roomId,
        input.query.query,
      ),
    ),
    addMember: p.addMember.handler(({ context, input }) =>
      rooms().addMember(context.userId, input.params.roomId, input.body.userId),
    ),
    updateMemberRole: p.updateMemberRole.handler(async ({ context, input }) => {
      const { member, projectId } = await rooms().updateMemberRole(
        context.userId,
        input.params.roomId,
        input.params.userId,
        input.body.role,
      );
      if (projectId) threads?.refreshNavigation(input.params.userId);
      return member;
    }),
    removeMember: p.removeMember.handler(async ({ context, input }) => {
      const projectId = await rooms().removeMember(
        context.userId,
        input.params.roomId,
        input.params.userId,
      );
      if (projectId) threads?.invalidateProject(projectId, input.params.userId);
    }),
    addAgent: p.addAgent.handler(({ context, input }) =>
      rooms().addAgent(context.userId, input.params.roomId, input.body),
    ),
    updateAgent: p.updateAgent.handler(({ context, input }) =>
      rooms().updateAgent(
        context.userId,
        input.params.roomId,
        input.params.agentId,
        input.body,
      ),
    ),
    retryAgent: p.retryAgent.handler(({ context, input }) =>
      rooms().controlAgent(
        context.userId,
        input.params.roomId,
        input.params.agentId,
        'retry',
      ),
    ),
    stopAgent: p.stopAgent.handler(({ context, input }) =>
      rooms().controlAgent(
        context.userId,
        input.params.roomId,
        input.params.agentId,
        'stop',
      ),
    ),
    generateAgentAvatar: p.generateAgentAvatar.handler(
      async ({ context, input, signal }) => {
        const { roomId, agentId } = input.params;
        await rooms().agentAvatarThread(context.userId, roomId, agentId);
        const bytes = await required(tools).generateImage(
          input.body.prompt,
          signal,
        );
        const preview = await renderAvatar(bytes, { signal, format: 'png' });
        return new File([new Uint8Array(preview)], 'avatar.png', {
          type: 'image/png',
        });
      },
    ),
    saveAgentAvatar: p.saveAgentAvatar.handler(
      async ({ context, input, signal }) => {
        const { roomId, agentId } = input.params;
        if (input.body.size > AVATAR_MAX_BYTES)
          throw new AvatarError('AVATAR_TOO_LARGE');
        const botThreadId = await rooms().agentAvatarThread(
          context.userId,
          roomId,
          agentId,
        );
        const bytes = Buffer.from(await input.body.arrayBuffer());
        const image = await renderAvatar(bytes, { signal, animated: true });
        return required(threads).withWorkspaceFiles(
          context.userId,
          botThreadId,
          async (root) => {
            await rooms().agentAvatarThread(context.userId, roomId, agentId);
            return saveRoomAgentAvatar(
              root,
              botThreadId,
              agentId,
              image,
              signal,
            );
          },
        );
      },
    ),
    removeAgent: p.removeAgent.handler(({ context, input }) =>
      rooms().removeAgent(
        context.userId,
        input.params.roomId,
        input.params.agentId,
      ),
    ),
    react: p.react.handler(({ context, input }) =>
      rooms().react(
        context.userId,
        input.params.roomId,
        input.params.messageId,
        input.body,
      ),
    ),
    respondChoices: p.respondChoices.handler(({ context, input }) =>
      rooms().respondChoices(
        context.userId,
        input.params.roomId,
        input.params.messageId,
        input.body,
      ),
    ),
    respondUi: p.respondUi.handler(({ context, input }) =>
      rooms().respondUi(
        context.userId,
        input.params.roomId,
        input.params.messageId,
        input.body,
      ),
    ),
    search: p.search.handler(({ context, input }) =>
      rooms().search(context.userId, input.params.roomId, input.query),
    ),
    plans: p.plans.handler(({ context, input }) =>
      rooms().plans(context.userId, input.params.roomId),
    ),
    cancelPlan: p.cancelPlan.handler(({ context, input }) =>
      rooms().cancelPlan(
        context.userId,
        input.params.roomId,
        input.params.eventId,
      ),
    ),
    openDefault: p.openDefault.handler(({ context, input }) =>
      rooms().openDefault(
        context.userId,
        input.body.projectId,
        input.body.pluginId,
      ),
    ),
    list: p.list.handler(({ context, input }) =>
      rooms().list(context.userId, input.query),
    ),
    create: p.create.handler(({ context, input }) =>
      rooms().create(context.userId, input.body),
    ),
    get: p.get.handler(async ({ context, input }) => {
      const room = await rooms().get(context.userId, input.params.roomId);
      if (!threads) return room;
      const agentAvatarUrls = await getRoomAgentAvatarUrls(
        threads,
        context.userId,
        room.agents,
      );
      return { ...room, agentAvatarUrls };
    }),
    update: p.update.handler(({ context, input }) =>
      rooms().update(context.userId, input.params.roomId, input.body.title),
    ),
    remove: p.remove.handler(({ context, input }) =>
      rooms().remove(context.userId, input.params.roomId),
    ),
    messages: p.messages.handler(({ context, input }) =>
      rooms().messages(context.userId, input.params.roomId, input.query),
    ),
    send: p.send.handler(({ context, input }) =>
      rooms().send(context.userId, input.params.roomId, input.body),
    ),
  });
}
