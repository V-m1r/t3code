import type { OrchestratorMcpThreadListInput } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { withoutGroup } from "./handlers.ts";
import { OrchestratorToolkit } from "./tools.ts";

/**
 * A project's hub sees its threads on every machine in one list. Each other machine has a few
 * seconds: one that is asleep must not hold up what is known here.
 */
export const threadsElsewhere = Effect.fn("mcp.threadsElsewhere")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  input: OrchestratorMcpThreadListInput,
) {
  const callerId = scope.thread?.threadId;
  if (
    callerId === undefined ||
    input.projectId !== undefined ||
    input.allProjects === true ||
    input.clientRequestId !== undefined ||
    (input.cursor ?? 0) > 0
  )
    return [];
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const caller = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const project =
    caller === null
      ? undefined
      : Option.getOrUndefined(
          yield* projects
            .getById(caller.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none<Project>())),
        );
  if (project?.homeThreadId !== callerId) return [];
  const forwarding = yield* PeerForwarding.PeerForwarding;
  return yield* Effect.forEach(
    project.copies ?? [],
    ({ environmentId, label, projectId }) =>
      forwarding
        .call(scope, OrchestratorToolkit.tools.t3_thread_list, environmentId, {
          ...input,
          projectId,
        })
        .pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.result,
          Effect.map((read) => {
            const listed =
              read._tag === "Success" ? Option.getOrUndefined(read.success) : undefined;
            const row = { environmentId, label, projectId };
            if (listed === undefined) {
              return { ...row, threads: [], problem: `${label} is not answering right now.` };
            }
            return {
              ...row,
              threads: listed.threads
                // Those that moved here are in the list already.
                .filter((thread) => thread.movedTo === undefined)
                .map((thread) => {
                  const shown = OrchestratorMcpService.threadListRowFor(scope, projectId, thread);
                  return scope.threadGroups === true ? shown : withoutGroup(shown);
                }),
            };
          }),
        ),
    { concurrency: 4 },
  );
});
