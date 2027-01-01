import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import { msg, useGT, useMessages } from "gt-react";
import {
  BookOpenTextIcon,
  CircleDashedIcon,
  FolderGit2Icon,
  PlusIcon,
  RotateCwIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useRemoveClonedProject } from "../../hooks/useRemoveClonedProject";
import { useProjects } from "../../state/entities";
import { useEnvironmentLabel } from "../../state/environments";
import { useEnvironmentProjectClones } from "../../state/projectClones";
import { projectEnvironment } from "../../state/projects";
import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { textDirection } from "../../textDirection";
import { ProjectMachineIcon } from "../projectHome/ProjectMachine";
import { openProjectInstructions } from "../projectHome/projectInstructionsStore";
import { ProjectRepositoryField } from "../projectHome/ProjectRepositoryField";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

/** A project's repositories, one field to add another, and what every agent is told. */
export function ThreadDetailsProjectRepositories(props: { readonly project: EnvironmentProject }) {
  const { project } = props;
  const { environmentId } = project;
  const gt = useGT();
  const m = useMessages();
  const canEdit = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const clones = useEnvironmentProjectClones(environmentId);
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const cancelClone = useAtomCommand(sourceControlEnvironment.cancelProjectClone, {
    reportFailure: false,
  });
  const removeClonedProject = useRemoveClonedProject();
  const copies = useProjects().filter((candidate) =>
    project.copies?.some(
      (copy) => copy.environmentId === candidate.environmentId && copy.projectId === candidate.id,
    ),
  );
  const [adding, setAdding] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const cloneOf = (folder: ProjectTrackedFolder) =>
    clones.find(
      (candidate) => candidate.destinationPath === folder.path && candidate.phase !== "done",
    );
  // One that is still arriving comes first, next to the field it was asked for in.
  const folders = (project.trackedFolders ?? [])
    .map((folder) => ({ folder, clone: cloneOf(folder) }))
    .toSorted((left, right) => Number(right.clone != null) - Number(left.clone != null));

  const change = async (
    input: Pick<Parameters<typeof updateProject>[0]["input"], "trackFolders" | "untrackFolders">,
    failureTitle: string,
  ): Promise<boolean> => {
    const result = await updateProject({
      environmentId,
      input: { projectId: project.id, ...input },
    });
    if (result._tag === "Success") return true;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failureTitle,
        description: formatEnvironmentQueryError(result.cause, m),
      }),
    );
    return false;
  };
  const remove = async (folder: ProjectTrackedFolder, clone: ProjectCloneSnapshot | undefined) => {
    const failureTitle = gt`Could not remove ${{ repository: folder.name }}`;
    if (!(await change({ untrackFolders: [folder.path] }, failureTitle))) return;
    if (clone !== undefined) {
      // A repository that never arrived leaves nothing worth keeping.
      if (clone.phase === "running") {
        await cancelClone({ environmentId, input: { projectId: clone.projectId } });
      }
      await removeClonedProject(scopeProjectRef(environmentId, clone.projectId));
      return;
    }
    const toastId = toastManager.add({
      type: "info",
      title: gt`Removed ${{ repository: folder.name }} from ${{ project: project.title }}`,
      description: gt`Its files stay where they are.`,
      actionProps: {
        children: m(msg("Undo")),
        onClick: () => {
          toastManager.close(toastId);
          void change(
            { trackFolders: [{ path: folder.path, name: folder.name }] },
            gt`Could not add ${{ repository: folder.name }}`,
          );
        },
      },
    });
  };

  // What only another machine's copy has: a thread that needs it runs there.
  const here = new Set(folders.map(({ folder }) => folder.name.toLowerCase()));
  const elsewhere = copies.flatMap((copy) =>
    (copy.trackedFolders ?? [])
      .filter((folder) => !here.has(folder.name.toLowerCase()))
      .map((folder) => ({ folder, environmentId: copy.environmentId })),
  );

  const toggleLabel = adding ? gt`Close` : gt`Add a repository`;
  return (
    <ThreadDetailsSection
      headingId="project-home-repositories"
      title={gt`Repositories`}
      actions={
        canEdit ? (
          <SharedTooltipTrigger
            label={toggleLabel}
            render={
              <ThreadDetailsControl
                ref={toggleRef}
                part="icon"
                aria-label={toggleLabel}
                aria-expanded={adding}
                onClick={() => setAdding((value) => !value)}
              />
            }
          >
            {adding ? (
              <XIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            ) : (
              <PlusIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            )}
          </SharedTooltipTrigger>
        ) : null
      }
    >
      <div>
        {adding ? (
          <ProjectRepositoryField
            project={project}
            onAdd={(folder) =>
              change({ trackFolders: [folder] }, gt`Could not add ${{ repository: folder.name }}`)
            }
            onClose={() => {
              // Focus shows the button's tooltip, which must already say what it does now.
              flushSync(() => setAdding(false));
              toggleRef.current?.focus();
            }}
          />
        ) : null}
        {folders.map(({ folder, clone }) => (
          <RepositoryRow
            key={folder.path}
            project={project}
            folder={folder}
            clone={clone}
            onRemove={
              canEdit && folder.discovered !== true ? () => void remove(folder, clone) : undefined
            }
          />
        ))}
        {elsewhere.map(({ environmentId, folder }) => (
          <RepositoryElsewhere
            key={`${environmentId}:${folder.path}`}
            environmentId={environmentId}
            folder={folder}
          />
        ))}
        <ThreadDetailsControl
          size="sm"
          variant="ghost"
          className="w-full"
          onClick={() => openProjectInstructions(scopeProjectRef(environmentId, project.id))}
        >
          <BookOpenTextIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground/85">
            {(project.instructions ?? "").trim() === "" ? gt`Add instructions` : gt`Instructions`}
          </span>
        </ThreadDetailsControl>
      </div>
    </ThreadDetailsSection>
  );
}

function RepositoryElsewhere(props: {
  readonly environmentId: EnvironmentId;
  readonly folder: ProjectTrackedFolder;
}) {
  const gt = useGT();
  const machine = useEnvironmentLabel(props.environmentId) ?? "";
  return (
    <div className={`flex h-8 items-center ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS}`}>
      <FolderGit2Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span
        className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/85"
        dir={textDirection(props.folder.name)}
      >
        {props.folder.name}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground">{gt`Only on ${{ machine }}`}</span>
      <ProjectMachineIcon environmentId={props.environmentId} />
    </div>
  );
}

function RepositoryRow(props: {
  readonly project: EnvironmentProject;
  readonly folder: ProjectTrackedFolder;
  readonly clone: ProjectCloneSnapshot | undefined;
  /** Missing for a repository inside the project's own folder, which always belongs. */
  readonly onRemove: (() => void) | undefined;
}) {
  const { clone, folder, project } = props;
  const gt = useGT();
  const retryClone = useAtomCommand(sourceControlEnvironment.retryProjectClone);
  return (
    <div
      className={`group/repository flex h-8 items-center rounded-lg focus-within:bg-black/[0.035] hover:bg-black/[0.035] dark:focus-within:bg-white/[0.08] dark:hover:bg-white/[0.08] ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS}`}
    >
      <FolderGit2Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <SharedTooltipTrigger
        label={<bdi dir="ltr">{folder.path}</bdi>}
        render={
          <span
            className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/85"
            dir={textDirection(folder.name)}
          />
        }
      >
        {folder.name}
      </SharedTooltipTrigger>
      {clone === undefined ? null : clone.phase === "running" ? (
        <span className="flex shrink-0 items-center gap-1 text-xs text-info-foreground tabular-nums">
          <CircleDashedIcon aria-hidden className="size-3.5" />
          {clone.percent === null
            ? gt({ context: "a repository is being cloned" })`Cloning`
            : gt`Cloning ${{ percent: clone.percent }}%`}
        </span>
      ) : (
        <SharedTooltipTrigger
          label={clone.error ?? gt`The clone was cancelled.`}
          render={
            <ThreadDetailsControl
              part="meta"
              tone="destructive"
              onClick={() =>
                void retryClone({
                  environmentId: project.environmentId,
                  input: { projectId: clone.projectId },
                })
              }
            />
          }
        >
          <RotateCwIcon aria-hidden className="size-3" />
          {gt`Retry clone`}
        </SharedTooltipTrigger>
      )}
      {props.onRemove === undefined ? null : (
        // Out of the way until the row is pointed at or focused; a touch screen always shows it.
        <span className="-me-1 flex opacity-0 group-focus-within/repository:opacity-100 group-hover/repository:opacity-100 pointer-coarse:opacity-100">
          <SharedTooltipTrigger
            label={gt`Remove from the project`}
            render={
              <ThreadDetailsControl
                part="icon"
                aria-label={gt`Remove ${{ repository: folder.name }} from the project`}
                onClick={props.onRemove}
              />
            }
          >
            <XIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          </SharedTooltipTrigger>
        </span>
      )}
    </div>
  );
}
