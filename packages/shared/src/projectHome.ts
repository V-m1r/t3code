import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ThreadCaptain } from "@t3tools/contracts/orchestrationV2";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";

/** Claude Code asks a silent turn for a visible reply, and its placeholder for none comes back. */
const NO_REPLY_TEXT = "No response requested.";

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

/** Starts the id of a main thread's reply as official apps read it. Web and desktop show the reply itself. */
export const PROJECT_REPLY_ITEM_PREFIX = "turn-item:project-reply:";

export const isProjectReplyItem = (item: { readonly id: string }): boolean =>
  item.id.startsWith(PROJECT_REPLY_ITEM_PREFIX);

/**
 * The captain a thread is, unless it is the main thread of a project. That one is stored as a
 * captain too, and still replies, takes messages and uses its tools as any thread does.
 */
export const ordinaryCaptain = (thread: {
  readonly captain?: ThreadCaptain | null | undefined;
}): ThreadCaptain | null =>
  thread.captain == null || thread.captain.project === true ? null : thread.captain;
