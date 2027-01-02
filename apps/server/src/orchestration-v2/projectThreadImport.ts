import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2MovedFrom,
} from "@t3tools/contracts/orchestrationV2";
import {
  threadMoveMessageId,
  type OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ImportedHistory from "./importedHistory.ts";

/** What the import of a project's thread does beside creating it. */
export interface ProjectImportSteps {
  /**
   * Runs once the thread is written and before its first turn, and again on every retry,
   * which did not create it.
   */
  readonly onLanded?:
    | ((threadId: ThreadId, created: boolean) => Effect.Effect<void, OrchestratorMcpFailure>)
    | undefined;
  /** What the thread should know about this machine, added to the continuation prompt. */
  readonly notes?: ((movedFrom: OrchestrationV2MovedFrom) => Effect.Effect<string>) | undefined;
}

type ProjectImportInput = OrchestratorMcpThreadImportInput & ProjectImportSteps;

export type RenamedBranches = OrchestrationV2MovedFrom["renamedBranches"];

interface WithRenamedBranches {
  readonly renamedBranches?: RenamedBranches | undefined;
}

/** The branches that arrived under another name, when any did. */
export const renamedBranchesOf = (from: WithRenamedBranches | undefined) =>
  from?.renamedBranches?.length ? { renamedBranches: from.renamedBranches } : {};

const movedFromOf = (
  { source }: ProjectImportInput,
  arrived: WithRenamedBranches | undefined,
): OrchestrationV2MovedFrom => ({
  environmentId: source.environmentId,
  threadId: source.threadId,
  ...renamedBranchesOf(arrived),
});

const continuationText = Effect.fnUntraced(function* (
  input: ProjectImportInput,
  arrived: WithRenamedBranches | undefined,
) {
  if (input.continuationPrompt === undefined) return undefined;
  const notes = input.notes === undefined ? "" : yield* input.notes(movedFromOf(input, arrived));
  return [input.continuationPrompt, notes].filter(Boolean).join("\n\n");
});

/** The upload a project's thread brings, when it is no single bundle or scratch folder. */
export const projectUploadOf = (input: ProjectImportInput) =>
  input.repositories?.[0]?.bundle.attachmentId ?? input.files;

/** What the imported thread holds of its project's move. */
export const projectThreadFields = (
  input: ProjectImportInput,
  workspace: WithRenamedBranches | undefined,
): Partial<Pick<OrchestrationV2AppThread, "movedFrom" | "projectMove" | "pullRequests">> => ({
  movedFrom: movedFromOf(input, workspace),
  ...(input.home && input.projectMove ? { projectMove: input.projectMove } : {}),
  ...(input.pullRequests?.length
    ? {
        pullRequests: input.pullRequests.map((link) => ({ ...link, snapshot: null, stack: null })),
      }
    : {}),
});

/** An idle thread starts no turn, so its arrival is written with it. */
export const idleArrivalEvents = Effect.fnUntraced(function* (
  input: ProjectImportInput,
  workspace: WithRenamedBranches | undefined,
  event: { readonly prefix: string; readonly threadId: ThreadId; readonly now: DateTime.Utc },
) {
  const text = input.idle === true ? yield* continuationText(input, workspace) : undefined;
  if (text === undefined) return [];
  return ImportedHistory.importedMessageEvents({
    prefix: event.prefix,
    threadId: event.threadId,
    index: input.messages.length,
    // Clients draw this message as the move's divider.
    messageId: threadMoveMessageId(event.threadId),
    message: {
      role: "user",
      text,
      createdAt: DateTime.formatIso(event.now),
      sender: {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: { ...movedFromOf(input, undefined), title: input.title },
      },
    },
  });
});

/**
 * Runs what the project does once its thread is here. Returns the prompt its first turn starts
 * with, if any, and the branches renamed when it first landed, also for a retry.
 */
export const landProjectThread = Effect.fnUntraced(function* (
  threadId: ThreadId,
  input: ProjectImportInput,
  landed: Pick<OrchestrationV2AppThread, "movedFrom"> | null,
  workspace: WithRenamedBranches | undefined,
) {
  const renamed = renamedBranchesOf(landed === null ? workspace : landed.movedFrom);
  if (input.onLanded !== undefined) yield* input.onLanded(threadId, landed === null);
  const continuationPrompt =
    input.idle === true ? undefined : yield* continuationText(input, renamed);
  return { continuationPrompt, renamed };
});
