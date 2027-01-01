import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import { msg, useGT, useMessages } from "gt-react";
import { create } from "zustand";

import { openCommandPalette } from "../commandPaletteBus";
import type { MoveMenuId } from "../components/threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readProject, readThreadShell } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { openThreadWorkspaceDialog, threadMoveBlocker } from "../state/threadWorkspace";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { showThreadUndoNotice } from "./showThreadUndoNotice";

/** The thread moved last. Its new project lists it even when it would sit behind "more". */
export const useLastMovedThread = create<{ readonly key: string | null }>(() => ({ key: null }));

/** Moves a thread into a project, with its folder and branch, and offers to undo that. */
export function useMoveThreadToProject() {
  const gt = useGT();
  const m = useMessages();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  /** Says why a busy thread cannot move; nothing for one that can. */
  const refuseBusy = (thread: EnvironmentThreadShell, projectTitle: string | null): boolean => {
    const blocker = threadMoveBlocker(thread);
    if (blocker === null) return false;
    const waits = blocker === "waiting";
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: waits
          ? gt`“${{ thread: thread.title }}” is waiting for you`
          : gt`“${{ thread: thread.title }}” is still working`,
        description:
          projectTitle === null
            ? waits
              ? gt`Answer it or stop it, then move it.`
              : gt`Stop it or wait until it is done, then move it.`
            : waits
              ? gt`Answer it or stop it, then move it to ${{ project: projectTitle }}.`
              : gt`Stop it or wait until it is done, then move it to ${{ project: projectTitle }}.`,
      }),
    );
    return true;
  };
  const moveToProject = async (
    threadRef: ScopedThreadRef,
    projectId: ProjectId,
    projectTitle: string,
  ): Promise<boolean> => {
    const { environmentId, threadId } = threadRef;
    const thread = readThreadShell(threadRef);
    if (thread === null || thread.projectId === projectId) return false;
    if (refuseBusy(thread, projectTitle)) return false;
    const key = scopedThreadKey(threadRef);
    const from = readProject(scopeProjectRef(environmentId, thread.projectId));
    const claim = ThreadUndo.begin("move", key);
    const moveTo = (target: Parameters<typeof move>[0]["input"]["target"]) =>
      move({ environmentId, input: { threadId, target } });
    const previous = useLastMovedThread.getState();
    useLastMovedThread.setState({ key });
    const moved = await moveTo({ type: "project", projectId });
    if (moved._tag === "Failure") {
      claim.finish();
      useLastMovedThread.setState(previous);
      if (isAtomCommandInterrupted(moved)) return false;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move the thread to ${{ project: projectTitle }}`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(moved), m) ?? gt`An error occurred.`,
        }),
      );
      return false;
    }
    const { addedFolders } = moved.value;
    showThreadUndoNotice({
      action: "Moved",
      claim,
      failureTitle: msg("Failed to undo the move"),
      undo: async () => {
        const back = await moveTo(
          from?.isScratch === true
            ? { type: "scratch" }
            : { type: "project", projectId: thread.projectId },
        );
        if (back._tag === "Failure" || addedFolders === undefined) return back;
        return updateProject({ environmentId, input: { projectId, untrackFolders: addedFolders } });
      },
    });
    return true;
  };
  /** Runs a choice from the menu's Move to project. */
  const runMenuChoice = (action: MoveMenuId, thread: EnvironmentThreadShell) => {
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    if (action.startsWith("move-project:")) {
      const project = readProject(
        scopeProjectRef(thread.environmentId, ProjectId.make(action.slice("move-project:".length))),
      );
      if (project !== null) void moveToProject(threadRef, project.id, project.title);
      return;
    }
    if (action === "move-project" || refuseBusy(thread, null)) return;
    if (action === "move-workspace") {
      openThreadWorkspaceDialog(threadRef, "project");
      return;
    }
    const source = readProject(scopeProjectRef(thread.environmentId, thread.projectId));
    openCommandPalette({
      open: "new-thread-in",
      preset: {
        threadRef,
        ...(source === null || source.isScratch === true || joinsRepositories(source)
          ? {}
          : { tickedProjectRef: scopeProjectRef(source.environmentId, source.id) }),
      },
    });
  };
  return { moveToProject, runMenuChoice };
}
