import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  CompositeFilesystem,
  type WorkspaceFilesystem,
} from '@mastra/core/workspace';
import type { MessageItem } from 'chat-adapter-weixin';
import {
  downloadWeixinMedia,
  UnavailableWeixinMedia,
} from '../../mastra/channels/weixin-media.js';
import { maxBinaryFileBytes } from '../files/binary-file.js';
import { ensureWorkspaceDirectory, filePath } from '../files/paths.js';
import { publishUpload } from '../files/upload-workspace.js';
import { resolveWorkspaceTarget } from '../files/workspace-files.js';
import type { ThreadService } from '../threads/service.js';

export type WeixinWorkspace = Pick<
  ThreadService,
  'resolveWorkspaceFile' | 'withWorkspaceFiles'
>;
type Root = string | WorkspaceFilesystem;

async function readBytes(root: Root, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const leaf = resolveWorkspaceTarget(root, path);
  if (typeof leaf.root === 'string') {
    const handle = await open(
      await filePath(leaf.root, leaf.path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBinaryFileBytes)
        throw new Error('附件不可读取或超过大小限制');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of handle.createReadStream({
        autoClose: false,
        signal,
        end: maxBinaryFileBytes,
      })) {
        size += chunk.length;
        if (size > maxBinaryFileBytes) throw new Error('附件超过大小限制');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, size);
    } finally {
      await handle.close();
    }
  }
  const info = await leaf.root.stat(leaf.path);
  if (info.type !== 'file' || info.size > maxBinaryFileBytes)
    throw new Error('附件不可读取或超过大小限制');
  const data = Buffer.from(await leaf.root.readFile(leaf.path));
  signal.throwIfAborted();
  if (data.length > maxBinaryFileBytes) throw new Error('附件超过大小限制');
  return data;
}

export async function readReplyFile(
  threads: WeixinWorkspace,
  actor: string,
  threadId: string,
  path: string,
  signal: AbortSignal,
) {
  const file = await threads.resolveWorkspaceFile(actor, threadId, path);
  if (file.kind !== 'file') throw new Error('请选择工作区文件');
  const data = await threads.withWorkspaceFiles(
    actor,
    threadId,
    (root) => readBytes(root, file.path, signal),
    file.scope,
  );
  return { data, name: basename(file.path) };
}

async function storeFile(
  root: Root,
  folder: string,
  filename: string,
  data: Buffer,
  signal: AbortSignal,
) {
  const leaf = resolveWorkspaceTarget(root, folder);
  if (typeof leaf.root === 'string')
    await ensureWorkspaceDirectory(leaf.root, leaf.path);
  else await leaf.root.mkdir(leaf.path, { recursive: true });
  const path = folder + '/' + filename;
  const temp = await mkdtemp(join(tmpdir(), 'weixin-download-'));
  try {
    const source = join(temp, 'media');
    await writeFile(source, data, { signal, mode: 0o600 });
    try {
      await publishUpload(root, path, source);
    } catch (error) {
      if (
        !['FILE_EXISTS', 'EEXIST'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        throw error;
      // A replay after native admission failed may find this already-published file.
      if (!(await readBytes(root, path, signal)).equals(data))
        throw new Error('微信附件路径已被其他文件占用');
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return path;
}

export async function saveWeixinAttachments(
  threads: WeixinWorkspace,
  actor: string,
  threadId: string,
  messageId: string,
  items: MessageItem[],
  signal: AbortSignal,
) {
  const paths: string[] = [];
  for (const [index, item] of items.entries()) {
    signal.throwIfAborted();
    try {
      const { name, data } = await downloadWeixinMedia(item, signal);
      const safeName =
        Array.from(basename(name.replaceAll('\\', '/')).normalize(), (char) =>
          char.codePointAt(0)! < 32 ||
          char.codePointAt(0) === 127 ||
          '<>:"|?*[]`'.includes(char)
            ? '_'
            : char,
        )
          .slice(-60)
          .join('')
          .replace(/^\.+/, '') || 'file.bin';
      const digest = createHash('sha256')
        .update(data)
        .digest('hex')
        .slice(0, 12);
      const path = await threads.withWorkspaceFiles(actor, threadId, (root) => {
        const prefix = root instanceof CompositeFilesystem ? '.uploads/' : '';
        return storeFile(
          root,
          prefix + `.tmp/weixin/${messageId}/${index + 1}-${digest}`,
          safeName,
          data,
          signal,
        );
      });
      paths.push(path);
    } catch (error) {
      if (!(error instanceof UnavailableWeixinMedia)) throw error;
      paths.push(`附件 ${index + 1} 未保存（${error.message}）`);
    }
  }
  return paths;
}
