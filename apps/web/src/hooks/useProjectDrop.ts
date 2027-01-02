import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";

import { readThreadMoveTargets, threadMoveBlocker } from "../state/threadWorkspace";
import { useMoveThreadToProject } from "./useMoveThreadToProject";

interface Point {
  readonly x: number;
  readonly y: number;
}

/** A thread drag over a project that takes it: the lifted row goes home, as over a folder. */
export const dragOverProject = <
  Drag extends {
    readonly contextDrag: boolean;
    readonly overCaptain: boolean;
    readonly overFolder: boolean;
  },
>(
  drag: Drag | null,
): Drag | null =>
  drag === null || (drag.overFolder && !drag.contextDrag && !drag.overCaptain)
    ? drag
    : { ...drag, contextDrag: false, overCaptain: false, overFolder: true };

/** Dropping threads from the sidebar on a project of several repositories. */
export function useProjectDrop() {
  const gt = useGT();
  const { moveToProject } = useMoveThreadToProject();
  // A working thread counts too: the drop then says why it cannot move.
  const projectAt = (
    point: Point,
    refs: ReadonlyArray<ScopedThreadRef>,
    listed: ReadonlyMap<string, EnvironmentThreadShell>,
  ) => {
    const row = document
      .elementsFromPoint(point.x, point.y)
      .find((element) => element.closest("[data-project-group]"))
      ?.closest<HTMLElement>("[data-project-group]");
    const threads = refs.flatMap((ref) => listed.get(scopedThreadKey(ref)) ?? []);
    const [first] = threads;
    if (!row || first === undefined) return null;
    const targets = threads.map((thread) =>
      readThreadMoveTargets(thread)?.find(
        (project) => `${project.environmentId}:${project.id}` === row.dataset.projectGroup,
      ),
    );
    const [project] = targets;
    if (project === undefined || targets.includes(undefined)) return null;
    const blocker = threads.map(threadMoveBlocker).find((reason) => reason !== null) ?? null;
    return {
      row,
      threads,
      project,
      ghost: {
        title: first.title.trim() || gt`Thread`,
        count: threads.length,
        note:
          blocker === null
            ? { text: gt`Move here`, refused: false }
            : {
                text: blocker === "waiting" ? gt`Waiting for you` : gt`Still working`,
                refused: true,
              },
      },
    };
  };
  /** Returns whether the pointer was on a project that takes the threads. */
  const dropOnProject = (...drop: Parameters<typeof projectAt>): boolean => {
    const target = projectAt(...drop);
    if (target === null) return false;
    for (const thread of target.threads) {
      void moveToProject(
        scopeThreadRef(thread.environmentId, thread.id),
        target.project.id,
        target.project.title,
      );
    }
    return true;
  };
  return { projectAt, dropOnProject };
}
