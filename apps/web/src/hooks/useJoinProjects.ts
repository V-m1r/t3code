import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { getNewProjectPathPreview } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { addPickedFolder, type PickedFolder } from "@t3tools/client-runtime/state/project-setup";
import { repositoryGroupingKeyOf, type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectMoveRepository } from "@t3tools/contracts/projectMove";
import { repositoryCloneUrl } from "@t3tools/shared/repositoryProjects";
import { useGT, useMessages } from "gt-react";

import type { DraftId } from "../composerDraftStore";
import { newProjectId } from "../lib/utils";
import { readProjects } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { projectMoveEnvironment } from "../state/projectMove";
import { projectEnvironment } from "../state/projects";
import { formatEnvironmentQueryError } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useOpenProjectHome } from "./useOpenProjectHome";
import { useMoveThreadToProject } from "./useMoveThreadToProject";

/** Whether a new project of this name would land in the folder of one that exists. */
export function isProjectNameTaken(
  environmentId: EnvironmentProject["environmentId"],
  name: string,
) {
  const root = readEnvironment(environmentId)?.serverConfig?.newProjectsRoot ?? null;
  const folder = root === null ? null : getNewProjectPathPreview(root, name);
  return readProjects().some(
    (project) => project.environmentId === environmentId && project.workspaceRoot === folder,
  );
}

/** What another machine finds or clones a project's repository by. */
export const moveRepositoryOf = ({
  repositoryIdentity,
  title,
}: Pick<EnvironmentProject, "repositoryIdentity" | "title">): ProjectMoveRepository =>
  repositoryIdentity == null
    ? { key: `folder:${title}`, name: title, cloneUrl: null }
    : {
        key: repositoryGroupingKeyOf(repositoryIdentity),
        name: title,
        cloneUrl: repositoryCloneUrl(repositoryIdentity),
      };

/** Makes one project of several and opens its conversation. Resolves to why it could not. */
export function useJoinProjects() {
  const gt = useGT();
  const m = useMessages();
  const createProject = useOrchestrationCommand(projectEnvironment.create, {
    reportFailure: false,
  });
  const prepare = useAtomCommand(projectMoveEnvironment.prepare, { reportFailure: false });
  /** The repositories as another machine has them. What it lacks is cloned while work starts. */
  const foldersOn = async (
    environmentId: EnvironmentProject["environmentId"],
    projects: ReadonlyArray<EnvironmentProject>,
  ): Promise<ReadonlyArray<PickedFolder> | string> => {
    const machine = readEnvironment(environmentId)?.label ?? "";
    const result = await prepare({
      environmentId,
      input: { repositories: projects.map(moveRepositoryOf) },
    });
    if (result._tag === "Failure") return formatEnvironmentQueryError(result.cause, m);
    const folders: PickedFolder[] = [];
    for (const { error, name, path } of result.value.repositories) {
      if (path === undefined) {
        return error === undefined
          ? gt`${{ repository: name }} has no remote, so ${{ machine }} cannot clone it.`
          : gt`${{ machine }} could not clone ${{ repository: name }}: ${{ error }}`;
      }
      folders.push({ path, name });
    }
    return folders;
  };
  const openHome = useOpenProjectHome();
  const { moveToProject } = useMoveThreadToProject();
  return async (input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly name: string;
    /** Where the project runs; the machine the projects are on unless another is chosen. */
    readonly environmentId?: EnvironmentProject["environmentId"] | undefined;
    /** The unsent draft whose message moves along. */
    readonly draftId: DraftId | null;
    /** A thread that asked for the project, and joins it. */
    readonly threadRef: ScopedThreadRef | null;
  }): Promise<string | null> => {
    const [first] = input.projects;
    if (first === undefined) return null;
    const environmentId = input.environmentId ?? first.environmentId;
    const root = readEnvironment(environmentId)?.serverConfig?.newProjectsRoot ?? null;
    const workspaceRoot = root === null ? null : getNewProjectPathPreview(root, input.name);
    if (workspaceRoot === null) return gt`This machine has no folder for new projects.`;
    if (isProjectNameTaken(environmentId, input.name)) {
      return gt`A project named ${{ name: input.name }} already exists.`;
    }
    const folders =
      environmentId === first.environmentId
        ? input.projects.map((project) => ({ path: project.workspaceRoot, name: project.title }))
        : await foldersOn(environmentId, input.projects);
    if (typeof folders === "string") return folders;
    const projectId = newProjectId();
    const created = await createProject({
      environmentId,
      input: {
        projectId,
        title: input.name,
        workspaceRoot,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
        trackedFolders: folders.reduce<ReadonlyArray<PickedFolder>>(addPickedFolder, []),
      },
    });
    if (created._tag === "Failure") return formatEnvironmentQueryError(created.cause, m);
    const projectRef = scopeProjectRef(environmentId, projectId);
    if (input.threadRef !== null) await moveToProject(input.threadRef, projectId, input.name);
    await openHome(projectRef, input.name, input.draftId);
    return null;
  };
}
