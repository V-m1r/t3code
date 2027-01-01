import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ProjectCopy } from "@t3tools/contracts/project";
import type { ProjectReportInput } from "@t3tools/contracts/projectMove";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as LaunchNotices from "../mcp/LaunchNotices.ts";
import * as ProjectMoveStore from "../peer/handoff/ProjectMoveStore.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { PeerTransportFailure } from "../peer/PeerMcpClient.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectHomeReactor from "./ProjectHomeReactor.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const projectId = ProjectId.make("project:hub");
const homeId = ThreadId.make("thread:home");
const login = ThreadId.make("thread:login");
const other = ThreadId.make("thread:other");

const provideServer = Effect.provide(
  McpToolkitSupport.makeMcpTestBaseLayer({
    name: "project-home-reactor",
    adapterRegistry: ProviderAdapterRegistry.layerSingle(
      McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId: TEST_PROVIDER_INSTANCE_ID,
        driver: TEST_PROVIDER_DRIVER,
        model: TEST_MODEL_SELECTION.model,
        cwd: process.cwd(),
        capabilities: CodexProviderCapabilities,
        turns: [],
      }),
    ),
  }),
);

const makeHub = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const event = {
    sequence: 1,
    eventId: EventId.make("seed:project"),
    aggregateKind: "project",
    occurredAt: "2026-01-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
  } as const;
  const addProject = (id: ProjectId) =>
    projects.apply({
      ...event,
      aggregateId: id,
      type: "project.created",
      payload: {
        projectId: id,
        title: "Acme",
        workspaceRoot: `/work/${id}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: event.occurredAt,
        updatedAt: event.occurredAt,
      },
    });
  const addThread = Effect.fnUntraced(function* (
    id: ThreadId,
    overrides: Partial<OrchestrationV2AppThread> = {},
  ) {
    const thread = makeThread(id, yield* DateTime.now, {
      projectId,
      title: id === login ? "Fix login" : id,
      ...overrides,
    });
    yield* sink.write({ events: [threadCreatedEvent(`created:${id}`, thread)] });
  });
  yield* addProject(projectId);
  yield* addThread(homeId);
  yield* projects.apply({
    ...event,
    aggregateId: projectId,
    type: "project.meta-updated",
    payload: { projectId, homeThreadId: homeId, updatedAt: event.occurredAt },
  });

  let ordinal = 0;
  const begin = Effect.fnUntraced(function* (
    threadId: ThreadId,
    id: string,
    message: Partial<OrchestrationV2ConversationMessage> = {},
    overrides: Partial<OrchestrationV2Run> = {},
  ) {
    const now = yield* DateTime.now;
    const run = makeRun(threadId, RunId.make(id), now, {
      ordinal: ++ordinal,
      status: "running",
      ...overrides,
    });
    yield* sink.write({
      events: [
        messageUpdatedEvent(
          `asked:${id}`,
          makeMessage(threadId, run.userMessageId, now, {
            role: "user",
            runId: run.id,
            ...message,
          }),
        ),
        runEvent(`began:${id}`, "run.created", run),
      ],
    });
    return run;
  });
  const end = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    status: "completed" | "failed" | "cancelled" = "completed",
  ) {
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        runEvent(`ended:${run.id}`, "run.updated", { ...run, status, completedAt: now }, now),
      ],
    });
  });
  const request = Effect.fnUntraced(function* (
    threadId: ThreadId,
    id: string,
    overrides: Partial<OrchestrationV2RuntimeRequest> = {},
  ) {
    const now = yield* DateTime.now;
    const nodeId = NodeId.make(`node:${id}`);
    const payload: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make(id),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
      ...overrides,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${payload.status}:${id}`),
          type: "runtime-request.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload,
        },
      ],
    });
    return payload;
  });

  /** Everything the home was told, once `count` notices reached it. */
  const heard = Effect.fnUntraced(function* (count: number) {
    yield* sink
      .stream({ threadId: homeId, afterSequence: 0, eventType: "run.created" })
      .pipe(Stream.take(count), Stream.runDrain);
    const { messages } = yield* threads.getThreadRecords(homeId, ["messages"]);
    return messages.map((message) => message.notification?.summary);
  });
  /** A failure is told at once and in order, so what came before it was decided too. */
  let checks = 0;
  const heardAfterCheck = Effect.fnUntraced(function* (count: number) {
    yield* end(yield* begin(other, `check:${++checks}`), "failed");
    return (yield* heard(count + 1)).filter((summary) => summary !== 'Thread "Other" failed');
  });
  yield* addThread(other, { title: "Other" });
  yield* addThread(login);

  /** A server's reactor; `stop` ends it as a shutdown does and the next one is a restart. */
  const startReactorWith = Effect.fnUntraced(function* (
    call?: PeerForwarding.PeerForwarding["Service"]["call"],
  ) {
    const scope = yield* Scope.make();
    const peers = yield* PeerForwarding.PeerForwarding;
    yield* ProjectHomeReactor.ProjectHomeReactor.pipe(
      Effect.flatMap((reactor) => reactor.start()),
      Effect.provide(ProjectHomeReactor.layer.pipe(Layer.fresh)),
      Effect.provideService(
        PeerForwarding.PeerForwarding,
        call === undefined ? peers : PeerForwarding.PeerForwarding.of({ ...peers, call }),
      ),
      Scope.provide(scope),
    );
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    return { stop: Scope.close(scope, Exit.void) };
  });
  const startReactor = startReactorWith();
  /** The main thread moved to another machine, which has a copy of the project. */
  const giveHomeAway = (copy: ProjectCopy) =>
    projects.apply({
      ...event,
      aggregateId: projectId,
      type: "project.meta-updated",
      payload: { projectId, homeThreadId: null, copies: [copy], updatedAt: event.occurredAt },
    });
  /** The thread watches a pull request; its checks run, or are done. */
  const watchPullRequest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    id: string,
    checksPending: boolean,
  ) {
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`pull-request:${id}`),
          type: "thread.pull-request-synced",
          threadId,
          occurredAt: now,
          payload: {
            ...thread,
            pullRequests: [
              {
                host: "github.com",
                repository: "acme/api",
                number: 7,
                url: "https://github.com/acme/api/pull/7",
                source: "agent",
                linkedAt: at,
                snapshot: null,
                stack: null,
                watch: {
                  startedAt: at,
                  headSha: "a",
                  failedChecks: [],
                  passed: !checksPending,
                  passedChecks: [],
                  remarksThrough: at,
                  remarkIds: [],
                  conflicting: false,
                  wakes: 0,
                  checksPending,
                  // Models choose this too. It holds the thread, not the news.
                  until: "merged",
                },
              },
            ],
          },
        },
      ],
    });
  });
  return {
    addProject,
    addThread,
    watchPullRequest,
    begin,
    end,
    heard,
    heardAfterCheck,
    request,
    sink,
    giveHomeAway,
    startReactor,
    startReactorWith,
    threads,
  };
});

it.effect("a run the user started is told once, after five quiet minutes", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    yield* hub.startReactor;
    yield* hub.end(yield* hub.begin(login, "first"));
    yield* TestClock.adjust("4 minutes");
    expect(yield* hub.heardAfterCheck(0)).toEqual([]);

    // More work in the thread before it was quiet for long enough: only the latest is told.
    yield* hub.end(yield* hub.begin(login, "second"));
    yield* TestClock.adjust("4 minutes");
    expect(yield* hub.heardAfterCheck(1)).toEqual([]);
    yield* TestClock.adjust("1 minute");
    expect(yield* hub.heardAfterCheck(3)).toEqual(['Thread "Fix login" finished']);
    yield* TestClock.adjust("10 minutes");
    expect(yield* hub.heardAfterCheck(4)).toEqual(['Thread "Fix login" finished']);

    const { messages } = yield* hub.threads.getThreadRecords(homeId, ["messages"]);
    const notice = messages.find(({ notification }) => notification?.outcome === "completed");
    expect(notice?.text).toContain("The user started this run.");
    expect(notice?.text).toContain(`t3_thread_read threadId ${login}`);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("a failure and a run the home started are told at once, and only once", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    yield* hub.startReactor;
    const failing = yield* hub.begin(login, "failing");
    yield* hub.sink.write({
      events: [
        turnItemUpdatedEvent(
          "error",
          makeTurnItem(login, TurnItemId.make("error"), yield* DateTime.now, {
            type: "error",
            runId: failing.id,
            status: "failed",
            failure: {
              class: "provider_error",
              message: "Out of credits.\nTop up.",
              code: null,
              retryable: null,
            },
          }),
        ),
      ],
    });
    yield* hub.end(failing, "failed");
    expect(yield* hub.heard(1)).toEqual(['Thread "Fix login" failed']);

    // The home also asked with notifyOnCompletion, and a restart cut the run and carried it on.
    const launched = yield* hub.begin(login, "launched", {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: homeId,
    });
    const notices = yield* LaunchNotices.LaunchNotices;
    const notice = {
      environmentId: null,
      threadId: login,
      projectId,
      runId: launched.id,
      link: null,
    };
    yield* notices.watch({ ...notice, callerId: homeId });
    yield* notices.watch({ ...notice, callerId: other });
    const resumed = yield* hub.begin(
      login,
      "resumed",
      {},
      {
        restartContinuationOfRunId: launched.id,
      },
    );
    yield* hub.end(launched, "cancelled");
    yield* hub.end(resumed);
    expect(yield* hub.heard(2)).toEqual([
      'Thread "Fix login" failed',
      'Thread "Fix login" finished',
    ]);
    // Any other caller still gets the notice it asked for.
    yield* hub.sink
      .stream({ threadId: other, afterSequence: 0, eventType: "run.created" })
      .pipe(Stream.runHead);
    // A later restart runs again what the reported run lost, which is no second report.
    yield* hub.end(
      yield* hub.begin(login, "rerun", {}, { restartContinuationOfRunId: resumed.id }),
    );
    yield* TestClock.adjust("10 minutes");
    expect(yield* hub.heardAfterCheck(2)).toEqual([
      'Thread "Fix login" failed',
      'Thread "Fix login" finished',
    ]);

    const { messages } = yield* hub.threads.getThreadRecords(homeId, ["messages"]);
    expect(messages[0]?.text).toContain("failed: Out of credits. Top up.");
    expect(messages[0]?.notification?.detail).toBe("Out of credits. Top up.");
    expect(messages[1]?.text).toContain("You started this run.");
  }).pipe(Effect.scoped, provideServer),
);

it.effect("a thread that waits a minute on the user is told once, also across restarts", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    const first = yield* hub.startReactor;
    const quick = yield* hub.request(login, "quick");
    yield* TestClock.adjust("30 seconds");
    yield* hub.request(login, "quick", { ...quick, status: "resolved" });
    yield* hub.request(login, "question");
    // Told together with the question, which was open first.
    yield* TestClock.adjust("10 seconds");
    yield* hub.request(login, "approval", { kind: "command" });
    yield* TestClock.adjust("20 seconds");
    expect(yield* hub.heardAfterCheck(0)).toEqual([]);
    yield* first.stop;

    const second = yield* hub.startReactor;
    yield* TestClock.adjust("30 seconds");
    expect(yield* hub.heard(2)).toContain('Thread "Fix login" has a question');
    yield* second.stop;

    yield* hub.startReactor;
    yield* hub.request(other, "permission", { kind: "command" });
    yield* TestClock.adjust("1 minute");
    expect(yield* hub.heard(3)).toEqual([
      'Thread "Other" failed',
      'Thread "Fix login" has a question',
      'Thread "Other" needs approval',
    ]);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("a login, secret or link card is told after a minute, without what the card says", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    const first = yield* hub.startReactor;
    const card = Effect.fnUntraced(function* (
      threadId: ThreadId,
      id: string,
      secretStatus: "pending" | "saved" = "pending",
    ) {
      const run = yield* hub.begin(threadId, `${id}:${secretStatus}`);
      yield* hub.sink.write({
        events: [
          turnItemUpdatedEvent(
            `${id}:${secretStatus}:card`,
            makeTurnItem(threadId, TurnItemId.make(id), yield* DateTime.now, {
              type: "secret_request",
              runId: run.id,
              status: secretStatus === "pending" ? "waiting" : "completed",
              label: "LEAK label",
              reason: "LEAK reason",
              placeholder: "LEAK placeholder",
              url: "https://leak.example/LEAK",
              fields: [{ name: "LEAK", label: "LEAK field" }],
              secretStatus,
            }),
          ),
        ],
      });
    });
    yield* card(login, "token");
    yield* card(other, "quick");
    yield* TestClock.adjust("30 seconds");
    yield* card(other, "quick", "saved");
    yield* TestClock.adjust("30 seconds");
    expect(yield* hub.heardAfterCheck(1)).toEqual(['Thread "Fix login" needs a login or secret']);
    const { messages } = yield* hub.threads.getThreadRecords(homeId, ["messages"]);
    expect(JSON.stringify(messages)).not.toContain("LEAK");
    expect(messages[0]?.text).toContain("never ask for it here");

    // A sign-in the agent started in the background, and a link card open across a restart.
    const signIn = ThreadId.make("thread:sign-in");
    const linking = ThreadId.make("thread:linking");
    yield* hub.addThread(signIn, { title: "Deploy" });
    yield* hub.addThread(linking, { title: "Move" });
    const now = yield* DateTime.now;
    yield* hub.sink.write({
      events: [
        providerThreadUpdatedEvent(
          "sign-in",
          makeProviderThread(signIn, ProviderThreadId.make("provider:sign-in"), now, {
            pendingBackgroundTasks: [
              { taskId: "device-login", kind: "command", awaited: true, needsUserAction: true },
            ],
          }),
        ),
      ],
    });
    yield* TestClock.adjust("1 minute");
    expect((yield* hub.heard(3)).at(-1)).toBe('Thread "Deploy" needs the user to finish a step');
    yield* hub.sink.write({
      events: [
        turnItemUpdatedEvent(
          "link",
          makeTurnItem(linking, TurnItemId.make("link"), yield* DateTime.now, {
            type: "link_request",
            status: "waiting",
            reason: "LEAK reason",
            linkStatus: "pending",
          }),
        ),
      ],
    });
    yield* first.stop;
    yield* TestClock.adjust("1 minute");
    yield* hub.startReactor;
    expect((yield* hub.heard(4)).at(-1)).toBe('Thread "Move" needs a machine linked');
  }).pipe(Effect.scoped, provideServer),
);

it.effect("a restart neither loses nor restarts the wait for a run's report", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    const first = yield* hub.startReactor;
    yield* hub.end(yield* hub.begin(login, "resting"));
    const long = yield* hub.begin(other, "long");
    yield* TestClock.adjust("3 minutes");
    const check = ThreadId.make("thread:check");
    yield* hub.addThread(check);
    yield* hub.end(yield* hub.begin(check, "check"), "failed");
    yield* hub.heard(1);
    yield* first.stop;
    // Ends with nothing listening, as when recovery cuts it.
    yield* hub.end(long, "failed");

    yield* hub.startReactor;
    yield* hub.heard(2);
    yield* TestClock.adjust("2 minutes");
    expect(yield* hub.heard(3)).toEqual([
      `Thread "${check}" failed`,
      'Thread "Other" failed',
      'Thread "Fix login" finished',
    ]);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("news the home says nothing about leaves its last report as the unread one", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    yield* hub.startReactor;
    const report = yield* hub.begin(homeId, "report");
    yield* hub.end(report);
    const reportedAt = yield* DateTime.now;
    const turns = Effect.fnUntraced(function* (count: number) {
      yield* hub.heard(count);
      const { runs } = yield* hub.threads.getThreadRecords(homeId, ["runs"]);
      return runs.toSorted((left, right) => left.ordinal - right.ordinal).at(-1)!;
    });
    // Two in a row: the second must not take the first, silent one for the last report.
    for (const count of [2, 3]) {
      yield* TestClock.adjust("1 minute");
      yield* hub.end(yield* hub.begin(login, `failure:${count}`), "failed");
      yield* hub.end(yield* turns(count));
      const shell = yield* hub.threads.getThreadShell(homeId);
      expect([shell?.latestRunQuiet, shell?.lastResultAt]).toEqual([true, reportedAt]);
    }
    // A turn that fails still counts.
    yield* TestClock.adjust("1 minute");
    yield* hub.end(yield* hub.begin(login, "failure:4"), "failed");
    yield* hub.end(yield* turns(4), "failed");
    expect((yield* hub.threads.getThreadShell(homeId))?.latestRunQuiet).toBe(false);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("a home on another machine hears once, however long that one is away", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    const far = {
      environmentId: EnvironmentId.make("env-far"),
      projectId: ProjectId.make("project:far"),
      label: "Linux box",
      homeThreadId: ThreadId.make("thread:far-home"),
    };
    yield* hub.giveHomeAway(far);
    const there = yield* Ref.make<"away" | "moving" | "listening">("away");
    const attempts = yield* Queue.unbounded<void>();
    const told = yield* Queue.unbounded<ProjectReportInput>();
    const call = ((_scope: unknown, tool: { name: string }, target: unknown, input: unknown) =>
      Effect.gen(function* () {
        expect([tool.name, target]).toEqual(["t3_project_report", far.environmentId]);
        yield* Queue.offer(attempts, undefined);
        const state = yield* Ref.get(there);
        if (state === "away") {
          return yield* PeerTransportFailure.from({ kind: "sessionNotStarted" });
        }
        if (state === "listening") yield* Queue.offer(told, input as ProjectReportInput);
        return { told: state === "listening" };
      })) as unknown as PeerForwarding.PeerForwarding["Service"]["call"];

    const first = yield* hub.startReactorWith(call);
    const asked = yield* hub.begin(login, "asked-from-afar", {
      createdBy: "agent",
      linkedSender: {
        environmentId: far.environmentId,
        threadId: far.homeThreadId,
        title: "Acme",
      },
    });
    yield* hub.end(asked);
    yield* Queue.take(attempts);
    yield* TestClock.adjust("30 hours");
    expect(yield* Queue.size(told)).toBe(0);
    // A restart in between still knows what it owes.
    yield* first.stop;
    yield* hub.startReactorWith(call);
    yield* Queue.clear(attempts);
    yield* Queue.take(attempts);
    yield* Ref.set(there, "moving");
    yield* TestClock.adjust("30 hours");
    expect(yield* Queue.size(told)).toBe(0);
    yield* Ref.set(there, "listening");
    yield* TestClock.adjust("5 minutes");
    const report = yield* Queue.take(told);
    expect(report).toMatchObject({
      projectId: far.projectId,
      from: { environmentId: "env-local", projectId },
      notice: { threadId: login, outcome: "completed", summary: 'Thread "Fix login" finished' },
    });
    expect(report.notice?.text).toContain("You started this run.");
    expect(report.notice?.text).toContain(`threadId ${login} environmentId env-local`);
    yield* TestClock.adjust("30 hours");
    expect(yield* Queue.size(told)).toBe(0);

    // What it asks is read and answered on this machine too.
    yield* hub.request(login, "question:far");
    yield* TestClock.adjust("1 minute");
    const question = yield* Queue.take(told);
    expect(question.notice?.text).toContain(
      '{"environmentId":"env-local","threadId":"thread:login","requestId":"question:far"}',
    );
  }).pipe(Effect.scoped, provideServer),
);

it.effect("what a move cut off is told from where it goes on, not here", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    yield* hub.startReactor;
    const byHome = { createdBy: "agent", senderThreadId: homeId } as const;
    // A turn stopped half way, one that waited for a background command, one that ended in time.
    const cut = yield* hub.begin(login, "cut", byHome);
    const waited = yield* hub.begin(other, "waited", byHome);
    const third = ThreadId.make("thread:third");
    yield* hub.addThread(third);
    const inTime = yield* hub.begin(third, "in-time", byHome);
    const store = yield* ProjectMoveStore.ProjectMoveStore;
    const thread = (threadId: ThreadId, stopped: ProjectMoveStore.StoppedThread) => ({
      threadId,
      handoffId: threadId,
      title: threadId,
      state: "moving" as const,
      stopped,
    });
    yield* store.save({
      moveId: "move",
      projectId,
      state: "moving",
      threadId: homeId,
      scope: "threads",
      from: { environmentId: EnvironmentId.make("env-local"), label: "MacBook" },
      to: { environmentId: EnvironmentId.make("env-far"), label: "Linux box" },
      toProjectId: null,
      whenBusy: "stop",
      leaveFiles: false,
      startedAt: DateTime.formatIso(yield* DateTime.now),
      threads: [
        thread(login, { runIds: [cut.id], queued: [] }),
        thread(other, {
          runIds: [],
          queued: [],
          background: ["Count to 200"],
          awaited: true,
          backgroundRunIds: [waited.id],
        }),
        thread(third, { runIds: [inTime.id], queued: [] }),
      ],
      notes: [],
    });
    yield* hub.end(cut, "cancelled");
    yield* hub.end(waited);
    yield* hub.end(inTime);
    yield* hub.heard(1);
    yield* TestClock.adjust("10 minutes");
    expect(yield* hub.heardAfterCheck(1)).toEqual([`Thread "${third}" finished`]);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("nothing is told about the home itself, helper threads or a project without a home", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    const plain = ProjectId.make("project:plain");
    yield* hub.addProject(plain);
    const lineage = { parentThreadId: login, rootThreadId: login } as const;
    const silent = {
      homeless: { projectId: plain },
      subagent: { lineage: { ...lineage, relationshipToParent: "subagent" } },
      sideChat: { lineage: { ...lineage, relationshipToParent: "fork", sideChat: true } },
    } satisfies Record<string, Partial<OrchestrationV2AppThread>>;
    yield* hub.startReactor;
    for (const [id, overrides] of Object.entries(silent)) {
      const threadId = ThreadId.make(id);
      yield* hub.addThread(threadId, overrides);
      yield* hub.request(threadId, `question:${id}`);
      yield* hub.end(yield* hub.begin(threadId, `run:${id}`), "failed");
    }
    yield* hub.request(homeId, "question:home");
    yield* hub.end(
      yield* hub.begin(login, "compaction", { text: "/compact", idleCompaction: "onReturn" }),
    );
    yield* TestClock.adjust("10 minutes");
    expect(yield* hub.heardAfterCheck(0)).toEqual([]);
  }).pipe(Effect.scoped, provideServer),
);

it.effect(
  "a thread that sees its pull request through is told when that is ready, not before",
  () =>
    Effect.gen(function* () {
      const hub = yield* makeHub;
      const first = yield* hub.startReactor;
      const byHome = { createdBy: "agent", senderThreadId: homeId } as const;
      yield* hub.watchPullRequest(login, "opened", true);
      yield* hub.end(yield* hub.begin(login, "opens", byHome));
      yield* TestClock.adjust("10 minutes");
      expect(yield* hub.heardAfterCheck(0)).toEqual([]);

      // A failed check wakes the thread, which pushes a fix. That is not news either.
      const wake = (id: string) =>
        hub.begin(login, id, {
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: {
              kind: "monitor",
              pullRequest: {
                host: "github.com",
                repository: "acme/api",
                number: 7,
                watchStartedAt: "1970-01-01T00:00:00.000Z",
                headSha: "a",
              },
            },
            outcome: "updated",
            summary: "#7: checks",
          },
        });
      yield* hub.end(yield* wake("fixes"));
      yield* hub.watchPullRequest(login, "fixed", true);
      yield* first.stop;
      yield* hub.startReactor;
      yield* TestClock.adjust("10 minutes");
      expect(yield* hub.heardAfterCheck(1)).toEqual([]);

      const passed = yield* wake("passed");
      yield* hub.watchPullRequest(login, "passed", false);
      yield* hub.end(passed);
      expect(yield* hub.heardAfterCheck(3)).toEqual(['Thread "Fix login" finished']);
      // Checks that end without waking the thread leave its last run as the news.
      yield* hub.watchPullRequest(other, "other", true);
      const silent = yield* hub.begin(other, "silent", byHome);
      yield* hub.end(silent);
      yield* hub.watchPullRequest(other, "other-done", false);
      expect((yield* hub.heard(5)).at(-1)).toBe('Thread "Other" finished');
    }).pipe(Effect.scoped, provideServer),
);

it.effect("the home hears about a thread it started in another project, also what it asks", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    const plain = ProjectId.make("project:plain");
    yield* hub.addProject(plain);
    const started = ThreadId.make("thread:started");
    const unrelated = ThreadId.make("thread:unrelated");
    yield* hub.addThread(started, {
      projectId: plain,
      title: "Check the docs",
      launchedFrom: { threadId: homeId },
    });
    yield* hub.addThread(unrelated, { projectId: plain, launchedFrom: { threadId: login } });
    yield* hub.request(started, "question:started");
    yield* hub.startReactor;
    yield* TestClock.adjust("1 minute");
    expect(yield* hub.heard(1)).toEqual(['Thread "Check the docs" has a question']);

    // Without being asked to, and once, although the launch is watched as well.
    const notices = yield* LaunchNotices.LaunchNotices;
    const run = yield* hub.begin(started, "started", {
      createdBy: "agent",
      senderThreadId: homeId,
    });
    const notice = { environmentId: null, threadId: started, projectId: plain, runId: run.id };
    yield* notices.watch({ ...notice, link: null, callerId: homeId }, false);
    yield* hub.end(yield* hub.begin(unrelated, "unrelated"), "failed");
    yield* hub.end(run);
    expect(yield* hub.heardAfterCheck(2)).toEqual([
      'Thread "Check the docs" has a question',
      'Thread "Check the docs" finished',
    ]);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("the home hears about a thread it started on a linked machine, also what it asks", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    const far = { threadId: ThreadId.make("thread:far"), runId: RunId.make("run:far") };
    const question = RuntimeRequestId.make("question:far");
    const answers = [
      { ...far, status: "running", timedOut: false, pendingQuestionRequestIds: [question] },
      { ...far, status: "running", timedOut: true },
      { ...far, status: "completed", timedOut: false },
    ] as const;
    const asked: Array<string | undefined> = [];
    const peers = yield* PeerForwarding.PeerForwarding;
    yield* Effect.gen(function* () {
      const notices = yield* LaunchNotices.LaunchNotices;
      const notice = {
        ...far,
        environmentId: EnvironmentId.make("env-far"),
        projectId: ProjectId.make("project:elsewhere"),
        link: null,
      };
      // The service first follows what an earlier server left, which is nothing here.
      yield* TestClock.adjust("1 second");
      yield* notices.watch({ ...notice, callerId: homeId }, false);
      yield* hub.heard(1);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      expect(yield* hub.heard(2)).toEqual([
        "Launched thread has a question",
        "Launched thread completed",
      ]);
      // A thread that runs no project is told only when it asked to be.
      yield* notices.watch({ ...notice, callerId: other }, false);
    }).pipe(
      Effect.provide(
        LaunchNotices.layer.pipe(
          Layer.provide(
            Layer.succeed(PeerForwarding.PeerForwarding, {
              ...peers,
              waitForThread: (_scope, _environmentId, _input, cursor) =>
                Effect.sync(() => answers[asked.push(cursor) - 1]!),
            }),
          ),
          Layer.fresh,
        ),
      ),
    );
    // Each wait names the questions already told, so none is told twice.
    expect([asked.length, asked[1] === asked[2], asked[0] === asked[1]]).toEqual([3, true, false]);
    const { messages } = yield* hub.threads.getThreadRecords(homeId, ["messages"]);
    expect(messages[0]?.text).toContain('"requestId":"question:far"');
  }).pipe(Effect.scoped, provideServer),
);

it.effect("the sidebar keeps the status of the last report through answers to the user", () =>
  Effect.gen(function* () {
    const hub = yield* makeHub;
    const says = Effect.fnUntraced(function* (id: string, text: string) {
      yield* TestClock.adjust("1 minute");
      const run = yield* hub.begin(homeId, id);
      const now = yield* DateTime.now;
      yield* hub.sink.write({
        events: [
          messageUpdatedEvent(
            `says:${id}`,
            makeMessage(homeId, MessageId.make(`reply:${id}`), now, {
              role: "assistant",
              runId: run.id,
              text,
              streaming: false,
            }),
          ),
        ],
      });
      yield* hub.end(run);
      return (yield* hub.threads.getThreadShell(homeId))?.latestVisibleMessage?.text;
    });
    expect(yield* says("plain", "Started the search fix.")).toBe("Started the search fix.");
    const status = "Search fixed, waiting on CI";
    expect(yield* says("report", `**${status}**\n\nThe fix is up.`)).toBe(status);
    expect(yield* says("answer", "It has two repositories.")).toBe(status);
    // Claude Code can press a silent turn for words, which are no status either.
    expect(yield* says("filler", "Nothing to add here.")).toBe(status);
    expect(yield* says("merged", "**Search merged.** It is on main.")).toBe("Search merged.");
  }).pipe(Effect.scoped, provideServer),
);
