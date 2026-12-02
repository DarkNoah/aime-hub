import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

export function AdditionalPromptField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t('channels.additionalPrompt')}</Label>
      <Textarea
        id={id}
        value={value}
        maxLength={4000}
        rows={3}
        aria-describedby={id + '-hint'}
        onChange={(event) => onChange(event.target.value)}
      />
      <p id={id + '-hint'} className="text-xs text-muted-foreground">
        {t('channels.additionalPromptHint')}
      </p>
    </div>
  );
}
