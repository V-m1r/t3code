/** What a project's main thread hears about its launches beyond the official `notifyOnCompletion`. */
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { answerIt } from "../peer/remoteQuestion.ts";

interface Launch {
  readonly callerId: ThreadId;
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly link: string | null;
}

const runsProject = (caller: Pick<OrchestrationV2ThreadShell, "captain"> | null | undefined) =>
  caller?.captain?.project === true;

/** A project's main thread hears back from every launch, asked for or not. */
export const hearsBack = (
  input: { readonly notifyOnCompletion?: boolean | undefined },
  caller: Parameters<typeof runsProject>[0],
) => input.notifyOnCompletion === true || runsProject(caller);

export const makeProjectHomeNotices = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;

  /** Whether ProjectHomeReactor tells the caller how this launch ended, here or on its machine. */
  const isToldAsHome = Effect.fnUntraced(function* (launch: Launch) {
    const caller = yield* threads.getThreadShell(launch.callerId);
    if (caller === null || !runsProject(caller)) return false;
    if (launch.environmentId !== null) {
      // The copy there tells the main thread itself.
      const project = Option.getOrUndefined(yield* projects.get(caller.projectId));
      return (
        project?.copies.some(
          (copy) =>
            copy.environmentId === launch.environmentId && copy.projectId === launch.projectId,
        ) === true
      );
    }
    const { thread } = yield* threads.getThreadRecords(launch.threadId, []);
    const project = Option.getOrUndefined(yield* projects.get(thread.projectId));
    if (project === undefined) return false;
    if (project.homeThreadId === launch.callerId) return true;
    // In a project with a home of its own, that one is told instead.
    return (
      project.homeThreadId === null &&
      project.copies.every((copy) => copy.homeThreadId === null) &&
      thread.launchedFrom?.threadId === launch.callerId
    );
  });

  /**
   * A home hears of a question on another machine while it is open; here ProjectHomeReactor tells
   * it. `cursor` makes the wait return when the open questions are not the ones already told.
   */
  const questionsOf = Effect.fnUntraced(function* (launch: Launch, key: string) {
    const { environmentId, threadId } = launch;
    const hears =
      environmentId !== null &&
      runsProject(yield* threads.getThreadShell(launch.callerId)) &&
      !(yield* isToldAsHome(launch));
    let told: ReadonlyArray<string> = [];
    const tellOne = (requestId: string) =>
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:launch-notice:${key}:${requestId}`),
        threadId: launch.callerId,
        messageId: MessageId.make(`message:launch-notice:${key}:${requestId}`),
        text: `The thread you launched, ${launch.link ?? threadId}, is waiting for an answer.\n${answerIt(environmentId!, threadId, requestId)}`,
        notification: {
          source: { kind: "system", launchedThreadId: threadId },
          threads: [{ threadId, environmentId: environmentId! }],
          outcome: "updated",
          summary: "Launched thread has a question",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    return {
      cursor: () => (hears ? canonicalJsonDigest(told.toSorted()) : undefined),
      tell: (waited: { readonly pendingQuestionRequestIds?: ReadonlyArray<string> | undefined }) =>
        Effect.suspend(() => {
          const open = waited.pendingQuestionRequestIds;
          if (!hears || open === undefined) return Effect.void;
          const fresh = open.filter((id) => !told.includes(id));
          told = open;
          return Effect.forEach(fresh, tellOne, { discard: true });
        }),
    };
  });

  return { isToldAsHome, questionsOf };
});
