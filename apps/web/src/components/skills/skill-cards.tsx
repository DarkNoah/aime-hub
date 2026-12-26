import { useState } from 'react';
import {
  ExternalLink,
  Folder,
  FolderInput,
  Link2Off,
  Pencil,
  RefreshCw,
  Share2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { InstalledSkill, SkillSharing } from '@aime/shared/skills';
import {
  ManagementCard,
  ManagementCardTrigger,
  ManagementSearch,
} from '@/components/management-cards';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { filterInstalledSkills } from './selection';
import { SkillDetails, SkillSharingBadges, SkillStatus } from './skill-details';

export type SkillManagement = {
  mode: 'manage';
  disabled?: boolean;
  onRemove: (skill: InstalledSkill) => void;
  onRemoveGroup: (group: string) => void;
  onUpdateGroup: (group: string) => void;
  onPreview: (skill: InstalledSkill) => void;
  updatingGroup?: string;
  personal: boolean;
  linkedGroups: ReadonlySet<string>;
  publishedByPath: ReadonlyMap<string, SkillSharing[]>;
  canShare: (skill: InstalledSkill) => boolean;
  onShare: (skill: InstalledSkill) => void;
};

type SkillProps = { skill: InstalledSkill; actions: SkillManagement };

function ShareButton({ skill, actions }: SkillProps) {
  const { t } = useTranslation();
  if (!actions.canShare(skill)) return null;
  const label = t(
    skill.sharing?.legacyMoved
      ? 'skills.moveBackNamed'
      : skill.sharing
        ? 'skills.stopSharingNamed'
        : 'skills.shareNamed',
    { name: skill.projectRoot || skill.name },
  );
  const Icon = skill.sharing?.legacyMoved
    ? FolderInput
    : skill.sharing
      ? Link2Off
      : Share2;
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      disabled={actions.disabled}
      aria-label={label}
      title={label}
      onClick={() => actions.onShare(skill)}
    >
      <Icon />
    </Button>
  );
}

export function ManagedSkill({ skill, actions }: SkillProps) {
  const { t } = useTranslation();
  const canPreview = !(actions.personal && skill.sharing);
  const canEdit = canPreview && (!skill.sharing || skill.sharing.legacyMoved);
  const previewLabel = t('skills.previewNamed', { name: skill.name });
  const editLabel = t('skills.editNamed', { name: skill.name });
  const removeLabel = t('skills.removeNamed', { name: skill.name });
  const controls = (
    <>
      {!skill.projectRoot && <ShareButton skill={skill} actions={actions} />}
      {canEdit && (
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={actions.disabled}
          aria-label={editLabel}
          title={editLabel}
          onClick={() => actions.onPreview(skill)}
        >
          <Pencil />
        </Button>
      )}
      {canEdit && !skill.projectRoot && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="hover:text-destructive"
          disabled={!skill.path || actions.disabled}
          aria-label={removeLabel}
          title={removeLabel}
          onClick={() => actions.onRemove(skill)}
        >
          <Trash2 />
        </Button>
      )}
    </>
  );
  const details = (
    <SkillDetails
      skill={skill}
      published={actions.publishedByPath.get(skill.path)}
    />
  );
  if (!skill.group) {
    return (
      <ManagementCard
        title={skill.name}
        icon={Sparkles}
        status={<SkillStatus skill={skill} />}
        trigger={
          canPreview && (
            <ManagementCardTrigger
              disabled={actions.disabled}
              aria-label={previewLabel}
              onClick={() => actions.onPreview(skill)}
            >
              {t('skills.preview')}
            </ManagementCardTrigger>
          )
        }
        actions={controls}
      >
        {details}
      </ManagementCard>
    );
  }
  return (
    <li className="relative flex items-start gap-2 px-4 py-4 hover:bg-muted/50 sm:px-6">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
            {canPreview ? (
              <button
                type="button"
                disabled={actions.disabled}
                onClick={() => actions.onPreview(skill)}
                aria-label={previewLabel}
                className="text-left outline-none after:absolute after:inset-0 hover:text-primary focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
              >
                {skill.name}
              </button>
            ) : (
              skill.name
            )}
          </h3>
          <SkillStatus skill={skill} />
        </div>
        {details}
      </div>
      <div className="relative flex shrink-0 text-muted-foreground">
        {controls}
      </div>
    </li>
  );
}

export function SkillGroupCard({
  label,
  skills,
  matched,
  initialSearch,
  projectRoot,
  repositoryUrl,
  actions,
}: {
  label: string;
  skills: InstalledSkill[];
  matched: number;
  initialSearch?: string;
  projectRoot?: string;
  repositoryUrl: string | null;
  actions: SkillManagement;
}) {
  const { t } = useTranslation();
  const first = skills[0];
  const group = first.group;
  const sharedSummary = actions.personal && !!first.sharing;
  const writable = !sharedSummary && !actions.linkedGroups.has(group);
  const removeLabel = t(
    projectRoot ? 'skills.removeProjectNamed' : 'skills.removeGroupNamed',
    { name: group },
  );
  const count =
    matched === skills.length
      ? t('skills.groupSize', { count: skills.length })
      : t('skills.groupMatches', {
          count: matched,
          total: skills.length,
        });
  const invalid = skills.filter((skill) => !skill.valid).length;
  return (
    <Sheet>
      <ManagementCard
        title={label}
        icon={Folder}
        status={
          <Badge variant="outline">
            {t(projectRoot ? 'skills.wholeProject' : 'skills.group')}
          </Badge>
        }
        trigger={
          <SheetTrigger asChild>
            <ManagementCardTrigger
              disabled={actions.disabled}
              aria-label={t('skills.viewGroupNamed', { name: label })}
            >
              {t('skills.viewGroup')}
            </ManagementCardTrigger>
          </SheetTrigger>
        }
        actions={
          <>
            {projectRoot && <ShareButton skill={first} actions={actions} />}
            {writable && repositoryUrl && (
              <>
                <Button variant="ghost" size="icon-sm" asChild>
                  <a
                    href={repositoryUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={t('skills.openRepository', { name: group })}
                    title={t('skills.openRepository', { name: group })}
                  >
                    <ExternalLink />
                  </a>
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={actions.disabled}
                  onClick={() => actions.onUpdateGroup(group)}
                  aria-label={t('skills.updateGroupNamed', { name: group })}
                  title={t('skills.updateGroupNamed', { name: group })}
                >
                  <RefreshCw
                    className={
                      actions.updatingGroup === group
                        ? 'animate-spin text-primary motion-reduce:animate-none'
                        : undefined
                    }
                  />
                </Button>
              </>
            )}
            {writable && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="hover:text-destructive"
                disabled={actions.disabled}
                aria-label={removeLabel}
                title={removeLabel}
                onClick={() => actions.onRemoveGroup(group)}
              >
                <Trash2 />
              </Button>
            )}
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {count}
          {invalid > 0 && (
            <Badge variant="destructive">
              {t('skills.invalidCount', { count: invalid })}
            </Badge>
          )}
        </div>
        <SkillSharingBadges
          sharing={sharedSummary || projectRoot ? first.sharing : undefined}
          published={
            projectRoot ? actions.publishedByPath.get(first.path) : undefined
          }
        />
      </ManagementCard>
      <SheetContent className="w-full gap-0 sm:max-w-xl">
        <div className="space-y-2 border-b px-5 py-5 pr-14 sm:pl-6">
          <SheetTitle className="break-all">{label}</SheetTitle>
          <SheetDescription>
            {t('skills.groupSize', { count: skills.length })}
          </SheetDescription>
          {projectRoot && (
            <p className="break-all font-mono text-xs text-muted-foreground">
              {t('skills.projectRoot', { path: projectRoot })}
            </p>
          )}
        </div>
        <GroupSkills
          skills={skills}
          initialSearch={initialSearch}
          actions={actions}
        />
      </SheetContent>
    </Sheet>
  );
}

function GroupSkills({
  skills,
  initialSearch,
  actions,
}: {
  skills: InstalledSkill[];
  initialSearch?: string;
  actions: SkillManagement;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState(initialSearch ?? '');
  const visible = filterInstalledSkills(skills, search);
  return (
    <>
      {(skills.length > 1 || search) && (
        <div className="border-b px-5 py-3 sm:px-6">
          <ManagementSearch
            search={search}
            onSearch={setSearch}
            placeholder={t('skills.filter')}
          />
        </div>
      )}
      <ScrollArea
        className="min-h-0 flex-1"
        viewportProps={{ className: '[&>div]:block!' }}
      >
        {visible.length ? (
          <ul className="divide-y">
            {visible.map((skill) => (
              <ManagedSkill key={skill.path} skill={skill} actions={actions} />
            ))}
          </ul>
        ) : (
          <p className="p-6 text-center text-sm text-muted-foreground">
            {t('skills.noMatches')}
          </p>
        )}
      </ScrollArea>
    </>
  );
}
