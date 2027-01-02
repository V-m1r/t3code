import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { projectOnMachines } from "@t3tools/client-runtime/state/project-home";
import { unloadedOlderSettledCount } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "./olderSettledShelf";
import { olderSettledThreads } from "./threads";

type ProjectOnMachines = Parameters<typeof projectOnMachines>[0];

const settledScopesOf = (project: ProjectOnMachines) =>
  projectOnMachines(project).map(({ environmentId, id }) => ({ environmentId, projectIds: [id] }));

/**
 * For each project (by `environmentId:projectId`), its older settled threads that are not local,
 * those of its copies on other machines included.
 */
export function useUnloadedSettledCounts(
  projects: ReadonlyArray<ProjectOnMachines>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<string, number> {
  const environmentIds = new Set<EnvironmentId>();
  for (const project of projects) {
    environmentIds.add(project.environmentId);
    for (const copy of project.copies ?? []) environmentIds.add(copy.environmentId);
  }
  const shelf = useAtomValue(
    olderSettledThreads.shelfAtom(
      [...environmentIds].sort().map((environmentId) => ({
        scope: { environmentId, projectIds: null },
        pages: 0,
      })),
    ),
  );
  return new Map(
    projects.map((project) => [
      `${project.environmentId}:${project.id}`,
      unloadedOlderSettledCount({
        olderSettled: (environmentId) => shelf.get(environmentId)?.older ?? null,
        scopes: settledScopesOf(project),
        threads,
      }),
    ]),
  );
}

/** Reads one project's older settled threads while fewer than `visibleCount` can be listed. */
export function useProjectSettledPages(input: {
  readonly project: ProjectOnMachines;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
  readonly visibleCount: number;
}) {
  const shelf = useOlderSettledShelf({
    scopes: settledScopesOf(input.project),
    expanded: true,
    visibleCount: input.visibleCount,
  });
  const failed = useOlderSettledShelfGrowth(shelf, input.settled.filter(shelf.isListed));
  return { loading: shelf.loading, failed, retry: shelf.retry };
}
