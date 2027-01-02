import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isThreadOfProject, orderProjectThreads } from "@t3tools/client-runtime/state/project-home";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { resolveSettledThreadTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";

import { useSnoozeWakeClock } from "../components/Sidebar.logic";
import { useVisibleThreadShells } from "../state/entities";

export interface ProjectHomeThreads {
  /** Most urgent first. */
  readonly open: ReadonlyArray<EnvironmentThreadShell>;
  /** The next to wake first. */
  readonly snoozed: ReadonlyArray<EnvironmentThreadShell>;
  /** The latest to settle first. */
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
}

const NO_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];

/** The threads of the project `threadId` is the home of; none for any other thread. */
export function useProjectHomeThreads(
  project: EnvironmentProject | null,
  threadId: string | null,
): ProjectHomeThreads {
  const isHome = project !== null && threadId !== null && project.homeThreadId === threadId;
  const shells = useVisibleThreadShells(isHome);
  const threads = isHome
    ? shells.filter(
        (thread) =>
          isThreadOfProject(project, thread) &&
          thread.id !== threadId &&
          thread.archivedAt === null &&
          thread.delegatedFrom == null &&
          isListedThreadLineage(thread.lineage),
      )
    : NO_THREADS;
  const now = new Date(useSnoozeWakeClock(threads)).toISOString();
  const open: EnvironmentThreadShell[] = [];
  const snoozed: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  for (const thread of threads) {
    if (effectiveSnoozed(thread, { now })) snoozed.push(thread);
    else if (thread.settledOverride === "settled") settled.push(thread);
    else open.push(thread);
  }
  return {
    open: orderProjectThreads(open),
    snoozed: snoozed.sort((left, right) =>
      (left.snoozedUntil ?? "").localeCompare(right.snoozedUntil ?? ""),
    ),
    settled: settled.sort((left, right) =>
      (resolveSettledThreadTimestamp(right) ?? "").localeCompare(
        resolveSettledThreadTimestamp(left) ?? "",
      ),
    ),
  };
}
