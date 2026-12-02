import { hasAdminRole } from '@aime/shared';
import { ChannelsSettingsSheet } from '@/components/channels/settings-sheet';
import { useEffect, useState } from 'react';
import { useParams, useSearch } from '@tanstack/react-router';
import type { GroupChatDetail } from '@aime/shared/group-chats';
import { useTranslation } from 'react-i18next';
import { useAuthSession } from '@/features/auth/session-context';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { groupChatApi, groupChatErrorKey, type GroupChatErrorKey } from './api';
import { RoomPanel } from './components/room-panel';
import { RoomSwitcher } from './components/room-switcher';

export function GroupChatsPage() {
  const { projectId, pluginId } = useParams({ strict: false });
  const { roomId, channels } = useSearch({ strict: false });
  const { data } = useAuthSession();
  if (!data) return null;
  return (
    <>
      <DefaultRoom
        key={`${data.user.id}:${pluginId ? `plugin:${pluginId}` : projectId ? `project:${projectId}` : 'personal'}:${roomId ?? 'default'}`}
        projectId={projectId}
        pluginId={pluginId}
        userId={data.user.id}
        requestedRoomId={roomId}
      />
      {channels && pluginId && hasAdminRole(data.user.role) && (
        <ChannelsSettingsSheet pluginId={pluginId} />
      )}
    </>
  );
}

function DefaultRoom({
  projectId,
  pluginId,
  userId,
  requestedRoomId,
}: {
  projectId?: string;
  pluginId?: string;
  userId: string;
  requestedRoomId?: string;
}) {
  const { t } = useTranslation();
  const [room, setRoom] = useState<GroupChatDetail | null>(null);
  const [error, setError] = useState<GroupChatErrorKey | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void (
      requestedRoomId
        ? groupChatApi.get(requestedRoomId, controller.signal)
        : groupChatApi.openDefault(projectId, controller.signal, pluginId)
    )
      .then((room) => {
        if (
          (room.projectId ?? undefined) !== projectId ||
          (room.pluginId ?? undefined) !== pluginId
        )
          throw new Error('ROOM_SCOPE_MISMATCH');
        if (!controller.signal.aborted) setRoom(room);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(groupChatErrorKey(cause));
      });
    return () => controller.abort();
  }, [projectId, pluginId, requestedRoomId, revision]);

  return (
    <div className="flex h-full min-h-0 min-w-0">
      {error ? (
        <div
          role="alert"
          className="flex flex-1 flex-col items-center justify-center gap-4 p-6"
        >
          <p>{t(error)}</p>
          <Button
            onClick={() => {
              setError(null);
              setRevision((value) => value + 1);
            }}
          >
            {t('chat.retry')}
          </Button>
        </div>
      ) : room ? (
        <RoomPanel
          key={room.id}
          roomId={room.id}
          projectId={projectId}
          pluginId={pluginId}
          userId={userId}
          roomSwitcher={
            !projectId && !pluginId ? (
              <RoomSwitcher current={room} userId={userId} />
            ) : undefined
          }
        />
      ) : (
        <div
          className="flex flex-1 flex-col gap-6 p-6"
          aria-label={t('chat.loading')}
        >
          <Skeleton className="h-8 w-40" />
          <Skeleton className="h-16 w-2/3" />
          <Skeleton className="ml-auto h-16 w-1/2" />
        </div>
      )}
    </div>
  );
}
