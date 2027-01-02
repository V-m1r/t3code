import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "./auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ExecutionEnvironmentPlatformOs } from "./environment.ts";
import {
  PROJECT_INSTRUCTIONS_MAX_LENGTH,
  PROJECT_TRACKED_FOLDERS_MAX,
  ReceivedProjectIcon,
} from "./project.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** Moves refuse to leave the destination with less than this. */
export const PROJECT_MOVE_KEEP_FREE_BYTES = 5 * 1024 * 1024 * 1024;

const MoveId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
/** Reasons and notes reach a user as they are, and an agent as part of a message. */
const PlainText = Schema.String.check(Schema.isMaxLength(1_000));

export const ProjectMoveMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type ProjectMoveMachine = typeof ProjectMoveMachine.Type;

/** `stays` is an answer, not a failure: the thread goes on where it is. */
export const ProjectMoveThreadState = Schema.Literals(["waiting", "moving", "moved", "stays"]);
export type ProjectMoveThreadState = typeof ProjectMoveThreadState.Type;

export const ProjectMoveThread = Schema.Struct({
  /** The thread on the machine the project leaves. */
  threadId: ThreadId,
  title: Schema.String,
  /** The project's main thread, which goes first. */
  main: Schema.optionalKey(Schema.Literal(true)),
  state: ProjectMoveThreadState,
  /** What it continues as there. */
  movedThreadId: Schema.optionalKey(ThreadId),
  /** Why it stays. */
  reason: Schema.optionalKey(PlainText),
  changedFiles: Schema.optionalKey(NonNegativeInt),
});
export type ProjectMoveThread = typeof ProjectMoveThread.Type;

/**
 * How a project's move goes, as its user sees it: on the card that asked for it, and on the main
 * thread once that has moved. The machine the project leaves writes both.
 */
export const ProjectMoveRecord = Schema.Struct({
  moveId: MoveId,
  /** The project's main thread on the machine it leaves, which names the move to its server. */
  threadId: ThreadId,
  from: ProjectMoveMachine,
  to: ProjectMoveMachine,
  /** `failed`: nothing moved, and it can be tried again. */
  state: Schema.Literals(["preparing", "moving", "finished", "failed", "cancelled"]),
  /** What it waits for now, or why it failed. */
  detail: Schema.optionalKey(PlainText),
  threads: Schema.Array(ProjectMoveThread),
  /** What is different there, such as a branch that got its own name. */
  notes: Schema.Array(PlainText),
});
export type ProjectMoveRecord = typeof ProjectMoveRecord.Type;

/** A repository of the project, named so another machine can find or clone it. */
export const ProjectMoveRepository = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /** Null without a remote: it cannot be cloned. */
  cloneUrl: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
});
export type ProjectMoveRepository = typeof ProjectMoveRepository.Type;

/** What a machine is asked before a project comes to it. */
export const ProjectDestinationInput = Schema.Struct({
  /** Absent when only the repositories are wanted there, as for a new project. */
  source: Schema.optionalKey(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      os: Schema.optionalKey(ExecutionEnvironmentPlatformOs),
      projectId: ProjectId,
      homeThreadId: Schema.NullOr(ThreadId),
      title: TrimmedNonEmptyString,
      icon: Schema.optionalKey(Schema.NullOr(ReceivedProjectIcon)),
      instructions: Schema.optionalKey(
        Schema.String.check(Schema.isMaxLength(PROJECT_INSTRUCTIONS_MAX_LENGTH)),
      ),
    }),
  ),
  repositories: Schema.Array(ProjectMoveRepository).check(
    Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX),
  ),
  providerInstanceIds: Schema.Array(ProviderInstanceId).check(Schema.isMaxLength(64)),
  /** Makes the project's copy and starts the clones it lacks. Without it, this only looks. */
  prepare: Schema.optionalKey(Schema.Boolean),
});
export type ProjectDestinationInput = typeof ProjectDestinationInput.Type;

export const ProjectDestinationRepository = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  /** `clone`: not there yet, and would be cloned. `missing`: cannot be cloned. */
  state: Schema.Literals(["ready", "cloning", "clone", "failed", "missing"]),
  /** Where it is, or where it is being cloned to. */
  path: Schema.optionalKey(Schema.String),
  percent: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  error: Schema.optionalKey(PlainText),
  hasEnvFile: Schema.Boolean,
});
export type ProjectDestinationRepository = typeof ProjectDestinationRepository.Type;

export const ProjectDestination = Schema.Struct({
  /** Its copy of the project, once there is one. */
  projectId: Schema.NullOr(ProjectId),
  /** A main thread its copy runs already: a second one must not arrive. */
  homeThreadId: Schema.NullOr(ThreadId),
  os: ExecutionEnvironmentPlatformOs,
  repositories: Schema.Array(ProjectDestinationRepository),
  /** The agents asked for that cannot run there, with the reason. */
  providerProblems: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      problem: Schema.Literals(["missing", "disabled", "not-installed", "signed-out"]),
    }),
  ),
  freeBytes: Schema.NullOr(Schema.Number),
  /** What its own link lets it do on the asking machine; null without one that works. */
  linkBack: Schema.NullOr(AuthMcpClientAccess),
  /** Its copy is in the middle of a move of its own. */
  moving: Schema.Boolean,
});
export type ProjectDestination = typeof ProjectDestination.Type;

export const ProjectMovePlanThread = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  main: Schema.optionalKey(Schema.Literal(true)),
  working: Schema.Boolean,
  providerInstanceId: ProviderInstanceId,
  providerName: Schema.String,
  /** The repositories whose work travels with it, by key. */
  repositories: Schema.Array(Schema.String),
  changedFiles: NonNegativeInt,
  /** Why it stays, whatever the destination. */
  stays: Schema.NullOr(PlainText),
  /** It stays for this machine's simulator or devices, which clients show by an icon. */
  usesDevice: Schema.optionalKey(Schema.Literal(true)),
});
export type ProjectMovePlanThread = typeof ProjectMovePlanThread.Type;

export const ProjectMoveFiles = Schema.Struct({
  count: NonNegativeInt,
  bytes: NonNegativeInt,
  /** Files left out: links, `.env` files, ignored ones. */
  skipped: NonNegativeInt,
  /** Over what one move carries, so none are copied. */
  tooLarge: Schema.Boolean,
});
export type ProjectMoveFiles = typeof ProjectMoveFiles.Type;

/** What a move would do. Reading it changes nothing. */
export const ProjectMovePlan = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  /** Machines linked to this one, with why one cannot take the project. */
  machines: Schema.Array(
    Schema.Struct({
      ...ProjectMoveMachine.fields,
      problem: Schema.NullOr(PlainText),
      /** Its link is missing, expired or below full access: linking it again solves it. */
      needsLink: Schema.optionalKey(Schema.Literal(true)),
      lastSeenAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
    }),
  ),
  /** Every open thread, the main one first. */
  threads: Schema.Array(ProjectMovePlanThread),
  repositories: Schema.Array(
    Schema.Struct({
      ...ProjectMoveRepository.fields,
      hasEnvFile: Schema.Boolean,
      /** About what a clone, and one thread's checkout, take on disk. */
      cloneBytes: NonNegativeInt,
      checkoutBytes: NonNegativeInt,
    }),
  ),
  /** The project folder's own files, which go with the main thread. Null when there are none. */
  files: Schema.NullOr(ProjectMoveFiles),
  scheduledTasks: NonNegativeInt,
  /** What to ask a machine this one has no link to: a client connected to it can. */
  ask: ProjectDestinationInput,
  /** What the chosen machine answered; null without a link to it. */
  destination: Schema.NullOr(ProjectDestination),
  /** Why the chosen machine did not answer. */
  destinationProblem: Schema.NullOr(PlainText),
});
export type ProjectMovePlan = typeof ProjectMovePlan.Type;

export const ProjectMovePlanInput = Schema.Struct({
  /** The project's main thread. */
  threadId: ThreadId,
  /** The machine to ask, when one is chosen. */
  environmentId: Schema.optionalKey(EnvironmentId),
  /** The request on a card, whose agent named threads that stay. */
  turnItemId: Schema.optionalKey(TurnItemId),
});
export type ProjectMovePlanInput = typeof ProjectMovePlanInput.Type;

export const ProjectMoveWhenBusy = Schema.Literals(["stop", "wait"]);
export type ProjectMoveWhenBusy = typeof ProjectMoveWhenBusy.Type;

export const ProjectMoveStartInput = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  /** Chosen by the client, so sending it again starts nothing twice. */
  moveId: MoveId,
  /** The agent's request this accepts, when the move answers one. */
  turnItemId: Schema.optionalKey(TurnItemId),
  /** Only these threads; the main thread and the rest go on here. */
  threadIds: Schema.optionalKey(
    Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  ),
  whenBusy: Schema.optionalKey(ProjectMoveWhenBusy),
  /** Leaves the project folder's own files here. */
  leaveFiles: Schema.optionalKey(Schema.Boolean),
});
export type ProjectMoveStartInput = typeof ProjectMoveStartInput.Type;

export const ProjectMoveRefInput = Schema.Struct({ threadId: ThreadId, moveId: MoveId });
export type ProjectMoveRefInput = typeof ProjectMoveRefInput.Type;

export const ProjectCopyAddInput = Schema.Struct({
  projectId: ProjectId,
  environmentId: EnvironmentId,
});
export type ProjectCopyAddInput = typeof ProjectCopyAddInput.Type;

/** What a machine tells the project's main thread on another one. */
export const ProjectReportInput = Schema.Struct({
  /** The project as the receiving machine knows it. */
  projectId: ProjectId,
  from: Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId }),
  notice: Schema.optionalKey(
    Schema.Struct({
      /** Names the news, so sending it again tells nothing twice. */
      key: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
      /** The thread it is about, on the sending machine. */
      threadId: Schema.optionalKey(ThreadId),
      text: Schema.String.check(Schema.isMaxLength(20_000)),
      outcome: Schema.Literals(["completed", "failed", "cancelled", "updated", "unknown"]),
      summary: PlainText,
      detail: Schema.optionalKey(PlainText),
    }),
  ),
  /** How the move that brought the main thread goes on. */
  progress: Schema.optionalKey(ProjectMoveRecord),
});
export type ProjectReportInput = typeof ProjectReportInput.Type;

export const ProjectReportResult = Schema.Struct({
  /** False while the main thread is on its way to another machine, or not here: ask again later. */
  told: Schema.Boolean,
});
export type ProjectReportResult = typeof ProjectReportResult.Type;

/** What a request to move a project's threads carries on its card. */
export const ProjectMoveRequest = Schema.Struct({
  /** Only these threads were asked for; absent for the whole project. */
  threadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  /** Threads the agent said must stay, such as one that needs this machine's simulator. */
  stay: Schema.optionalKey(Schema.Array(Schema.Struct({ threadId: ThreadId, reason: PlainText }))),
  /** How the accepted move goes. */
  progress: Schema.optionalKey(ProjectMoveRecord),
});
export type ProjectMoveRequest = typeof ProjectMoveRequest.Type;
