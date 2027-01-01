import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { projectThreadRepository } from "@t3tools/client-runtime/state/project-home";

import { filesystemEnvironment } from "../state/filesystem";
import { useEnvironmentQuery } from "../state/query";

/**
 * What a project's thread works in, for the card about it. A thread started from the main
 * conversation works in a folder named after the project, so only the server knows which
 * repositories are inside.
 */
export function useProjectThreadRepository(
  project: EnvironmentProject | null,
  thread: EnvironmentThreadShell | null,
): string | null {
  const named =
    project === null || thread === null ? null : projectThreadRepository(project, thread);
  const { data } = useEnvironmentQuery(
    named === null && thread !== null && thread.worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: thread.environmentId,
          input: { worktreePath: thread.worktreePath },
        })
      : null,
  );
  return named ?? (data?.taskFolder?.repositories.map(({ name }) => name).join(", ") || null);
}
