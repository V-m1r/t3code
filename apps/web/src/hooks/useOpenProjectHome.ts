import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import { newThreadId } from "../lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { readProject, readThreadShell, waitForProject } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { projectMoveEnvironment } from "../state/projectMove";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { useNewThreadHandler } from "./useHandleNewThread";

/** The model and mode a project's home starts with: what a new thread there would get. */
function resolveHomeDefaults({ environmentId, projectId }: ScopedProjectRef) {
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  if (settings === undefined) return null;
  const providers = readEnvironmentProviders(environmentId) ?? [];
  const project = readProject(scopeProjectRef(environmentId, projectId)) ?? undefined;
  const resolved = resolveProjectSettings(settings, projectId, project).settings;
  const { selection } = resolveNewThreadModelSelection({
    defaultSelection:
      resolved.defaultModelSelection ??
      resolveProjectDefaultProviderModelSelection(providers, settings, projectId),
    fallbackSelection: settings.fallbackModelSelection ?? null,
    providers,
    settings,
    projectId,
    now: Date.now(),
  });
  return selection === null
    ? null
    : { modelSelection: selection, runtimeMode: resolved.defaultRuntimeMode };
}

/** Opens an unsent thread in a project. The message typed in `draftId` moves along. */
function useOpenProjectDraft() {
  const navigate = useNavigate();
  const openNewThread = useNewThreadHandler();
  return async (project: EnvironmentProject, draftId: DraftId | null): Promise<void> => {
    if (draftId !== null && moveDraftToProject(draftId, project)) {
      await navigate({ to: "/draft/$draftId", params: { draftId } });
      return;
    }
    const group =
      draftId === null
        ? undefined
        : useComposerDraftStore.getState().getDraftSession(draftId)?.group;
    await openNewThread(
      scopeProjectRef(project.environmentId, project.id),
      group ? { group } : undefined,
    );
  };
}

/**
 * Opens a project's home conversation, starting it first when the project has none. The message
 * typed in `draftId` moves along. A server that does not keep homes gets an ordinary new thread
 * instead: it would forget the home at once, and the next click would start another.
 */
export function useOpenProjectHome() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const openDraft = useOpenProjectDraft();
  const createHome = useOrchestrationCommand(projectEnvironment.createHome, {
    reportFailure: false,
  });
  const releaseHome = useAtomCommand(projectMoveEnvironment.releaseHome, { reportFailure: false });
  return async (
    projectRef: ScopedProjectRef,
    title: string,
    draftId: DraftId | null = null,
  ): Promise<boolean> => {
    const { environmentId, projectId } = projectRef;
    const fail = (description: string) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not open the project's conversation`,
          description,
        }),
      );
      return false;
    };
    const capabilities = readEnvironment(environmentId)?.serverConfig?.environment.capabilities;
    if (capabilities !== undefined && capabilities.projectHomes !== true) {
      const project = await waitForProject(projectRef).catch(() => null);
      if (project === null)
        return fail(gt`It will appear in the sidebar once this app catches up.`);
      await openDraft(project, draftId);
      return true;
    }
    const homeThreadId = readProject(projectRef)?.homeThreadId ?? null;
    const home =
      homeThreadId === null ? null : readThreadShell(scopeThreadRef(environmentId, homeThreadId));
    let threadId = home !== null && home.archivedAt === null ? home.id : null;
    if (threadId === null) {
      const defaults = resolveHomeDefaults(projectRef);
      if (defaults === null) return fail(gt`Set up an agent in Settings → Providers first.`);
      if (readProject(projectRef)?.copies?.some((copy) => copy.homeThreadId !== null) === true) {
        // Deleted over there, as far as this app sees. The server asks that machine to be sure.
        const released = await releaseHome({ environmentId, input: { projectId } });
        if (released._tag === "Failure") {
          if (isAtomCommandInterrupted(released)) return false;
          const error = squashAtomCommandFailure(released);
          return fail(thrownErrorMessage(error, m) ?? gt`An error occurred.`);
        }
      }
      threadId = newThreadId();
      const result = await createHome({
        environmentId,
        input: { projectId, threadId, title, ...defaults },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return false;
        const error = squashAtomCommandFailure(result);
        return fail(thrownErrorMessage(error, m) ?? gt`An error occurred.`);
      }
    }
    const homeRef = scopeThreadRef(environmentId, threadId);
    if (draftId !== null) useComposerDraftStore.getState().moveComposerContent(draftId, homeRef);
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(homeRef) });
    return true;
  };
}
