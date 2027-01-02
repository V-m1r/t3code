import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import { threadCanChangeProject } from "@t3tools/client-runtime/state/peerLinks";
import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWorkspaceDestination } from "@t3tools/contracts/rpc";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import * as Atom from "effect/reactivity/Atom";

import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { registerThreadOverlay } from "../components/chat/threadOverlayRetention";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readIsProjectHome, readProjects } from "./entities";
import { projectEnvironment } from "./projects";
import { serverEnvironment } from "./server";

export const canMoveThreadWorkspaceAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .threadWorkspaceMoves === true &&
      get(projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId)),
  ),
);

export interface ThreadWorkspaceDialogRequest {
  readonly id: number;
  readonly thread: ScopedThreadRef;
  readonly mode: "project" | "scratch";
  /** Listed first, set when the thread was dropped on a project folder. */
  readonly projectId?: ProjectId;
}

export const threadWorkspaceDialogAtom = Atom.make<ThreadWorkspaceDialogRequest | null>(null).pipe(
  Atom.keepAlive,
);

registerThreadOverlay((shown) => {
  const current = appAtomRegistry.get(threadWorkspaceDialogAtom);
  if (current !== null && !shown(scopedThreadKey(current.thread))) {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  }
  const palette = useCommandPaletteStore.getState();
  if (
    palette.open &&
    palette.openIntent?.kind === "change-workspace-folder" &&
    !shown(scopedThreadKey(palette.openIntent.target.thread))
  ) {
    dispatchCommandPalette({ _tag: "SetOpen", open: false });
  }
});

let nextRequestId = 0;

export function openThreadWorkspaceDialog(
  thread: ScopedThreadRef,
  mode: ThreadWorkspaceDestination["type"],
  projectId?: ProjectId,
) {
  if (mode === "directory" || mode === "project-directory") {
    if (isCommandPaletteMounted()) {
      dispatchCommandPalette({ _tag: "OpenWorkspaceFolder", target: { thread, mode } });
    }
    return;
  }
  appAtomRegistry.set(threadWorkspaceDialogAtom, {
    id: ++nextRequestId,
    thread,
    mode,
    ...(projectId !== undefined ? { projectId } : {}),
  });
}

/** Closes the dialog only while it still shows `request`, so a late move result spares a newer one. */
export function closeThreadWorkspaceDialog(request: ThreadWorkspaceDialogRequest) {
  if (appAtomRegistry.get(threadWorkspaceDialogAtom) === request) {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  }
}

/** Why a thread cannot move right now: it works, or it waits for the user. Null when it can. */
export function threadMoveBlocker(thread: EnvironmentThreadShell): "working" | "waiting" | null {
  if (resolveThreadRequest(thread) !== null) return "waiting";
  return threadRuntimeIsActive(thread.runtime) ? "working" : null;
}

/** The projects of several repositories on the thread's machine that it can join, by name. */
export function readThreadMoveTargets(
  thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "lineage" | "handoff"
  >,
): ReadonlyArray<EnvironmentProject> | null {
  if (!canMoveThreadWorkspace(thread) || readIsProjectHome(thread)) return null;
  const { environmentId, projectId } = thread;
  // An older server would leave the thread's branch behind.
  const keepsBranch =
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .projectHubs === true;
  return readProjects()
    .filter(
      (project) =>
        keepsBranch &&
        project.environmentId === environmentId &&
        project.id !== projectId &&
        project.archivedAt == null &&
        joinsRepositories(project),
    )
    .toSorted((left, right) => left.title.localeCompare(right.title));
}

/** The limits "Move to project" in the thread menu and a drop on a project folder share. */
export function canMoveThreadWorkspace(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "lineage" | "handoff">,
) {
  return (
    threadCanChangeProject(thread) &&
    appAtomRegistry.get(canMoveThreadWorkspaceAtom(thread.environmentId))
  );
}
