import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import { projectSearchPathTerm } from "@t3tools/shared/paletteSearch";
import { mSource, part, plural, T, useGT } from "gt-react";
import { MessageSquareDashedIcon } from "lucide-react";
import { Fragment } from "react";

import type { MessageResolver } from "../i18n/messages";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import type { Project } from "../types";
import {
  buildCommandPaletteProjectMetadata,
  buildProjectActionItems,
  type CommandPaletteActionItem,
  type CommandPaletteItemPin,
  type CommandPaletteProject,
  ITEM_ICON_CLASS,
} from "./CommandPalette.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ProjectFavicon } from "./ProjectFavicon";
import type { ProjectTick } from "./projectHome/ProjectTicks";
import { StartTruncatedPath } from "./StartTruncatedPath";
import { COMMAND_PALETTE_META_ICON_CLASS, CommandPaletteMetaDot } from "./ThreadCommandSubtitle";
import { textDirection } from "~/textDirection";

export interface CommandPaletteProjectLocation {
  readonly kind: "local" | "remote";
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly homeDirectory?: string | undefined;
}

export const NEW_THREAD_NO_PROJECT_VALUE = "new-thread-in:no-project";

interface ProjectItemsInput {
  readonly projectGroupByTargetKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  readonly locationByEnvironmentId: ReadonlyMap<EnvironmentId, CommandPaletteProjectLocation>;
  readonly runProject: (project: CommandPaletteProject) => Promise<void>;
  readonly pin?: (project: CommandPaletteProject) => CommandPaletteItemPin | null;
  readonly tick?: (project: CommandPaletteProject) => ProjectTick | null;
}

/** A grouped project shows a nested checkout's icon when its own has none, as the sidebar does. */
function projectFaviconIcon(input: ProjectItemsInput) {
  return (project: CommandPaletteProject) => (
    <ProjectFavicon
      project={project}
      fallbackProjects={groupIconFallbacks(
        input.projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`)
          ?.memberProjects ?? [],
        project,
      )}
      className={ITEM_ICON_CLASS}
    />
  );
}

/** Projects as root search results; a grouped project matches on every member. */
export function buildProjectSearchItems(
  input: ProjectItemsInput & { readonly projects: ReadonlyArray<CommandPaletteProject> },
  resolve: MessageResolver = mSource,
) {
  const membersOf = (project: CommandPaletteProject) =>
    input.projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`)?.memberProjects ?? [
      project,
    ];
  return buildProjectActionItems({
    projects: input.projects,
    valuePrefix: "project",
    searchTerms: (project) =>
      buildCommandPaletteProjectMetadata(
        {
          projects: membersOf(project),
          locationByEnvironmentId: input.locationByEnvironmentId,
        },
        resolve,
      ).searchTerms,
    renderDescription: (project) => {
      const members = membersOf(project);
      const metadata = buildCommandPaletteProjectMetadata(
        {
          projects: members,
          locationByEnvironmentId: input.locationByEnvironmentId,
        },
        resolve,
      );
      return members.length > 1 ? (
        <span className="truncate">
          {metadata.environmentLabels.map((label, index) => (
            <Fragment key={label}>
              {index > 0 ? " · " : null}
              <bdi dir={textDirection(label)}>{label}</bdi>
            </Fragment>
          ))}
        </span>
      ) : (
        <ProjectLocationDescription
          {...(joinsRepositories(project)
            ? { repositoryCount: project.trackedFolders?.length ?? 0 }
            : {})}
          location={input.locationByEnvironmentId.get(project.environmentId)}
          workspaceRoot={project.workspaceRoot}
        />
      );
    },
    icon: projectFaviconIcon(input),
    runProject: input.runProject,
    ...(input.pin ? { pin: input.pin } : {}),
  });
}

/** Projects to start a thread in or move one to, with the "No project" row in its place. */
export function buildNewThreadInProjectItems(
  input: ProjectItemsInput & {
    readonly searchScope: "group" | "project";
    readonly entries: ReadonlyArray<{
      readonly group: Pick<SidebarProjectSnapshot, "displayName" | "pinned">;
      readonly targetProject: Project;
      readonly isPreferred: boolean;
    }>;
    readonly isScratch: (project: Project) => boolean;
    readonly currentProjectKey: string | null;
    readonly noProject: Pick<CommandPaletteActionItem, "title" | "shortcutCommand" | "run"> | null;
  },
): CommandPaletteActionItem[] {
  const entries = input.entries.map((entry) => ({
    ...entry,
    isScratch: input.isScratch(entry.targetProject),
    pinned: entry.group.pinned,
  }));
  const items = buildProjectActionItems({
    projects: entries
      .filter((entry) => !entry.isScratch)
      .map(({ group, targetProject }) => ({ ...targetProject, displayName: group.displayName })),
    valuePrefix: "new-thread-in",
    searchTerms: (project) => {
      const group =
        input.searchScope === "group"
          ? input.projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`)
          : undefined;
      const location = input.locationByEnvironmentId.get(project.environmentId);
      return [
        ...(group?.memberProjects.flatMap((member) => {
          const pathTerm = projectSearchPathTerm(member.workspaceRoot);
          return pathTerm ? [member.title, pathTerm] : [member.title];
        }) ?? []),
        ...(location ? [location.label] : []),
      ];
    },
    renderDescription: (project) =>
      input.tick ? (
        <ProjectPath
          location={input.locationByEnvironmentId.get(project.environmentId)}
          showsMachine={input.locationByEnvironmentId.size > 1}
          workspaceRoot={project.workspaceRoot}
        />
      ) : (
        <ProjectLocationDescription
          location={input.locationByEnvironmentId.get(project.environmentId)}
          workspaceRoot={project.workspaceRoot}
          current={input.currentProjectKey === `${project.environmentId}:${project.id}`}
        />
      ),
    icon: projectFaviconIcon(input),
    runProject: input.runProject,
    ...(input.pin ? { pin: input.pin } : {}),
    ...(input.tick ? { tick: input.tick } : {}),
  });
  if (input.noProject === null) return items;
  return [
    ...items,
    {
      kind: "action",
      value: NEW_THREAD_NO_PROJECT_VALUE,
      searchTerms: ["no project", "without project", "none"],
      icon: <MessageSquareDashedIcon className={ITEM_ICON_CLASS} />,
      ...(input.tick ? { tick: null } : {}),
      ...input.noProject,
    },
  ];
}

/** Where a project is, on its name's line. The end of a long path tells projects apart. */
function ProjectPath(props: {
  readonly location: CommandPaletteProjectLocation | undefined;
  readonly showsMachine: boolean;
  readonly workspaceRoot: string;
}) {
  const { location, workspaceRoot } = props;
  const home = location?.homeDirectory;
  const path =
    home !== undefined && workspaceRoot.startsWith(`${home}/`)
      ? `~${workspaceRoot.slice(home.length)}`
      : workspaceRoot;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1">
      {props.showsMachine && location !== undefined ? (
        <>
          <span className="shrink-0">{location.label}</span>
          <CommandPaletteMetaDot />
        </>
      ) : null}
      <StartTruncatedPath path={path} />
    </span>
  );
}

function ProjectLocationDescription(props: {
  readonly location: CommandPaletteProjectLocation | undefined;
  readonly workspaceRoot: string;
  readonly current?: boolean;
  /** Set for a project that joins repositories, whose own folder says nothing about it. */
  readonly repositoryCount?: number;
}) {
  const gt = useGT();
  const location: CommandPaletteProjectLocation = props.location ?? {
    kind: "remote",
    label: gt({ context: "machine location" })`Remote`,
    machine: "server",
  };
  return (
    <span className="flex min-w-0 items-center gap-1">
      {props.current ? (
        <>
          <span className="shrink-0">
            <T context="this project is the current one">Current</T>
          </span>
          <CommandPaletteMetaDot />
        </>
      ) : null}
      <span className="inline-flex min-w-0 items-center gap-1">
        {location.kind === "remote" ? (
          <EnvironmentMachineIcon
            aria-hidden
            kind={location.machine}
            className={COMMAND_PALETTE_META_ICON_CLASS}
          />
        ) : null}
        <span className="truncate" dir={textDirection(location.label)}>
          {location.label}
        </span>
      </span>
      <CommandPaletteMetaDot />
      {props.repositoryCount === undefined ? (
        <span dir="ltr" className="min-w-0 flex-1 truncate">
          {props.workspaceRoot}
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate">
          {gt`${plural(
            { count: props.repositoryCount },
            {
              one: part`${{ count: props.repositoryCount }} repository`,
              other: part`${{ count: props.repositoryCount }} repositories`,
            },
          )}`}
        </span>
      )}
    </span>
  );
}
