/** What clients ask a server about projects that are run from one thread. */
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ProjectId, ThreadId } from "./baseSchemas.ts";
import { ThreadHandoffError } from "./peerLink.ts";
import {
  ProjectCopyAddInput,
  ProjectDestination,
  ProjectDestinationInput,
  ProjectMovePlan,
  ProjectMovePlanInput,
  ProjectMoveRecord,
  ProjectMoveRefInput,
  ProjectMoveStartInput,
} from "./projectMove.ts";

export const PROJECT_HUB_WS_METHODS = {
  projectMovePlan: "projectMove.plan",
  projectMoveDestination: "projectMove.destination",
  projectMovePrepare: "projectMove.prepare",
  projectMoveStart: "projectMove.start",
  projectMoveRetry: "projectMove.retry",
  projectMoveCancel: "projectMove.cancel",
  projectMoveAddCopy: "projectMove.addCopy",
  projectMoveReleaseHome: "projectMove.releaseHome",
  subscribeProjectActivity: "subscribeProjectActivity",
} as const;

export const PROJECT_THREAD_ACTIVITY_MAX_LENGTH = 120;

const ProjectMoveRpcError = Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]);

/** What moving a project would do. Only reads. */
const WsProjectMovePlanRpc = Rpc.make(PROJECT_HUB_WS_METHODS.projectMovePlan, {
  payload: ProjectMovePlanInput,
  success: ProjectMovePlan,
  error: ProjectMoveRpcError,
});
/** Asks this machine, as the destination, what it has for a project. Only reads. */
const WsProjectMoveDestinationRpc = Rpc.make(PROJECT_HUB_WS_METHODS.projectMoveDestination, {
  payload: ProjectDestinationInput,
  success: ProjectDestination,
  error: ProjectMoveRpcError,
});
/** Clones the repositories this machine lacks. Asked again until none is cloning. */
const WsProjectMovePrepareRpc = Rpc.make(PROJECT_HUB_WS_METHODS.projectMovePrepare, {
  payload: ProjectDestinationInput.mapFields(Struct.pick(["repositories"])),
  success: ProjectDestination,
  error: ProjectMoveRpcError,
});
const WsProjectMoveStartRpc = Rpc.make(PROJECT_HUB_WS_METHODS.projectMoveStart, {
  payload: ProjectMoveStartInput,
  success: ProjectMoveRecord,
  error: ProjectMoveRpcError,
});
/** Tries a move that failed before anything left again. */
const WsProjectMoveRetryRpc = Rpc.make(PROJECT_HUB_WS_METHODS.projectMoveRetry, {
  payload: ProjectMoveRefInput,
  success: ProjectMoveRecord,
  error: ProjectMoveRpcError,
});
/** Stops a move: what has not left yet stays. */
const WsProjectMoveCancelRpc = Rpc.make(PROJECT_HUB_WS_METHODS.projectMoveCancel, {
  payload: ProjectMoveRefInput,
  success: ProjectMoveRecord,
  error: ProjectMoveRpcError,
});
/** Gives a project a copy on a linked machine, without moving anything. Asked until it is ready. */
const WsProjectMoveAddCopyRpc = Rpc.make(PROJECT_HUB_WS_METHODS.projectMoveAddCopy, {
  payload: ProjectCopyAddInput,
  success: ProjectDestination,
  error: ProjectMoveRpcError,
});
/** Lets a project have a main thread here again, once the machine that had it says it is gone. */
const WsProjectMoveReleaseHomeRpc = Rpc.make(PROJECT_HUB_WS_METHODS.projectMoveReleaseHome, {
  payload: Schema.Struct({ projectId: ProjectId }),
  success: Schema.Struct({}),
  error: ProjectMoveRpcError,
});

/** What one working thread does right now, in a few words. */
export const ProjectThreadActivity = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String.check(Schema.isMaxLength(PROJECT_THREAD_ACTIVITY_MAX_LENGTH)),
});
export type ProjectThreadActivity = typeof ProjectThreadActivity.Type;

const WsSubscribeProjectActivityRpc = Rpc.make(PROJECT_HUB_WS_METHODS.subscribeProjectActivity, {
  payload: Schema.Struct({ projectId: ProjectId }),
  success: Schema.Array(ProjectThreadActivity),
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const ProjectHubRpcGroup = RpcGroup.make(
  WsProjectMovePlanRpc,
  WsProjectMoveDestinationRpc,
  WsProjectMovePrepareRpc,
  WsProjectMoveStartRpc,
  WsProjectMoveRetryRpc,
  WsProjectMoveCancelRpc,
  WsProjectMoveAddCopyRpc,
  WsProjectMoveReleaseHomeRpc,
  WsSubscribeProjectActivityRpc,
);
