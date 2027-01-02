import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { PROJECT_REPLY_ITEM_PREFIX } from "@t3tools/shared/projectHome";
import { MESSAGE_USER_TOOL_NAME, SEND_TO_USER_MAX_LENGTH } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";

type ProjectCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "project-home.record" | "project-move.progress" }
>;

const FENCE = /^\s*(`{3,}|~{3,})/;

/** Cuts a reply into messages an official app can read, between lines and with code still fenced. */
export function splitReply(text: string, limit: number = SEND_TO_USER_MAX_LENGTH): string[] {
  const parts: string[] = [];
  let part = "";
  let fence = "";
  const close = () => {
    if (part.trim() !== "") parts.push((fence === "" ? part : `${part}\n${fence}`).trim());
    part = fence;
  };
  for (const line of text.trim().split("\n")) {
    // Room for the fence that closes a part and the one that opens the next.
    const room = limit - 2 * (fence.length + 1);
    for (let rest = line; ;) {
      if (part !== "" && part.length + 1 + rest.length > room) close();
      const fits = rest.slice(0, room - (part === "" ? 0 : part.length + 1)).toWellFormed();
      part = part === "" ? fits : `${part}\n${fits}`;
      if (fits.length === rest.length) break;
      rest = rest.slice(fits.length);
    }
    const mark = FENCE.exec(line)?.[1];
    if (mark === undefined) continue;
    fence = fence === "" ? mark : line.trim().startsWith(fence) ? "" : fence;
  }
  if (part.trim() !== "" && part !== fence) parts.push(part.trim());
  return parts;
}

/** What the orchestrator does for the commands only projects with a main thread have. */
export const makeProjectDispatch =
  <E>(deps: {
    readonly projections: Pick<
      ProjectionStoreV2["Service"],
      "getThreadRecords" | "getTurnItem" | "getRun" | "getNextTurnItemOrdinal"
    >;
    readonly failed: <A, Cause>(
      command: ProjectCommand,
      read: Effect.Effect<A, Cause>,
    ) => Effect.Effect<A, E>;
  }) =>
  (
    command: ProjectCommand,
    emit: <Event extends OrchestrationV2DomainEvent>(
      event: Omit<Event, "id">,
    ) => Effect.Effect<Event, E>,
  ) =>
    Effect.gen(function* () {
      const { projections, failed } = deps;
      const { threadId } = command;
      const now = yield* DateTime.now;

      if (command.type === "project-move.progress" && command.turnItemId !== undefined) {
        const itemId = command.turnItemId;
        const request = yield* failed(command, projections.getTurnItem({ threadId, itemId }));
        if (request?.type !== "handoff_request" || request.runId === null) return;
        const run = yield* failed(command, projections.getRun(threadId, request.runId));
        if (run === undefined) return;
        yield* emit({
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          ...(request.nodeId === null ? {} : { nodeId: request.nodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...request,
            move: { ...request.move, progress: command.progress },
            updatedAt: now,
          },
        });
        return;
      }

      const { thread } = yield* failed(command, projections.getThreadRecords(threadId, []));
      if (thread.deletedAt !== null) return;
      const changed = {
        threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
      };
      if (command.type === "project-move.progress") {
        yield* emit({
          ...changed,
          type: "thread.metadata-updated",
          payload: { ...thread, projectMove: command.progress, updatedAt: now },
        });
        return;
      }

      const current = thread.captain?.project === true ? thread.captain : undefined;
      if (!(command.isHome ?? current !== undefined)) {
        // Without `captainEndedAt`: it was never told to act as one, and its project says what it was.
        if (current !== undefined)
          yield* emit({
            ...changed,
            type: "thread.metadata-updated",
            payload: { ...thread, captain: null },
          });
        return;
      }
      const { reply } = command;
      const run =
        reply === undefined
          ? undefined
          : yield* failed(command, projections.getRun(threadId, reply.runId));
      if (reply !== undefined && run !== undefined) {
        const at = run.completedAt ?? now;
        let ordinal = yield* failed(command, projections.getNextTurnItemOrdinal(threadId));
        for (const [index, text] of splitReply(reply.text).entries()) {
          yield* emit({
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${PROJECT_REPLY_ITEM_PREFIX}${run.id}:${index}`),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: ordinal++,
              status: "completed",
              title: null,
              startedAt: at,
              completedAt: at,
              updatedAt: at,
              type: "dynamic_tool",
              toolName: `mcp__t3-code__${MESSAGE_USER_TOOL_NAME}`,
              input: { message: text },
              output: { sentMessage: text },
            },
          });
        }
      }
      const status = command.status ?? current?.status;
      if (current !== undefined && current.status === status) return;
      const captain = {
        // Official apps show what came before in full, and from here on only what was sent.
        promotedAt: current?.promotedAt ?? DateTime.formatIso(run?.requestedAt ?? now),
        project: true as const,
        ...(status === undefined ? {} : { status }),
      };
      // Like an official captain's status this is no activity: it neither moves nor wakes the thread.
      yield* emit({
        ...changed,
        type: current === undefined ? "thread.metadata-updated" : "thread.tags-updated",
        payload: { ...thread, captain },
      });
    });
