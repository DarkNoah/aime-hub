import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  defaultSystemSettings,
  type AppBranding,
} from '@aime/shared/system-settings';
import { api } from '@/lib/rpc';
import { AppBrandingContext } from './app-branding-context';

export function AppBrandingProvider({ children }: { children: ReactNode }) {
  const [branding, setBranding] = useState<AppBranding>({
    appName: defaultSystemSettings.appName,
    appLogo: defaultSystemSettings.appLogo,
  });
  const revision = useRef(0);
  const updateBranding = useCallback(({ appName, appLogo }: AppBranding) => {
    revision.current += 1;
    setBranding((previous) =>
      previous.appName === appName && previous.appLogo === appLogo
        ? previous
        : { appName, appLogo },
    );
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const startedAt = revision.current;
    void api.systemSettings
      .branding(undefined, { signal: controller.signal })
      .then(
        (value) => {
          // A slow initial read must not overwrite changes just saved by the administrator.
          if (!controller.signal.aborted && startedAt === revision.current)
            setBranding(value);
        },
        () => {},
      );
    return () => controller.abort();
  }, []);

  const value = useMemo(
    () => ({ ...branding, updateBranding }),
    [branding, updateBranding],
  );
  return (
    <AppBrandingContext.Provider value={value}>
      {children}
    </AppBrandingContext.Provider>
  );
}
