import { useId } from 'react';
import { ChevronRight, Folder } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  skillGroupRepositoryUrl,
  type InstalledSkill,
} from '@aime/shared/skills';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  SkillGroupCard,
  ManagedSkill,
  type SkillManagement,
} from './skill-cards';
import { SkillDetails, SkillStatus } from './skill-details';
import {
  filterInstalledSkills,
  selectableSkills,
  selectionState,
} from './selection';

type Selection = {
  mode: 'select';
  disabled?: boolean;
  selected: ReadonlySet<string>;
  onSelect: (skill: InstalledSkill, checked: boolean) => void;
  onSelectGroup: (skills: InstalledSkill[], checked: boolean) => void;
};

type Props = {
  skills: InstalledSkill[];
  search?: string;
} & (SkillManagement | Selection);

export function InstalledSkillsList(props: Props) {
  const { t } = useTranslation();
  const groups = new Map<string, InstalledSkill[]>();
  for (const skill of props.skills) {
    const sharing = props.mode === 'manage' && props.personal && skill.sharing;
    const key = sharing
      ? JSON.stringify([
          skill.group,
          sharing.scope,
          sharing.scope === 'project' && sharing.projectId,
        ])
      : skill.group;
    const group = groups.get(key) ?? [];
    group.push(skill);
    groups.set(key, group);
  }
  const items = [];
  for (const [key, skills] of groups) {
    const visible = filterInstalledSkills(
      skills,
      props.search,
      props.mode === 'manage',
    );
    if (!visible.length) continue;
    const group = skills[0].group;
    if (props.mode === 'manage' && !group) {
      for (const skill of visible) {
        items.push(
          <ManagedSkill
            key={JSON.stringify([key, skill.path])}
            skill={skill}
            actions={props}
          />,
        );
      }
      continue;
    }
    const projectRoot = skills.find((skill) => skill.projectRoot)?.projectRoot;
    const sourceType = skills.find((skill) => skill.sourceType)?.sourceType;
    const archive = sourceType
      ? sourceType === 'archive'
      : group.startsWith('@local/') || (!!projectRoot && !group.includes('/'));
    const label = archive
      ? t('skills.archiveGroup', { name: group.replace(/^@local\//, '') })
      : group || t('skills.localGroup');
    const details = { label, projectRoot, skills };
    items.push(
      props.mode === 'manage' ? (
        <SkillGroupCard
          key={key}
          {...details}
          matched={visible.length}
          initialSearch={props.search}
          repositoryUrl={archive ? null : skillGroupRepositoryUrl(group)}
          actions={props}
        />
      ) : (
        <SelectionGroup
          key={key}
          {...details}
          visible={visible}
          selection={props}
        />
      ),
    );
  }
  if (!items.length && props.mode === 'manage') {
    return (
      <p className="col-span-full px-5 py-16 text-center text-sm text-muted-foreground">
        {t('skills.noMatches')}
      </p>
    );
  }
  return items;
}

function SelectionGroup({
  label,
  projectRoot,
  skills,
  visible,
  selection,
}: {
  label: string;
  projectRoot?: string;
  skills: InstalledSkill[];
  visible: InstalledSkill[];
  selection: Selection;
}) {
  const { t } = useTranslation();
  const id = useId();
  const heading = (
    <>
      <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 break-all">{label}</span>
      {projectRoot && (
        <Badge variant="secondary">{t('skills.wholeProject')}</Badge>
      )}
      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
        {skills.length}
      </span>
    </>
  );
  return (
    <Collapsible defaultOpen asChild>
      <section aria-label={label}>
        <div className="flex items-center border-b bg-muted/50">
          <Checkbox
            className="ml-4 sm:ml-5"
            aria-label={t('skills.selectGroup', { name: label })}
            checked={selectionState(skills, selection.selected)}
            disabled={selection.disabled || !selectableSkills(skills).length}
            onCheckedChange={(checked) =>
              selection.onSelectGroup(skills, checked === true)
            }
          />
          <h2 className="min-w-0 flex-1 text-sm font-medium">
            {skills[0].group ? (
              <CollapsibleTrigger className="flex w-full items-center gap-2 px-4 py-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5 [&[data-state=open]>svg:first-child]:rotate-90">
                <ChevronRight
                  className="size-4 shrink-0 text-muted-foreground transition-transform"
                  aria-hidden
                />
                {heading}
              </CollapsibleTrigger>
            ) : (
              <div className="flex items-center gap-2 px-4 py-3 sm:px-5">
                {heading}
              </div>
            )}
          </h2>
        </div>
        <CollapsibleContent>
          {projectRoot && (
            <p className="break-all border-b px-4 py-2 font-mono text-xs text-muted-foreground sm:px-5">
              {t('skills.projectRoot', { path: projectRoot })}
            </p>
          )}
          <div className="divide-y">
            {visible.map((skill) => (
              <article
                key={skill.path}
                className="flex items-start gap-3 px-4 py-4 sm:px-5"
              >
                <Checkbox
                  id={`${id}-${skill.path}`}
                  className="mt-1"
                  aria-label={t('skills.selectSkill', { name: skill.name })}
                  checked={selection.selected.has(skill.path)}
                  disabled={selection.disabled || !skill.valid}
                  onCheckedChange={(checked) =>
                    selection.onSelect(skill, checked === true)
                  }
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="break-all text-sm font-medium">
                      <label
                        className="cursor-pointer"
                        htmlFor={`${id}-${skill.path}`}
                      >
                        {skill.name}
                      </label>
                    </h3>
                    <SkillStatus skill={skill} />
                  </div>
                  <SkillDetails skill={skill} />
                </div>
              </article>
            ))}
          </div>
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}
