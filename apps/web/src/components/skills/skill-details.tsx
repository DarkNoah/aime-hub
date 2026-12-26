import type { InstalledSkill, SkillSharing } from '@aime/shared/skills';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';

export function SkillStatus({ skill }: { skill: InstalledSkill }) {
  const { t } = useTranslation();
  return (
    <Badge variant={skill.valid ? 'secondary' : 'destructive'}>
      {t(skill.valid ? 'skills.installed' : 'skills.invalid')}
    </Badge>
  );
}

export function SkillSharingBadges({
  sharing,
  published,
}: {
  sharing?: SkillSharing;
  published?: SkillSharing[];
}) {
  const { t } = useTranslation();
  if (!sharing && !published?.length) return null;
  return (
    <div className="flex min-w-0 flex-wrap gap-1.5">
      {sharing ? (
        <Badge
          variant="outline"
          className="max-w-full whitespace-normal break-all"
        >
          {sharing.scope === 'global'
            ? t('skills.sharedGlobalBy', { user: sharing.userName })
            : t('skills.sharedProjectBy', {
                user: sharing.userName,
                project: sharing.projectName ?? sharing.projectId,
              })}
        </Badge>
      ) : (
        published?.map((location) => (
          <Badge
            key={location.scope === 'global' ? 'global' : location.projectId}
            variant="outline"
            className="max-w-full whitespace-normal break-all"
          >
            {location.scope === 'global'
              ? t('skills.sharedGlobally')
              : t('skills.sharedToProject', {
                  name: location.projectName ?? location.projectId,
                })}
          </Badge>
        ))
      )}
    </div>
  );
}

export function SkillDetails({
  skill,
  published,
}: {
  skill: InstalledSkill;
  published?: SkillSharing[];
}) {
  return (
    <>
      <SkillSharingBadges sharing={skill.sharing} published={published} />
      {skill.description && (
        <p
          className="line-clamp-2 text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]"
          title={skill.description}
        >
          {skill.description}
        </p>
      )}
      <p className="break-all font-mono text-xs text-muted-foreground">
        {skill.path ? `${skill.path}/` : ''}SKILL.md
      </p>
    </>
  );
}
