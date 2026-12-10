import { createContext, useContext } from 'react';
import type { AppBranding } from '@aime/shared/system-settings';

export const AppBrandingContext = createContext<
  | (AppBranding & {
      updateBranding: (branding: AppBranding) => void;
    })
  | null
>(null);

export function useAppBranding() {
  const value = useContext(AppBrandingContext);
  if (!value) throw new Error('useAppBranding requires AppBrandingProvider');
  return value;
}
