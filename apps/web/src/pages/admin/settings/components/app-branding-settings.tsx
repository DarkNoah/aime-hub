import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Loader2, Pencil, PanelsTopLeft, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  appBrandingSchema,
  type AppBranding,
  type SystemSettingsUpdate,
} from '@aime/shared/system-settings';
import { AVATAR_MAX_BYTES, AVATAR_MIME_TYPES } from '@aime/shared/profile';
import { Brand } from '@/components/brand';
import { BrandMark } from '@/components/brand-mark';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type Props = AppBranding & {
  saving: boolean;
  onSave: (patch: SystemSettingsUpdate, logoFile?: File) => Promise<boolean>;
};

export function AppBrandingSettings({
  appName,
  appLogo,
  saving,
  onSave,
}: Props) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(appName);
  const [draftLogo, setDraftLogo] = useState(appLogo);
  const fileInput = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<{
    file: File;
    url: string;
  } | null>(null);
  const preview = selection?.url ?? draftLogo;
  const name = draft.trim();
  const changed = name !== appName || draftLogo !== appLogo || !!selection;

  useEffect(
    () => () => {
      if (selection) URL.revokeObjectURL(selection.url);
    },
    [selection],
  );

  function changeOpen(open: boolean) {
    if (saving) return;
    setSelection(null);
    setDraft(appName);
    setDraftLogo(appLogo);
    setEditing(open);
  }

  function selectLogo(file?: File) {
    if (!file) return;
    if (
      !file.size ||
      file.size > AVATAR_MAX_BYTES ||
      !AVATAR_MIME_TYPES.some((type) => type === file.type)
    ) {
      toast.error(t('settings.appLogoInvalid'));
      return;
    }
    setSelection({ file, url: URL.createObjectURL(file) });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !changed) return;
    if (!appBrandingSchema.shape.appName.safeParse(name).success) {
      toast.error(t('settings.appNameInvalid'));
      return;
    }
    const patch: SystemSettingsUpdate = {};
    if (name !== appName) patch.appName = name;
    if (draftLogo !== appLogo) patch.appLogo = draftLogo;
    if (await onSave(patch, selection?.file)) {
      setSelection(null);
      setEditing(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <PanelsTopLeft className="size-4 text-muted-foreground" />
          {t('settings.appBranding')}
        </CardTitle>
        <CardDescription>{t('settings.appBrandingHint')}</CardDescription>
      </CardHeader>
      <CardContent>
        <Dialog open={editing} onOpenChange={changeOpen}>
          <div className="flex items-center justify-between gap-4 rounded-lg border p-4">
            <Brand appName={appName} appLogo={appLogo} />
            <DialogTrigger asChild>
              <Button variant="outline" className="shrink-0" disabled={saving}>
                <Pencil />
                {t('settings.editBranding')}
              </Button>
            </DialogTrigger>
          </div>
          <DialogContent showCloseButton={!saving}>
            <DialogHeader>
              <DialogTitle>{t('settings.appBranding')}</DialogTitle>
              <DialogDescription>
                {t('settings.appBrandingHint')}
              </DialogDescription>
            </DialogHeader>
            <form
              onSubmit={(event) => void submit(event)}
              className="space-y-5"
              aria-busy={saving}
            >
              <div className="space-y-2">
                <Label htmlFor="app-name">{t('settings.appName')}</Label>
                <Input
                  id="app-name"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  maxLength={80}
                  required
                  disabled={saving}
                  aria-describedby="app-name-hint"
                />
                <p id="app-name-hint" className="text-xs text-muted-foreground">
                  {t('settings.appNameLimit')}
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="app-logo">{t('settings.appLogo')}</Label>
                <div className="flex items-center gap-3">
                  <span className="flex size-14 shrink-0 items-center justify-center rounded-xl border bg-muted text-primary">
                    <BrandMark
                      src={preview}
                      className={preview ? 'size-full' : 'size-8'}
                    />
                  </span>
                  <input
                    ref={fileInput}
                    id="app-logo"
                    hidden
                    type="file"
                    accept={AVATAR_MIME_TYPES.join(',')}
                    disabled={saving}
                    aria-describedby="app-logo-hint"
                    onChange={(event) => {
                      selectLogo(event.target.files?.[0]);
                      event.target.value = '';
                    }}
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={saving}
                      aria-describedby="app-logo-hint"
                      onClick={() => fileInput.current?.click()}
                    >
                      <Upload /> {t('settings.uploadLogo')}
                    </Button>
                    {preview && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={saving}
                        onClick={() => {
                          setSelection(null);
                          setDraftLogo(null);
                        }}
                      >
                        {t('settings.resetLogo')}
                      </Button>
                    )}
                  </div>
                </div>
                <p id="app-logo-hint" className="text-xs text-muted-foreground">
                  {t('settings.appLogoHint')}
                </p>
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving}
                  onClick={() => changeOpen(false)}
                >
                  {t('settings.cancel')}
                </Button>
                <Button type="submit" disabled={saving || !name || !changed}>
                  {saving && <Loader2 className="animate-spin" />}
                  {t('settings.save')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
