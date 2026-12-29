import { defaultChatContextTokens } from '@aime/shared/threads';
import { useTranslation } from 'react-i18next';
import { formatTokens } from '@/components/chat/format-tokens';

export function useModelLimitDefault() {
  const { t, i18n } = useTranslation();
  const chatDefault = t('models.chatContextDefault', {
    limit: formatTokens(defaultChatContextTokens, i18n.language),
  });
  const modelDefault = t('models.modelDefault');
  return (type: string, field: 'limitContext' | 'limitOutput') =>
    type === 'language' && field === 'limitContext'
      ? chatDefault
      : modelDefault;
}
