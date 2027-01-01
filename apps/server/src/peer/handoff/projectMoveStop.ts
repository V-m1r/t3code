import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import type { StoppedThread } from "./ProjectMoveStore.ts";

/** How long a turn may take to end after Stop, and after Force stop. */
const STOP_WAIT = Duration.seconds(60);
const FORCE_STOP_WAIT = Duration.seconds(15);
const CHECK_EVERY = Duration.millis(500);

const WAITING_CARDS = [
  "user_input_request",
  "approval_request",
  "secret_request",
  "link_request",
] as const;

type Threads = ThreadManagement.ThreadManagementService["Service"];
type Shell = Pick<OrchestrationV2ThreadShell, "handoffBlocked" | "pendingBackgroundTasks">;

/** What the thread's agent left running here. A watched pull request is watched again there. */
export const backgroundOf = (shell: Shell | null) =>
  (shell?.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task));

/** It has a turn to finish, or something in the background that it waits for. */
export const isBusy = (shell: Shell) =>
  shell.handoffBlocked === true || backgroundWorkHoldsCompletion(backgroundOf(shell));

/** The question or approval a thread waits on, for its agent to ask again somewhere else. */
const openRequestText = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items
    .flatMap((item) => {
      if (item.type === "approval_request") {
        return [`the approval "${item.prompt ?? item.reason ?? item.requestKind}"`];
      }
      if (item.type !== "user_input_request") return [];
      return item.questions.map(
        ({ question, options }) =>
          `"${question}"${
            options.length === 0
              ? ""
              : ` with the choices ${options.map((option) => `"${option.label}"`).join(", ")}`
          }`,
      );
    })
    .join("; ");

const readWork = (threads: Threads, threadId: ThreadId) =>
  threads.getThreadRecords(threadId, ["runs", "turnItems"], {
    runStatuses: ["preparing", "queued", "starting", "running", "waiting"],
    turnItemTypes: WAITING_CARDS,
    turnItemStatuses: ["pending", "running", "waiting"],
    messageRoles: [],
  });

/**
 * Stops a thread for its project's move and empties its queue. `save` gets what that cuts off
 * before anything is stopped. Resolves to why the thread has to stay instead, or null.
 */
export const stopForMove = Effect.fn("projectMove.stopForMove")(function* (input: {
  readonly threads: Threads;
  readonly threadId: ThreadId;
  readonly machine: string;
  readonly commandKey: string;
  readonly save: (stopped: StoppedThread) => Effect.Effect<void, ThreadHandoffError>;
}) {
  const { threads, threadId } = input;
  const shell = yield* threads.getThreadShell(threadId);
  const work = yield* readWork(threads, threadId);
  if (
    work.turnItems.some((item) => item.type === "secret_request" || item.type === "link_request") ||
    shell?.pendingBackgroundTasks?.some((task) => task.needsUserAction === true) === true
  ) {
    return "It waits for you to sign in or to enter a secret.";
  }
  const background = backgroundOf(shell);
  const queued = work.runs.filter((run) => run.status === "queued");
  const { messages } =
    queued.length === 0
      ? { messages: [] }
      : yield* threads.getThreadRecords(threadId, ["messages"], {
          messageIds: queued.map((run) => run.userMessageId),
        });
  if (messages.some((message) => message.attachments.length > 0 || message.context !== undefined)) {
    return "A message that waits in it has files attached.";
  }
  const byId = new Map(messages.map((message) => [message.id, message]));
  const open = openRequestText(work.turnItems);
  yield* input.save({
    runIds: work.runs.flatMap((run) => (run.status === "queued" ? [] : [run.id])),
    ...(open === "" ? {} : { openRequest: open }),
    ...(background.length === 0
      ? {}
      : {
          background: background.map(({ description, kind }) => description ?? kind),
        }),
    ...(!backgroundWorkHoldsCompletion(background)
      ? {}
      : {
          awaited: true as const,
          backgroundRunIds: [
            ...new Set([
              ...background.flatMap(({ runId }) => (runId == null ? [] : [runId])),
              ...(shell?.latestRunId == null ? [] : [shell.latestRunId]),
            ]),
          ],
        }),
    queued: queued.flatMap((run) => {
      const message = byId.get(run.userMessageId);
      return message === undefined
        ? []
        : [
            {
              messageId: message.id,
              text: message.text,
              createdBy: message.createdBy,
              creationSource: message.creationSource,
              ...(message.senderThreadId === undefined
                ? {}
                : { senderThreadId: message.senderThreadId }),
              ...(message.notification === undefined ? {} : { notification: message.notification }),
            },
          ];
    }),
  });

  /** `all` counts what it does not wait for as well, such as a dev server. */
  const stillWorks = Effect.fnUntraced(function* (all: boolean) {
    const { runs } = yield* readWork(threads, threadId);
    const left = backgroundOf(yield* threads.getThreadShell(threadId));
    return (
      runs.some((run) => run.status !== "queued") ||
      (all ? left.length > 0 : backgroundWorkHoldsCompletion(left))
    );
  });
  const ended = (limit: Duration.Duration) =>
    stillWorks(true).pipe(
      Effect.repeat({ while: (works) => works, schedule: Schedule.spaced(CHECK_EVERY) }),
      Effect.timeoutOption(limit),
      Effect.map(Option.isSome),
    );
  if (yield* stillWorks(true)) {
    yield* threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`command:project-move-stop:${input.commandKey}`),
      threadId,
      reason: `Moving to ${input.machine}.`,
    });
    if (!(yield* ended(STOP_WAIT))) {
      yield* threads.forceStopThread({ threadId }).pipe(Effect.ignoreCause({ log: true }));
      if (!(yield* ended(FORCE_STOP_WAIT)) && (yield* stillWorks(false)))
        return "It did not stop when it was asked to.";
    }
  }
  const saved = new Set<RunId>(queued.map((run) => run.id));
  const left = (yield* readWork(threads, threadId)).runs;
  if (left.some((run) => !saved.has(run.id))) return "You wrote to it after the move started.";
  for (const run of left) {
    yield* threads.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`command:project-move-unqueue:${input.commandKey}:${run.id}`),
      threadId,
      runId: run.id,
    });
  }
  return null;
});

/** Tells an agent what ran in the background when the move stopped it. */
export const stoppedBackgroundText = (background: ReadonlyArray<string>) =>
  `The move stopped what you had running in the background: ${background
    .map((entry) => `"${entry}"`)
    .join(", ")}. Its result is lost. Start it again if it is still needed.`;

/** Undoes `stopForMove` for a thread that stays: it goes on, with its waiting messages in order. */
export const giveBack = Effect.fn("projectMove.giveBack")(function* (input: {
  readonly threads: Threads;
  readonly threadId: ThreadId;
  readonly handoffId: string;
  readonly machine: string;
  readonly reason: string;
  readonly stopped: StoppedThread;
}) {
  const { handoffId, machine, reason, stopped, threads, threadId } = input;
  const send = (
    key: string,
    message: Pick<
      Extract<Parameters<Threads["dispatch"]>[0], { readonly type: "message.dispatch" }>,
      "text" | "createdBy" | "creationSource" | "senderThreadId" | "notification"
    >,
  ) =>
    threads.dispatch({
      type: "message.dispatch",
      // Named by the move, so a restart that repeats this sends nothing twice.
      commandId: CommandId.make(`command:project-move-back:${handoffId}:${key}`),
      messageId: MessageId.make(`message:project-move-back:${handoffId}:${key}`),
      threadId,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      ...message,
    });
  const background = stopped.background ?? [];
  if (stopped.runIds.length > 0 || background.length > 0) {
    yield* send("continue", {
      text: [
        `This thread was stopped to move to ${machine} and stays here: ${reason} Continue.${
          stopped.runIds.length === 0
            ? ""
            : " Your last command may be half done, so check it before you repeat it."
        }`,
        ...(background.length === 0 ? [] : [stoppedBackgroundText(background)]),
        ...(stopped.openRequest === undefined
          ? []
          : [
              `You were waiting for the user. Ask again with your question tool: ${stopped.openRequest}`,
            ]),
      ].join("\n\n"),
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: `Stays here: ${reason}`.slice(0, 200),
      },
    });
  }
  for (const [index, { messageId: _messageId, ...message }] of stopped.queued.entries()) {
    yield* send(`queued:${index}`, message);
  }
});
