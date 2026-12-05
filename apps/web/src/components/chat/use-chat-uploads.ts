import {
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { MAX_CHAT_FILES } from '@aime/shared/threads';
import {
  workspaceReferencePath,
  type WorkspaceFileReference,
} from '@aime/shared/files';
import { apiErrorCode } from '@/lib/rpc';
import { filesApi, fileErrorKey } from '../file-manager/api';
import { ChatUploadQueue } from './chat-uploads';

export function useChatUploads(ensureThread: () => Promise<string>) {
  const { t } = useTranslation();
  const [workspaceAttachments, setWorkspaceAttachments] = useState<
    WorkspaceFileReference[]
  >([]);
  const callbacks = {
    ensureThread,
    onError(error: unknown, file: File) {
      if (apiErrorCode(error) === 'CHAT_ATTACHMENT_LIMIT')
        toast.error(t('assets.limit', { count: MAX_CHAT_FILES }));
      else
        toast.error(t('files.uploadFailed', { name: file.name }), {
          description: t(fileErrorKey(error)),
        });
    },
    onUploaded(file: File) {
      toast.success(t('files.uploadSuccess', { name: file.name }), {
        duration: 3000,
      });
    },
  };
  const [queue] = useState(
    () =>
      new ChatUploadQueue({
        ...callbacks,
        async prepare(threadId, directory) {
          try {
            await filesApi.list(threadId, '.uploads');
          } catch (error) {
            if (apiErrorCode(error) !== 'FILE_NOT_FOUND') throw error;
            try {
              await filesApi.mutate(threadId, {
                operation: 'create',
                kind: 'directory',
                path: '.uploads',
              });
            } catch (cause) {
              if (apiErrorCode(cause) !== 'FILE_EXISTS') throw cause;
            }
          }
          await filesApi.mutate(threadId, {
            operation: 'create',
            kind: 'directory',
            path: directory,
          });
        },
        upload: filesApi.upload,
        async remove(threadId, directory) {
          try {
            await filesApi.mutate(threadId, {
              operation: 'delete',
              path: directory,
            });
          } catch (error) {
            if (apiErrorCode(error) !== 'FILE_NOT_FOUND') throw error;
          }
        },
        image: (file) =>
          new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
          }),
      }),
  );
  useLayoutEffect(() => {
    queue.configure(callbacks);
  });
  useEffect(() => {
    queue.resume();
    return () => queue.dispose();
  }, [queue]);
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot);

  async function saveDrawing(
    file: File,
    signal: AbortSignal,
    replacingId?: string,
    reserved = 0,
  ) {
    if (
      !replacingId &&
      queue.getSnapshot().length + workspaceAttachments.length + reserved >=
        MAX_CHAT_FILES
    ) {
      callbacks.onError({ code: 'CHAT_ATTACHMENT_LIMIT' }, file);
      return false;
    }
    try {
      const threadId = await ensureThread();
      signal.throwIfAborted();
      const root = await filesApi.list(threadId, '', signal);
      // Composite roots are virtual. Their built-in uploads mount is writable.
      const directory = root.entries.some(
        (entry) => entry.isMount && entry.path === '.uploads',
      )
        ? '.uploads'
        : '';
      const { path } = await filesApi.upload(threadId, directory, file, {
        signal,
        onProgress: () => {},
        onFinishing: () => {},
      });
      signal.throwIfAborted();
      const reference: WorkspaceFileReference = {
        scope: 'thread',
        kind: 'file',
        path,
      };
      setWorkspaceAttachments((previous) => [...previous, reference]);
      if (replacingId) queue.cancel(replacingId);
      toast.success(
        t('chat.drawing.saved', { path: workspaceReferencePath(reference) }),
      );
      return true;
    } catch (error) {
      if (!signal.aborted) callbacks.onError(error, file);
      return false;
    }
  }
  return {
    queue,
    items,
    workspaceAttachments,
    setWorkspaceAttachments,
    saveDrawing,
    blocked: items.some((item) => item.status !== 'done'),
  };
}
