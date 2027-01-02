/** What the project tools do for a project that moves between machines, or is on two of them. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2MovedFrom } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project, ProjectScript } from "@t3tools/contracts/project";
import type { ProjectDestinationInput, ProjectReportInput } from "@t3tools/contracts/projectMove";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { projectHomeNotice } from "../../../orchestration-v2/ProjectHomeReactor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as ProjectCopies from "../../../project/ProjectCopies.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { newCommandId, unavailable } from "../../threadAccess.ts";

const requireLinkedCaller = Effect.flatMap(McpInvocationContext.McpInvocationContext, (scope) =>
  scope.client?.linked === true
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a linked environment can call this.",
        }),
      ),
);

/** What an agent that arrived with its work cannot see by itself. */
const arrivalNotes = (input: {
  readonly setsUp: boolean;
  readonly renamed: NonNullable<OrchestrationV2MovedFrom["renamedBranches"]>;
  readonly withoutEnvFile: ReadonlyArray<string>;
}) =>
  [
    ...input.renamed.map(
      ({ repository, branch, renamedTo }) =>
        `In ${repository} your work is on the branch ${renamedTo}: ${branch} has other work on this machine, which was left as it is. Do not merge or overwrite either without the user.`,
    ),
    input.setsUp
      ? "The project's setup script runs in a terminal of this thread."
      : "Dependencies are not installed in these checkouts.",
    ...(input.withoutEnvFile.length === 0
      ? []
      : [
          `There is no .env file on this machine for ${input.withoutEnvFile.join(", ")}. Say so if something needs one.`,
        ]),
  ].join("\n");

/**
 * A thread that arrives as part of a project of several repositories: the folder it lands in
 * (undefined for any other thread), what follows once it is here, and what its agent is told.
 */
export const arrivingInProject = Effect.fn("mcp.arrivingInProject")(function* <E, R>({
  input,
  project,
  client,
  fenced,
  uploadOwner,
  scripts,
}: {
  readonly input: OrchestratorMcpThreadImportInput;
  readonly project: Project;
  readonly client: { readonly access?: string | undefined; readonly label: string };
  readonly fenced: boolean;
  readonly uploadOwner: string;
  readonly scripts: Effect.Effect<ReadonlyArray<ProjectScript>, E, R>;
}) {
  const projectId = project.id;
  const { repositories, home, files } = input;
  if (
    repositories !== undefined &&
    (input.bundle !== undefined ||
      input.worktreePath !== undefined ||
      input.subagentBranches !== undefined ||
      home === true)
  )
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "repositories bring their own bundles and branches into a new folder; pass them alone.",
    });
  if (home !== true && (files !== undefined || input.projectMove !== undefined))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Only a project's main thread brings its folder's files.",
    });
  // The main thread gives orders to every other one, so a limited link may not send it.
  if (home === true && client.access !== "full-access")
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A project's main thread moves only over a link with full access.",
    });
  const handoffs = yield* HandoffImport.HandoffImport;
  const copies = yield* ProjectCopies.ProjectCopies;
  const machine =
    input.projectMove?.from.label ??
    project.copies?.find((copy) => copy.environmentId === input.source.environmentId)?.label ??
    client.label;
  const homeRefusal = (error: ProjectCopies.ProjectCopiesError) =>
    new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
  const workspace =
    home === true
      ? () =>
          Effect.gen(function* () {
            // Asked before the thread exists: a refusal later would leave two of them.
            yield* copies.mayTakeHome(projectId).pipe(Effect.mapError(homeRefusal));
            if (files !== undefined)
              yield* handoffs.applyProjectFiles({
                projectId,
                uploadOwner,
                machine,
                attachmentId: files,
              });
            return { worktreePath: null, branch: null, undo: Effect.void };
          })
      : repositories !== undefined
        ? () =>
            handoffs.applyRepositories({
              projectId,
              handoffId: input.source.handoffId,
              fenced,
              machine,
              repositories,
              uploadOwner,
            })
        : undefined;
  const setsUp =
    repositories !== undefined &&
    !fenced &&
    (yield* scripts).some((script) => script.runOnWorktreeCreate);
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const onLanded = Effect.fn("mcp.threadImport.onLanded")(function* (
    threadId: ThreadId,
    created: boolean,
  ) {
    if (home === true)
      yield* copies
        .takeHome({ projectId, threadId, from: input.source.environmentId })
        .pipe(Effect.mapError(homeRefusal));
    if (!setsUp || !created) return;
    // As a launch does, in a terminal of the thread. Its agent need not wait for it.
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (shell?.worktreePath == null) return;
    yield* setupScripts
      .runForThread({
        threadId,
        projectId,
        projectCwd: project.workspaceRoot,
        worktreePath: shell.worktreePath,
      })
      .pipe(Effect.ignoreCause({ log: true }));
  });
  const notes = Effect.fn("mcp.threadImport.notes")(function* (
    movedFrom: OrchestrationV2MovedFrom,
  ) {
    if (repositories === undefined) return "";
    return arrivalNotes({
      setsUp,
      renamed: movedFrom.renamedBranches ?? [],
      withoutEnvFile: (yield* copies.repositories(project)).flatMap(({ key, name, hasEnvFile }) =>
        !hasEnvFile && repositories.some((sent) => sent.key === key && sent.hasEnvFile === true)
          ? [name]
          : [],
      ),
    });
  });
  return { workspace, onLanded, notes };
});

export const receiveProject = Effect.fn("mcp.receiveProject")(function* (
  input: ProjectDestinationInput,
) {
  yield* requireLinkedCaller;
  const copies = yield* ProjectCopies.ProjectCopies;
  return yield* copies.destination(input).pipe(
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: error.message,
        }),
    ),
  );
});

export const reportToProject = Effect.fn("mcp.reportToProject")(function* (
  input: ProjectReportInput,
) {
  yield* requireLinkedCaller;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const project = Option.getOrUndefined(
    yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable)),
  );
  if (
    project?.copies?.some(
      (copy) =>
        copy.environmentId === input.from.environmentId && copy.projectId === input.from.projectId,
    ) !== true
  )
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This machine has no copy of that project.",
    });
  if (project.homeThreadId == null) return { told: false };
  const home = yield* threads
    .getThreadShell(project.homeThreadId)
    .pipe(Effect.mapError(unavailable));
  if (
    home === null ||
    home.deletedAt !== null ||
    home.archivedAt !== null ||
    home.handoff?.state === "departing" ||
    home.handoff?.state === "departed"
  )
    return { told: false };
  const { notice, progress } = input;
  const shown =
    progress === undefined
      ? undefined
      : (yield* threads.getThreadRecords(home.id, []).pipe(Effect.mapError(unavailable))).thread
          .projectMove;
  // What was sent before the news that it is over can arrive after it.
  const isLate = shown?.moveId === progress?.moveId && shown?.state === "finished";
  if (progress !== undefined && !isLate)
    yield* threads
      .dispatch({
        type: "project-move.progress",
        commandId: yield* newCommandId(),
        threadId: home.id,
        progress,
      })
      .pipe(Effect.mapError(unavailable));
  if (notice !== undefined)
    yield* threads
      .dispatch(projectHomeNotice({ ...notice, homeId: home.id, from: input.from }))
      .pipe(Effect.mapError(unavailable));
  return { told: true };
});
