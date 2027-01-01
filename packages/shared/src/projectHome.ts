import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";

/** Claude Code asks a silent turn for a visible reply, and its placeholder for none comes back. */
export const NO_REPLY_TEXT = "No response requested.";

export const isSilentReply = (text: string): boolean => ["", NO_REPLY_TEXT].includes(text.trim());

/** The repositories and folders someone added to a project, without those found inside it. */
export const addedProjectFolders = (project: {
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
}): ReadonlyArray<ProjectTrackedFolder> =>
  project.trackedFolders?.filter((folder) => folder.discovered !== true) ?? [];

/**
 * Whether a project joins repositories, so it is not one to join with others itself. A repository
 * that only tracks more folders beside its own is still a repository.
 */
export const joinsRepositories = (project: {
  readonly homeThreadId?: string | null | undefined;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}): boolean =>
  project.homeThreadId != null ||
  (project.repositoryIdentity == null && addedProjectFolders(project).length > 0);
