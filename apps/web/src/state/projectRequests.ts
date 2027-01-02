import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadOfProject } from "@t3tools/client-runtime/state/project-home";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";

import { environmentProjects } from "./projects";

type Threads = ReadonlyArray<EnvironmentThreadShell>;

/** The statuses in which a thread stands still until the user answers it. */
const ASKING: ReadonlySet<ThreadListStatus> = new Set(["input", "approval", "action", "request"]);
const NO_THREADS: Threads = [];

/**
 * The threads that ask something of the user above this thread's message box: of the project it
 * runs, on every machine, or else of the captain it is.
 */
export const withProjectRequests = (input: {
  readonly captainThreadInputsAtom: (ref: ScopedThreadRef) => Atom.Atom<Threads>;
  readonly threadShellsAtom: Atom.Atom<Threads>;
}) => {
  const family = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [
      ScopedThreadRef["environmentId"],
      ScopedThreadRef["threadId"],
    ];
    let previous = NO_THREADS;
    return Atom.make((get): Threads => {
      const project = get(environmentProjects.projectsAtom).find(
        (candidate) =>
          candidate.homeThreadId === threadId && candidate.environmentId === environmentId,
      );
      if (project === undefined) {
        return get(input.captainThreadInputsAtom({ environmentId, threadId }));
      }
      const now = new Date().toISOString();
      const next = get(input.threadShellsAtom).filter(
        (thread) =>
          thread.id !== threadId &&
          isThreadOfProject(project, thread) &&
          thread.archivedAt === null &&
          thread.settledOverride !== "settled" &&
          thread.delegatedFrom == null &&
          isListedThreadLineage(thread.lineage) &&
          ASKING.has(resolveThreadListStatus(thread)) &&
          !effectiveSnoozed(thread, { now }),
      );
      if (next.length === previous.length && next.every((thread, at) => thread === previous[at])) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`project-request-threads:${key}`));
  });
  return ({ environmentId, threadId }: ScopedThreadRef) =>
    family(JSON.stringify([environmentId, threadId]));
};
