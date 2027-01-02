import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectCopy } from "@t3tools/contracts/project";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import type * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as EventSink from "./EventSink.ts";
import {
  forSession,
  phoneEvents,
  presentShellStream,
  presentThreads,
} from "./projectHomePhones.ts";
import { syncProjectHomes } from "./projectHomeRole.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const projectId = ProjectId.make("project:hub");
const homeId = ThreadId.make("thread:home");
const login = ThreadId.make("thread:login");
const provideServer = Effect.provide(
  McpToolkitSupport.makeMcpTestBaseLayer({ name: "project-home-phones" }),
);

const makeProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const at = "2026-01-01T00:00:00.000Z";
  const event = {
    sequence: 1,
    eventId: EventId.make("seed:project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
  } as const;
  yield* projects.apply({
    ...event,
    type: "project.created",
    payload: {
      projectId,
      title: "Acme",
      workspaceRoot: "/work/acme",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const addThread = Effect.fnUntraced(function* (
    id: ThreadId,
    overrides: Partial<OrchestrationV2AppThread> = {},
  ) {
    const thread = makeThread(id, yield* DateTime.now, { projectId, title: id, ...overrides });
    yield* sink.write({ events: [threadCreatedEvent(`created:${id}`, thread)] });
  });
  const setHome = (homeThreadId: ThreadId | null) =>
    projects
      .apply({
        ...event,
        type: "project.meta-updated",
        payload: { projectId, homeThreadId, updatedAt: at },
      })
      .pipe(Effect.andThen(syncProjectHomes(threads)));
  const runElsewhere = (copy: ProjectCopy) =>
    projects.apply({
      ...event,
      type: "project.meta-updated",
      payload: { projectId, homeThreadId: null, copies: [copy], updatedAt: at },
    });
  const work = Effect.fnUntraced(function* (threadId: ThreadId, status: "running" | "completed") {
    const now = yield* DateTime.now;
    const run = makeRun(threadId, RunId.make(`run:${threadId}`), now, {
      status,
      ...(status === "completed" ? { completedAt: now } : {}),
    });
    yield* sink.write({
      events: [
        runEvent(
          `${status}:${threadId}`,
          status === "running" ? "run.created" : "run.updated",
          run,
        ),
      ],
    });
  });
  const session = (id: string, device: string, browser: string | null) =>
    sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, client_device_type, client_browser, issued_at, expires_at)
      VALUES (${id}, 'user', '[]', 'bearer-session-token', ${device}, ${browser}, ${at}, ${at})
    `.pipe(Effect.as(AuthSessionId.make(id)));
  yield* addThread(homeId);
  yield* addThread(login);
  return {
    addThread,
    phone: yield* session("phone", "mobile", null),
    safari: yield* session("safari", "mobile", "Safari"),
    desktop: yield* session("desktop", "desktop", null),
    runElsewhere,
    setHome,
    threads,
    work,
  };
});

const runBy = { parentThreadId: homeId, rootThreadId: homeId, relationshipToParent: "subagent" };

it.effect("a phone gets a project's open threads as the ones its main thread runs", () =>
  Effect.gen(function* () {
    const project = yield* makeProject;
    const now = yield* DateTime.now;
    yield* project.addThread(ThreadId.make("settled"), {
      settledOverride: "settled",
      settledAt: now,
    });
    yield* project.addThread(ThreadId.make("snoozed"), {
      snoozedUntil: DateTime.add(now, { days: 1 }),
    });
    yield* project.setHome(homeId);
    yield* project.work(login, "running");
    const list = project.threads.getShellSnapshot({ location: "active" });
    const seenBy = (session: AuthSessionId) =>
      list.pipe(Effect.flatMap(presentThreads), forSession(session));

    const shown = new Map((yield* seenBy(project.phone)).threads.map((row) => [row.id, row]));
    expect(shown.get(homeId)?.captain).toMatchObject({ project: true });
    expect(shown.get(homeId)?.runningSubagentCount).toBe(1);
    expect(shown.get(login)?.lineage).toEqual(runBy);
    // These stay in the phone's own lists, where the user looks for them.
    for (const id of ["settled", "snoozed"]) {
      expect(shown.get(ThreadId.make(id))?.lineage.relationshipToParent).not.toBe("subagent");
    }
    // Nothing of it is stored, and no other client sees it, a browser on a phone included.
    for (const session of [project.desktop, project.safari]) {
      expect(yield* seenBy(session)).toEqual(yield* list);
    }
  }).pipe(Effect.scoped, provideServer),
);

it.effect("the live list follows the main thread and counts who works", () =>
  Effect.gen(function* () {
    const project = yield* makeProject;
    const list = project.threads.getShellSnapshot({ location: "active" });
    const snapshot = list.pipe(
      Effect.map(
        ({ threads }) =>
          ({
            snapshotSequence: 1,
            projects: [],
            threads,
          }) as unknown as OrchestrationV2ShellSnapshot,
      ),
    );
    let sequence = 1;
    const changed = (threadId: ThreadId) =>
      project.threads.getThreadShell(threadId).pipe(
        Effect.map((thread): OrchestrationV2ShellStreamItem => ({
          kind: "thread.updated",
          sequence: ++sequence,
          location: "active",
          thread: thread!,
        })),
      );
    const items = Stream.fromEffect(snapshot).pipe(
      Stream.map((first): OrchestrationV2ShellStreamItem => ({
        kind: "snapshot",
        snapshot: first,
      })),
      Stream.concat(
        Stream.fromEffect(project.setHome(homeId).pipe(Effect.andThen(changed(homeId)))),
      ),
      Stream.concat(
        Stream.fromEffect(project.work(login, "running").pipe(Effect.andThen(changed(login)))),
      ),
      Stream.concat(
        Stream.fromEffect(project.work(login, "completed").pipe(Effect.andThen(changed(login)))),
      ),
    );
    const shown = yield* items.pipe(
      presentShellStream(snapshot),
      Stream.runCollect,
      forSession(project.phone),
    );
    const rows = shown.flatMap((item) =>
      item.kind === "snapshot"
        ? [
            `all: ${item.snapshot.threads.map((row) => row.lineage.relationshipToParent ?? "own").join()}`,
          ]
        : item.kind === "thread.updated"
          ? [`${item.thread.id} ${item.thread.runningSubagentCount ?? 0}`]
          : [],
    );
    expect(rows).toEqual([
      "all: own,own",
      // The project has a main thread from here on, so the whole list goes out once more.
      `${homeId} 0`,
      "all: own,subagent",
      `${login} 0`,
      `${homeId} 1`,
      `${login} 0`,
      `${homeId} 0`,
    ]);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("a thread that came back is shown once, without the copy it left here", () =>
  Effect.gen(function* () {
    const project = yield* makeProject;
    const box = EnvironmentId.make("environment:box");
    const onBox = ThreadId.make("thread:login-on-box");
    const back = ThreadId.make("thread:login-back");
    const left = ThreadId.make("thread:elsewhere");
    const departedTo = (threadId: ThreadId) =>
      ({
        state: "departed",
        handoffId: threadId,
        environmentId: box,
        label: "Box",
        threadId,
      }) as const;
    yield* project.setHome(homeId);
    yield* project.addThread(ThreadId.make("thread:old"), { handoff: departedTo(onBox) });
    yield* project.addThread(left, { handoff: departedTo(ThreadId.make("thread:still-there")) });
    const list = project.threads.getShellSnapshot({ location: "active" });
    const snapshot = list.pipe(
      Effect.map(
        ({ threads }) =>
          ({
            snapshotSequence: 1,
            projects: [],
            threads,
          }) as unknown as OrchestrationV2ShellSnapshot,
      ),
    );
    const arrives = project
      .addThread(back, { movedFrom: { environmentId: box, threadId: onBox } })
      .pipe(
        Effect.andThen(project.threads.getThreadShell(back)),
        Effect.map((thread): OrchestrationV2ShellStreamItem => ({
          kind: "thread.updated",
          sequence: 2,
          location: "active",
          thread: thread!,
        })),
      );
    const shown = yield* Stream.fromEffect(snapshot).pipe(
      Stream.map((first): OrchestrationV2ShellStreamItem => ({
        kind: "snapshot",
        snapshot: first,
      })),
      Stream.concat(Stream.fromEffect(arrives)),
      presentShellStream(snapshot),
      Stream.runCollect,
      forSession(project.phone),
    );
    const lists = shown.flatMap((item) =>
      item.kind === "snapshot" ? [item.snapshot.threads.map(({ id }) => id).sort()] : [],
    );
    expect(lists).toEqual([
      [left, homeId, login, "thread:old"].sort(),
      // One that still is on the other machine stays, and opening it leads there.
      [left, homeId, login, back].sort(),
    ]);
    const rows = (yield* list.pipe(Effect.flatMap(presentThreads), forSession(project.phone)))
      .threads;
    expect(rows.find(({ id }) => id === back)?.lineage).toEqual(runBy);
    expect(rows.some(({ id }) => id === "thread:old")).toBe(false);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("what went to another machine with its project is not in the list a second time", () =>
  Effect.gen(function* () {
    const project = yield* makeProject;
    const box = EnvironmentId.make("environment:box");
    const mainThere = ThreadId.make("thread:home-on-box");
    const departedTo = (threadId: string, environmentId = box) =>
      ({
        state: "departed",
        handoffId: threadId,
        environmentId,
        label: "Box",
        threadId: ThreadId.make(threadId),
      }) as const;
    const formerHome = ThreadId.make("thread:former-home");
    const went = ThreadId.make("thread:went");
    const third = ThreadId.make("thread:on-a-third");
    yield* project.addThread(formerHome, { handoff: departedTo(mainThere) });
    yield* project.addThread(went, { handoff: departedTo("thread:went-there") });
    yield* project.addThread(third, {
      handoff: departedTo("thread:third", EnvironmentId.make("environment:third")),
    });
    yield* project.runElsewhere({
      environmentId: box,
      projectId: ProjectId.make("project:hub-on-box"),
      label: "Box",
      homeThreadId: mainThere,
    });
    const { threads } = yield* project.threads
      .getShellSnapshot({ location: "active" })
      .pipe(Effect.flatMap(presentThreads), forSession(project.phone));
    const listed = threads.filter(({ lineage }) => lineage.relationshipToParent === null);
    // The main thread's copy leads there. What stayed here, or went elsewhere, has its own row.
    expect(listed.map(({ id }) => id).sort()).toEqual([formerHome, homeId, login, third].sort());
    expect(threads).toHaveLength(5);
  }).pipe(Effect.scoped, provideServer),
);

it.effect("a phone resumes its own list only while threads are shown as they were", () =>
  Effect.gen(function* () {
    const project = yield* makeProject;
    const log = {
      eventLogId: "run-1",
      holdsCursor: ({ eventLogId }) => eventLogId === undefined || eventLogId === "run-1",
    } as OrchestrationEventStore.OrchestrationEventStore["Service"];
    const logFor = (session: AuthSessionId) => phoneEvents(log).pipe(forSession(session));
    const resumes = (session: AuthSessionId, eventLogId: string | undefined) =>
      logFor(session).pipe(Effect.map((events) => events.holdsCursor({ sequence: 0, eventLogId })));
    const before = (yield* logFor(project.phone)).eventLogId;
    expect(yield* resumes(project.phone, before)).toBe(true);
    // From a server that did not group a project's threads, or from before this one did.
    expect(yield* resumes(project.phone, log.eventLogId)).toBe(false);
    expect(yield* resumes(project.phone, undefined)).toBe(false);

    yield* project.setHome(homeId);
    expect(yield* resumes(project.phone, before)).toBe(false);
    const now = (yield* logFor(project.phone)).eventLogId;
    yield* project.work(login, "running");
    expect(yield* resumes(project.phone, now)).toBe(true);
    // Every other client keeps the log it knows.
    expect((yield* logFor(project.desktop)).eventLogId).toBe(log.eventLogId);
    expect(yield* resumes(project.desktop, log.eventLogId)).toBe(true);
  }).pipe(Effect.scoped, provideServer),
);
