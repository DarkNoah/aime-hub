import { hasAdminRole } from '@aime/shared';
import type { EntityManager } from 'typeorm';
import { ThreadError } from './errors.js';

export function threadScope(resourceId: string) {
  if (resourceId === 'system:automations')
    return { type: 'system' as const, userId: 'system', projectId: undefined };
  if (resourceId.startsWith('user:') && resourceId.length > 5)
    return {
      type: 'user' as const,
      userId: resourceId.slice(5),
      projectId: undefined,
    };
  if (/^plugin:[a-z][a-z0-9-]{0,39}$/.test(resourceId))
    return {
      type: 'plugin' as const,
      pluginId: resourceId.slice(7),
      projectId: undefined,
      userId: undefined,
    };
  if (/^project:[a-zA-Z0-9_-]{16}$/.test(resourceId))
    return {
      type: 'project' as const,
      projectId: resourceId.slice(8),
      userId: undefined,
    };
  throw new ThreadError('THREAD_NOT_FOUND', 404);
}

export async function isThreadSystemAdmin(
  db: Pick<EntityManager, 'query'>,
  userId: string,
) {
  const [user] = await db.query<
    { role: string | null; banned: boolean | null }[]
  >('SELECT role, banned FROM users WHERE id = $1', [userId]);
  return !!user && !user.banned && hasAdminRole(user.role);
}
