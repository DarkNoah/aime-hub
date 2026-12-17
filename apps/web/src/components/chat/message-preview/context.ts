import { createContext, useContext } from 'react';
import type { PreviewTarget } from './selection';

export const MessagePreviewContext = createContext<
  ((part: PreviewTarget) => void) | null
>(null);

export function useMessagePreview() {
  return useContext(MessagePreviewContext);
}
