import { createAuthClient } from 'better-auth/react';
import {
  adminClient,
  inferAdditionalFields,
  usernameClient,
} from 'better-auth/client/plugins';
import { profileUserFields } from '@aime/shared/profile';

export const authClient = createAuthClient({
  basePath: '/api/auth',
  plugins: [
    usernameClient(),
    adminClient(),
    inferAdditionalFields({ user: profileUserFields }),
  ],
});

export function isAdmin(role: string | null | undefined) {
  return (role ?? '').split(',').includes('admin');
}
