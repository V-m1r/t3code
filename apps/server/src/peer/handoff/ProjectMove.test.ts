import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProjectMoveRecord, ProjectMoveStartInput } from "@t3tools/contracts/projectMove";
import { buildProjectInstructions } from "@t3tools/provider-core/server/projectInstructions";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import * as AgentSourceControlEnvironment from "../../sourceControl/AgentSourceControlEnvironment.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import { PeerTransportFailure } from "../PeerMcpClient.ts";
import {
  git,
  linkBoth,
  type Machine,
  makeMachine,
  type MachineOptions,
  modelSelection,
  moveEnded,
  send,
  until,
} from "./ProjectMove.testkit.ts";

const layerHost = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

const HOME = ThreadId.make("thread:home");
const JOINED = ProjectId.make("project:joined");

/** A bare "GitHub" repository, known by its forge address on both machines. */
const makeOrigin = Effect.fnUntraced(function* (root: string, owner: string, name: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const origin = path.join(root, "github", `${name}.git`);
  const seed = path.join(root, "seed", name);
  yield* fileSystem.makeDirectory(seed, { recursive: true });
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), `export const name = "${name}";\n`);
  yield* fileSystem.writeFileString(path.join(seed, ".gitignore"), ".env\nnode_modules\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  return { name, origin, forge: `https://github.com/${owner}/${name}.git` };
});

/** A machine's clone of it. */
const cloneTo = Effect.fnUntraced(function* (
  machine: string,
  { name, origin, forge }: Effect.Success<ReturnType<typeof makeOrigin>>,
) {
  const path = yield* Path.Path;
  const clone = path.join(machine, "code", name);
  yield* git(path.dirname(path.dirname(machine)), ["clone", "--quiet", origin, clone]);
  yield* git(clone, ["remote", "set-url", "origin", forge]);
  return clone;
});

/**
 * Git finds "GitHub" in the test's own folder, for the clones the move makes too. Each test has an
 * owner of its own, so they can share the one file git reads.
 */
const useLocalForge = Effect.fnUntraced(function* (root: string, owner: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  forge.set(owner, path.join(root, "github"));
  const file = path.join(NodeOS.tmpdir(), `t3-project-move-${process.pid}.gitconfig`);
  yield* fileSystem.writeFileString(
    file,
    [
      "[user]\n\tname = Test\n\temail = test@example.com",
      ...[...forge].map(
        ([name, folder]) => `[url "${folder}/"]\n\tinsteadOf = https://github.com/${name}/`,
      ),
    ].join("\n"),
  );
  // The test bootstrap points this at nothing. Git reads it in every process a test starts.
  process.env.GIT_CONFIG_GLOBAL = file;
});
const forge = new Map<string, string>();

const registerRepository = (machine: Machine, name: string, workspaceRoot: string) =>
  machine.now().projects.create({
    commandId: CommandId.make(`command:project:${name}`),
    projectId: ProjectId.make(`project:${name}`),
    title: name,
    workspaceRoot,
  });

/** Leaves a running turn waiting on the user, as an agent's question tool does. */
const askQuestion = Effect.fnUntraced(function* (
  machine: Machine,
  threadId: ThreadId,
  question: string,
  labels: ReadonlyArray<string>,
) {
  const sink = Context.get(machine.now().context, EventSink.EventSinkV2);
  const { runs, thread } = yield* machine.now().orchestrator.getThreadProjection(threadId);
  const run = runs.find((entry) => entry.status === "running")!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:question:${threadId}`),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`turn-item:question:${threadId}`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 900,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId: RuntimeRequestId.make(`request:question:${threadId}`),
          questions: [
            {
              id: "color",
              header: "Color",
              question,
              options: labels.map((label) => ({ label, description: label })),
            },
          ],
        },
      },
    ],
  });
});

/** Everything about a checkout that a move must leave as it was. */
const stateOf = (checkout: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = (yield* fileSystem.readDirectory(checkout, { recursive: true }))
      .filter((name) => !name.startsWith(".git/") && name !== ".git")
      .toSorted();
    const files: Record<string, string> = {};
    for (const name of names) {
      const target = path.join(checkout, name);
      if ((yield* fileSystem.stat(target)).type === "File")
        files[name] = yield* fileSystem.readFileString(target);
    }
    return {
      files,
      status: yield* git(checkout, ["status", "--porcelain=v2", "--branch"]),
      staged: yield* git(checkout, ["diff", "--cached"]),
      stashes: yield* git(checkout, ["stash", "list"]),
    };
  });

/** Two linked machines with clones of `web` and `api`, and the joined project on the laptop. */
const setUp = Effect.fnUntraced(function* (
  options: {
    readonly laptop?: Partial<MachineOptions>;
    readonly box?: Partial<MachineOptions>;
    /** Leaves `api` for the move to clone. */
    readonly boxHasApi?: boolean;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-project-move-" }),
  );
  const owner = `acme-${path.basename(root).toLowerCase()}`;
  yield* useLocalForge(root, owner);
  const web = yield* makeOrigin(root, owner, "web");
  const api = yield* makeOrigin(root, owner, "api");
  const laptopRoot = path.join(root, "laptop");
  const boxRoot = path.join(root, "box");
  yield* fileSystem.makeDirectory(laptopRoot);
  yield* fileSystem.makeDirectory(boxRoot);
  const laptop = yield* makeMachine({
    id: "environment-laptop",
    label: "MacBook",
    root: laptopRoot,
    ...options.laptop,
  });
  const box = yield* makeMachine({
    id: "environment-box",
    label: "Linux box",
    root: boxRoot,
    ...options.box,
  });
  yield* linkBoth(laptop, box);
  const clones = {
    laptopWeb: yield* cloneTo(laptopRoot, web),
    laptopApi: yield* cloneTo(laptopRoot, api),
    boxWeb: yield* cloneTo(boxRoot, web),
    boxApi: yield* cloneTo(boxRoot, api),
  };
  yield* registerRepository(laptop, "web", clones.laptopWeb);
  yield* registerRepository(laptop, "api", clones.laptopApi);
  yield* registerRepository(box, "web", clones.boxWeb);
  if (options.boxHasApi !== false) yield* registerRepository(box, "api", clones.boxApi);
  const folder = path.join(laptopRoot, "Joined");
  yield* laptop.now().projects.create({
    commandId: CommandId.make("command:project:joined"),
    projectId: JOINED,
    title: "Acme",
    workspaceRoot: folder,
    createWorkspaceRootIfMissing: true,
    trackedFolders: [
      { path: clones.laptopWeb, name: "web" },
      { path: clones.laptopApi, name: "api" },
    ],
  });
  yield* laptop.now().orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:create:home"),
    threadId: HOME,
    projectId: JOINED,
    title: "Acme",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  yield* laptop.now().projects.update({
    commandId: CommandId.make("command:home"),
    projectId: JOINED,
    homeThreadId: HOME,
  });
  yield* send(laptop, HOME, "hello", "HELLO_HUB");
  yield* idle(laptop, HOME);
  return { root, folder, laptop, box, clones };
});

const BLOCKING = ["queued", "starting", "running", "waiting", "preparing"];
const idle = (machine: Machine, id: ThreadId) =>
  until(
    machine,
    id,
    ({ runs }) => runs.length > 0 && runs.every((run) => !BLOCKING.includes(run.status)),
  );

/** A thread in a worktree of its own, with a turn behind it. */
const launch = Effect.fnUntraced(function* (
  machine: Machine,
  input: {
    readonly key: string;
    readonly project?: ProjectId;
    readonly branch?: string;
    readonly text?: string;
    readonly repositories?: ReadonlyArray<string>;
  },
) {
  const threadId = ThreadId.make(`thread:${input.key}`);
  yield* machine.now().launch.launch({
    commandId: CommandId.make(`command:launch:${input.key}`),
    threadId,
    projectId: input.project ?? JOINED,
    title: input.key,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy:
      input.branch === undefined
        ? { type: "root" }
        : {
            type: "worktree",
            baseRef: "main" as never,
            branch: input.branch as never,
            ...(input.repositories === undefined
              ? {}
              : { repositories: input.repositories.map((name) => ({ path: name })) }),
          },
    createdBy: "user",
    creationSource: "web",
  });
  yield* send(machine, threadId, input.key, input.text ?? `WORK_${input.key}`);
  return threadId;
});

/** What an agent left running after its turn: a command, or work the thread waits for. */
const leaveRunning = Effect.fnUntraced(function* (
  machine: Machine,
  threadId: ThreadId,
  title: string,
  awaited: boolean,
) {
  const sink = Context.get(machine.now().context, EventSink.EventSinkV2);
  const { runs, thread } = yield* machine.now().orchestrator.getThreadProjection(threadId);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  const item = {
    id: TurnItemId.make(`turn-item:background:${threadId}`),
    threadId,
    runId: run.id,
    nodeId: run.rootNodeId,
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 900,
    status: "running" as const,
    title,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:background:${threadId}`),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: awaited
          ? { ...item, type: "dynamic_tool", toolName: "count", input: {} }
          : { ...item, type: "command_execution", input: "npm run dev" },
      },
    ],
  });
});

/** Where a thread's checkout of a repository is, from its task folder. */
const checkoutOf = Effect.fnUntraced(function* (
  machine: Machine,
  threadId: ThreadId,
  name: string,
) {
  const work = yield* machine.now().handoff.projectWork(threadId);
  const found = work.find((entry) => entry.name === name);
  if (found === undefined) return yield* Effect.die(`${threadId} has no checkout of ${name}`);
  return found.cwd;
});

/** The card the main thread's agent leaves when it is asked to move the project. */
const askToMove = Effect.fnUntraced(function* (
  machine: Machine,
  home: ThreadId,
  to: Machine,
  {
    continuationPrompt,
    ...extra
  }: {
    readonly continuationPrompt?: string;
    readonly threadIds?: ReadonlyArray<ThreadId>;
    readonly stay?: ReadonlyArray<{ readonly threadId: ThreadId; readonly reason: string }>;
  } = {},
) {
  const { orchestrator } = machine.now();
  const run = (yield* orchestrator.getThreadProjection(home)).runs.at(-1)!;
  const turnItemId = TurnItemId.make(`turn-item:ask:${home}:${run.ordinal}`);
  yield* orchestrator.dispatch({
    type: "handoff_request.record",
    commandId: CommandId.make(`command:ask:${home}:${run.ordinal}`),
    threadId: home,
    runId: run.id,
    nodeId: run.rootNodeId!,
    turnItemId,
    environmentId: to.now().descriptor.environmentId,
    label: to.label,
    handoffStatus: "pending",
    ...(continuationPrompt === undefined ? {} : { continuationPrompt }),
    move: extra,
  });
  return turnItemId;
});

/** Asks for a move on a card and accepts it, as the user's one button does. */
const startMove = Effect.fnUntraced(function* (
  from: Machine,
  home: ThreadId,
  to: Machine,
  moveId: string,
  {
    continuationPrompt,
    threadIds,
    stay,
    ...options
  }: Parameters<typeof askToMove>[3] & Pick<ProjectMoveStartInput, "whenBusy" | "leaveFiles"> = {},
) {
  const turnItemId = yield* askToMove(from, home, to, {
    ...(continuationPrompt === undefined ? {} : { continuationPrompt }),
    ...(threadIds === undefined ? {} : { threadIds }),
    ...(stay === undefined ? {} : { stay }),
  });
  return yield* from.now().moves.start({
    threadId: home,
    environmentId: to.now().descriptor.environmentId,
    moveId,
    turnItemId,
    ...(threadIds === undefined ? {} : { threadIds }),
    ...options,
  });
});

/** The threads that went on from `source` on this machine: one, or a move made two of it. */
const arrivals = (machine: Machine, source: ThreadId) =>
  machine
    .now()
    .orchestrator.getShellSnapshot()
    .pipe(
      Effect.map(({ threads, archivedThreads }) =>
        [...threads, ...archivedThreads].filter((thread) => thread.movedFrom?.threadId === source),
      ),
    );

const stateOn = (machine: Machine, threadId: ThreadId) =>
  machine
    .now()
    .orchestrator.getThreadProjection(threadId)
    .pipe(Effect.map(({ thread }) => thread.handoff?.state));

/** Each thread of a move with how it went: `moved`, or why it stays. */
const outcomes = (move: ProjectMoveRecord) =>
  Object.fromEntries(move.threads.map(({ title, state, reason }) => [title, reason ?? state]));

const projectOn = (machine: Machine, project: ProjectId) =>
  machine
    .now()
    .projects.getById(project)
    .pipe(Effect.map((found) => Option.getOrThrow(found)));

/** What a thread's agent is told about the project with its next turn. */
const roleOf = Effect.fnUntraced(function* (machine: Machine, threadId: ThreadId) {
  const { context, orchestrator } = machine.now();
  const { thread } = yield* orchestrator.getThreadProjection(threadId);
  const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2.pipe(
    Effect.flatMap((policy) => policy.resolve({ thread, modelSelection })),
    Effect.provide(
      RuntimePolicy.layerFromProjectStore.pipe(
        Layer.provide(AgentSourceControlEnvironment.layerNone),
        Layer.provide(WorkspaceFolders.layer),
        Layer.fresh,
      ),
    ),
    Effect.provideContext(context),
  );
  return buildProjectInstructions(runtimePolicy).join("\n");
});

it.live("only the main thread that arrived acts as the hub, and knows the other machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptop, box } = yield* setUp();
      const hub = 'You are the hub of the project "Acme"';
      const former = 'You are not the hub of the project "Acme" now';
      const others = (text: string) => [...text.matchAll(/This project is also on "([^"]+)"/g)];
      expect(yield* roleOf(laptop, HOME)).toContain(hub);
      expect(others(yield* roleOf(laptop, HOME))).toEqual([]);

      yield* startMove(laptop, HOME, box, "move");
      const there = yield* moveEnded(laptop, HOME, "move", "finished");
      const boxHome = there.threads[0]!.movedThreadId!;
      const left = yield* roleOf(laptop, HOME);
      expect(left).toContain(former);
      expect(others(left)).toEqual([]);
      const arrived = yield* roleOf(box, boxHome);
      expect(arrived).toContain(hub);
      expect(others(arrived).map(([, name]) => name)).toEqual(["MacBook"]);
      expect(arrived).toContain(`environmentId environment-laptop, projectId ${JOINED}`);

      yield* send(box, boxHome, "hand-back", "HAND_IT_BACK");
      yield* idle(box, boxHome);
      yield* startMove(box, boxHome, laptop, "back");
      const back = yield* moveEnded(box, boxHome, "back", "finished");
      const copy = (yield* projectOn(laptop, JOINED)).copies![0]!;
      expect(yield* roleOf(box, boxHome)).toContain(former);
      const returned = yield* roleOf(laptop, back.threads[0]!.movedThreadId!);
      expect(returned).toContain(hub);
      expect(others(returned).map(([, name]) => name)).toEqual(["Linux box"]);
      expect(returned).toContain(`environmentId environment-box, projectId ${copy.projectId}`);
      // The one it once was here stays what it is: the past.
      expect(yield* roleOf(laptop, HOME)).toContain(former);
    }),
  ).pipe(Effect.provide(layerHost)),
);

it.live("a project goes to the other machine and back with its work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { laptop, box, clones, folder } = yield* setUp({ boxHasApi: false });
      yield* fileSystem.writeFileString(path.join(folder, "notes.md"), "# from the laptop\n");
      yield* fileSystem.writeFileString(path.join(folder, ".env"), "SECRET=1\n");

      // One thread with work in both repositories, staged and unstaged kept apart.
      const login = yield* launch(laptop, { key: "login", branch: "fix/login" });
      yield* idle(laptop, login);
      const laptopWeb = yield* checkoutOf(laptop, login, "web");
      const laptopApi = yield* checkoutOf(laptop, login, "api");
      yield* fileSystem.writeFileString(path.join(laptopWeb, "app.ts"), "committed\n");
      yield* git(laptopWeb, ["commit", "--quiet", "-am", "unpushed"]);
      yield* fileSystem.writeFileString(path.join(laptopWeb, "app.ts"), "staged\n");
      yield* git(laptopWeb, ["add", "app.ts"]);
      yield* fileSystem.writeFileString(path.join(laptopWeb, "app.ts"), "unstaged\n");
      yield* fileSystem.writeFileString(path.join(laptopApi, "new.ts"), "untracked\n");

      // One that is working, and has a message waiting.
      yield* Ref.set(laptop.held, new Set(["LONG_JOB"]));
      const busy = yield* launch(laptop, {
        key: "busy",
        branch: "feat/busy",
        text: "LONG_JOB please",
        repositories: ["web"],
      });
      yield* until(laptop, busy, ({ runs }) => runs.some((run) => run.status === "running"));
      yield* send(laptop, busy, "busy-2", "AND_THEN_THIS");
      const before = {
        web: yield* stateOf(clones.laptopWeb),
        api: yield* stateOf(clones.laptopApi),
        boxWeb: yield* stateOf(clones.boxWeb),
      };

      const turnItemId = yield* askToMove(laptop, HOME, box);
      const planned = yield* laptop.now().moves.plan({
        threadId: HOME,
        environmentId: box.now().descriptor.environmentId,
        turnItemId,
      });
      expect(planned.destinationProblem).toBeNull();
      expect(planned.threads.map(({ title, working, stays }) => [title, working, stays])).toEqual([
        ["Acme", false, null],
        ["busy", true, null],
        ["login", false, null],
      ]);
      expect(planned.files).toMatchObject({ count: 1, skipped: 1, tooLarge: false });
      expect(planned.destination?.repositories.map(({ name, state }) => [name, state])).toEqual([
        ["web", "ready"],
        ["api", "clone"],
      ]);

      yield* laptop.now().moves.start({
        threadId: HOME,
        environmentId: box.now().descriptor.environmentId,
        moveId: "there",
        turnItemId,
      });
      const there = yield* moveEnded(laptop, HOME, "there");
      expect(there.detail).toBeUndefined();
      expect(there.state).toBe("finished");
      expect(outcomes(there)).toEqual({ Acme: "moved", busy: "moved", login: "moved" });

      // One main thread, on the box.
      const onLaptop = yield* projectOn(laptop, JOINED);
      expect(onLaptop.homeThreadId ?? null).toBeNull();
      const copy = onLaptop.copies![0]!;
      const onBox = yield* projectOn(box, copy.projectId);
      expect(onBox.homeThreadId).toBe(copy.homeThreadId);
      expect(onBox.copies).toMatchObject([{ projectId: JOINED, homeThreadId: null }]);
      expect(onBox.title).toBe("Acme");
      expect(yield* fileSystem.readFileString(path.join(onBox.workspaceRoot, "notes.md"))).toBe(
        "# from the laptop\n",
      );
      expect(yield* fileSystem.exists(path.join(onBox.workspaceRoot, ".env"))).toBe(false);

      // The work, as it was.
      const movedLogin = there.threads.find(({ title }) => title === "login")!.movedThreadId!;
      const boxWeb = yield* checkoutOf(box, movedLogin, "web");
      const boxApi = yield* checkoutOf(box, movedLogin, "api");
      expect((yield* git(boxWeb, ["branch", "--show-current"])).trim()).toBe("fix/login");
      expect(yield* git(boxWeb, ["show", ":app.ts"])).toBe("staged\n");
      expect(yield* fileSystem.readFileString(path.join(boxWeb, "app.ts"))).toBe("unstaged\n");
      expect(yield* git(boxWeb, ["show", "HEAD:app.ts"])).toBe("committed\n");
      expect(yield* git(boxApi, ["status", "--porcelain"])).toBe("?? new.ts\n");

      // The stopped one carries on with what it was asked, and what was waiting.
      const movedBusy = there.threads.find(({ title }) => title === "busy")!.movedThreadId!;
      yield* idle(box, movedBusy);
      const heard = (yield* Ref.get(box.now().captured)).find(
        ({ threadId }) => threadId === movedBusy,
      )!.text;
      expect(heard).toContain("Your turn was stopped for the move");
      expect(heard).toContain("1. AND_THEN_THIS");
      // The idle one started no turn of its own.
      expect((yield* box.now().orchestrator.getThreadProjection(movedLogin)).runs).toEqual([]);

      expect(yield* stateOf(clones.laptopWeb)).toEqual(before.web);
      expect(yield* stateOf(clones.laptopApi)).toEqual(before.api);
      expect(yield* stateOf(clones.boxWeb)).toEqual(before.boxWeb);

      // More work there, then home again.
      yield* fileSystem.writeFileString(path.join(boxWeb, "app.ts"), "from the box\n");
      yield* git(boxWeb, ["commit", "--quiet", "-am", "on the box"]);
      const boxHome = onBox.homeThreadId!;
      yield* idle(box, boxHome);
      const oldWeb = yield* stateOf(laptopWeb);
      const back = yield* askToMove(box, boxHome, laptop);
      yield* box.now().moves.start({
        threadId: boxHome,
        environmentId: laptop.now().descriptor.environmentId,
        moveId: "back",
        turnItemId: back,
      });
      const returned = yield* moveEnded(box, boxHome, "back");
      expect(outcomes(returned)).toEqual({
        Acme: "moved",
        busy: "moved",
        login: "moved",
      });
      const again = yield* projectOn(laptop, JOINED);
      expect(again.homeThreadId).toBe(returned.threads[0]!.movedThreadId);
      expect(again.copies).toMatchObject([{ projectId: copy.projectId, homeThreadId: null }]);
      expect((yield* projectOn(box, copy.projectId)).homeThreadId ?? null).toBeNull();

      const cameBack = returned.threads.find(({ title }) => title === "login")!.movedThreadId!;
      const newWeb = yield* checkoutOf(laptop, cameBack, "web");
      expect(newWeb).not.toBe(laptopWeb);
      expect((yield* git(newWeb, ["branch", "--show-current"])).trim()).toBe("fix/login");
      expect(yield* fileSystem.readFileString(path.join(newWeb, "app.ts"))).toBe("from the box\n");
      expect(
        yield* git(yield* checkoutOf(laptop, cameBack, "api"), ["status", "--porcelain"]),
      ).toBe("?? new.ts\n");
      // The first copy let go of its branch, and nothing else about it changed.
      const kept = yield* stateOf(laptopWeb);
      expect(kept.files).toEqual(oldWeb.files);
      expect(kept.staged).toEqual(oldWeb.staged);
      expect((yield* git(laptopWeb, ["branch", "--show-current"])).trim()).toBe("");
      expect(yield* stateOf(clones.laptopWeb)).toEqual(before.web);
      expect(yield* stateOf(clones.laptopApi)).toEqual(before.api);
      expect(yield* stateOf(clones.boxWeb)).toEqual(before.boxWeb);
    }),
  ).pipe(Effect.provide(layerHost)),
);

/** An idle thread with unpushed work, and a working one with a message waiting. */
const addWork = Effect.fnUntraced(function* (laptop: Machine) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const login = yield* launch(laptop, { key: "login", branch: "fix/login" });
  yield* idle(laptop, login);
  const web = yield* checkoutOf(laptop, login, "web");
  yield* fileSystem.writeFileString(path.join(web, "app.ts"), "changed\n");
  yield* Ref.set(laptop.held, new Set(["LONG_JOB"]));
  const busy = yield* launch(laptop, {
    key: "busy",
    branch: "feat/busy",
    text: "LONG_JOB please",
    repositories: ["api"],
  });
  yield* until(laptop, busy, ({ runs }) => runs.some((run) => run.status === "running"));
  yield* send(laptop, busy, "busy-2", "AND_THEN_THIS");
  yield* until(laptop, busy, ({ runs }) => runs.some((run) => run.status === "queued"));
  return { login, busy, web };
});

const isNotice = (input: unknown) => (input as { notice?: unknown }).notice !== undefined;

describe.concurrent("a move whose machine stops half way", () => {
  it.live.each([
    // The first one is the check before the move starts.
    { tool: "t3_project_receive", nth: 2, when: "before" },
    { tool: "t3_project_receive", nth: 2, when: "after" },
    { tool: "t3_attachment_prepare_upload", nth: 1, when: "after" },
    { tool: "t3_thread_import", nth: 1, when: "before" },
    { tool: "t3_thread_import", nth: 1, when: "after" },
    { tool: "t3_thread_import", nth: 2, when: "before" },
    { tool: "t3_thread_import", nth: 2, when: "after" },
    { tool: "t3_thread_import", nth: 3, when: "after" },
    { tool: "notice", nth: 1, when: "before" },
    { tool: "notice", nth: 1, when: "after" },
  ])("goes on after a restart, $when call $nth of $tool", ({ tool, nth, when }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const armed = yield* Ref.make(false);
        const calls = yield* Ref.make(0);
        const killed = yield* Deferred.make<void>();
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (name, call, input) =>
              Effect.gen(function* () {
                const matches =
                  tool === "notice"
                    ? name === "t3_project_report" && isNotice(input)
                    : name === tool;
                if (!matches || !(yield* Ref.get(armed))) return yield* call;
                if ((yield* Ref.updateAndGet(calls, (count) => count + 1)) !== nth)
                  return yield* call;
                yield* Ref.set(armed, false);
                if (when === "after") yield* call;
                yield* Deferred.succeed(killed, undefined);
                // The machine is gone: whoever asked never hears.
                return yield* Effect.never;
              }),
          },
        });
        const { login, busy } = yield* addWork(laptop);
        yield* Ref.set(armed, true);
        yield* startMove(laptop, HOME, box, "move");
        yield* Deferred.await(killed);
        yield* laptop.stop;
        yield* laptop.start;

        const ended = yield* moveEnded(laptop, HOME, "move");
        expect(ended.state).toBe("finished");
        expect(outcomes(ended)).toEqual({ Acme: "moved", login: "moved", busy: "moved" });
        for (const thread of [HOME, login, busy]) {
          expect(yield* stateOn(laptop, thread)).toBe("departed");
          expect(yield* arrivals(box, thread)).toHaveLength(1);
        }
        const left = yield* projectOn(laptop, JOINED);
        expect(left.homeThreadId ?? null).toBeNull();
        const there = yield* projectOn(box, left.copies![0]!.projectId);
        const home = there.homeThreadId!;
        expect(home).toBe(left.copies![0]!.homeThreadId);
        const told = yield* until(box, home, ({ messages }) =>
          messages.some((message) => message.notification?.summary === "Moved to Linux box"),
        );
        expect(
          told.messages.filter((message) => message.notification?.summary === "Moved to Linux box"),
        ).toHaveLength(1);
        const [carriesOn] = yield* arrivals(box, busy);
        const heard = yield* idle(box, carriesOn!.id);
        const asked = heard.messages.filter((message) => message.text.includes("AND_THEN_THIS"));
        expect(asked).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerHost)),
  );
});

const lost = PeerTransportFailure.from({ kind: "sessionNotStarted" });
const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "thread_not_found", message });

/** Nothing stopped, nothing moved: each thread is live where it was, and still working. */
const untouched = Effect.fnUntraced(function* (
  laptop: Machine,
  box: Machine,
  { login, busy }: { readonly login: ThreadId; readonly busy: ThreadId },
) {
  expect((yield* projectOn(laptop, JOINED)).homeThreadId).toBe(HOME);
  for (const thread of [HOME, login, busy]) {
    expect(["departing", "departed"]).not.toContain(yield* stateOn(laptop, thread));
    expect(yield* arrivals(box, thread)).toEqual([]);
  }
  const working = yield* laptop.now().orchestrator.getThreadProjection(busy);
  expect(working.runs.map(({ status }) => status)).toEqual(["running", "queued"]);
});

const problemOf = <A, E extends Error>(refused: Effect.Effect<A, E>) =>
  Effect.flip(refused).pipe(Effect.map((error) => error.message));

describe.concurrent("a move that cannot start", () => {
  it.live.each([
    {
      what: "too little space",
      box: { freeBytes: 1024 ** 3 },
      problem: /^Linux box has 1\.0 GB free\. The move needs about .* and leaves 5 GB free\./,
    },
    { what: "no agent", box: { provider: null }, problem: /^Codex is not set up on Linux box\.$/ },
    {
      what: "an agent that is signed out",
      box: { provider: { auth: { status: "unauthenticated" as const } } },
      problem: /^Codex is not signed in on Linux box\.$/,
    },
  ])("leaves everything running with $what there", ({ box: options, problem }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp({ box: options });
        const work = yield* addWork(laptop);
        expect(yield* problemOf(startMove(laptop, HOME, box, "move"))).toMatch(problem);
        yield* untouched(laptop, box, work);
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("fails in plain words when a repository cannot be cloned, and works on another try", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptop, box } = yield* setUp({ boxHasApi: false });
        const work = yield* addWork(laptop);
        const origin = path.join(root, "github", "api.git");
        yield* fileSystem.rename(origin, `${origin}.away`);
        yield* startMove(laptop, HOME, box, "move");
        const failed = yield* moveEnded(laptop, HOME, "move");
        expect(failed.state).toBe("failed");
        expect(failed.detail).toMatch(/^api could not be cloned on Linux box: /);
        yield* untouched(laptop, box, work);
        const told = yield* until(laptop, HOME, ({ messages }) =>
          messages.some((message) => message.notification?.outcome === "failed"),
        );
        expect(
          told.messages.find((message) => message.notification?.outcome === "failed")?.text,
        ).toContain("nothing moved: api could not be cloned");

        yield* fileSystem.rename(`${origin}.away`, origin);
        yield* laptop.now().moves.retry({ threadId: HOME, moveId: "move" });
        const ended = yield* moveEnded(laptop, HOME, "move", "finished");
        expect(outcomes(ended)).toEqual({ Acme: "moved", login: "moved", busy: "moved" });
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("refuses a second move, and a project that has a main thread there already", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hold = yield* Deferred.make<void>();
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (name, call) =>
              name === "t3_thread_import" ? Effect.andThen(Deferred.await(hold), call) : call,
          },
        });
        yield* startMove(laptop, HOME, box, "one");
        expect(
          yield* problemOf(
            laptop.now().moves.start({
              threadId: HOME,
              environmentId: box.now().descriptor.environmentId,
              moveId: "two",
            }),
          ),
        ).toBe("Acme is still moving.");
        yield* Deferred.succeed(hold, undefined);
        expect((yield* moveEnded(laptop, HOME, "one")).state).toBe("finished");
        // Now the main thread is there, so none can start here.
        const other = yield* launch(laptop, { key: "other" });
        yield* idle(laptop, other);
        expect(
          yield* problemOf(
            laptop.now().projects.update({
              commandId: CommandId.make("command:second-home"),
              projectId: JOINED,
              homeThreadId: other,
            }),
          ),
        ).toBe("This project's main thread is on Linux box.");
        expect(
          yield* problemOf(
            laptop.now().handoff.start({
              threadId: (yield* projectOn(laptop, JOINED)).copies![0]!.homeThreadId!,
              environmentId: box.now().descriptor.environmentId,
            }),
          ),
        ).toBe("The thread was not found.");
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("stops when the user says so before the main thread left, and nothing changed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (name, call) =>
              name === "t3_project_receive"
                ? call.pipe(
                    Effect.map((there) => ({
                      ...(there as object),
                      repositories: (
                        there as { repositories: ReadonlyArray<object> }
                      ).repositories.map((repository) => ({ ...repository, state: "cloning" })),
                    })),
                  )
                : call,
          },
        });
        const work = yield* addWork(laptop);
        yield* startMove(laptop, HOME, box, "move");
        yield* laptop.now().moves.cancel({ threadId: HOME, moveId: "move" });
        expect((yield* moveEnded(laptop, HOME, "move")).state).toBe("cancelled");
        yield* untouched(laptop, box, work);
      }),
    ).pipe(Effect.provide(layerHost)),
  );
});

describe.concurrent("a thread that does not make it", () => {
  it.live("is confirmed after its reply was lost, and takes no turns until then", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const drops = yield* Ref.make(3);
        const fenced = yield* Deferred.make<void>();
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (name, call) =>
              name !== "t3_thread_import"
                ? call
                : Effect.tap(Effect.result(call), () => Effect.void).pipe(
                    Effect.flatMap((result) =>
                      Ref.getAndUpdate(drops, (left) => left - 1).pipe(
                        Effect.flatMap((left) =>
                          left > 0
                            ? Deferred.succeed(fenced, undefined).pipe(
                                Effect.andThen(Effect.fail(lost)),
                              )
                            : Effect.fromResult(result),
                        ),
                      ),
                    ),
                  ),
          },
        });
        yield* startMove(laptop, HOME, box, "move");
        yield* Deferred.await(fenced);
        // It may be live over there already, so it must not be here too.
        expect(yield* stateOn(laptop, HOME)).toBe("departing");
        expect(yield* problemOf(send(laptop, HOME, "too-early", "hello"))).toContain("Linux box");
        expect((yield* moveEnded(laptop, HOME, "move")).state).toBe("finished");
        expect(yield* arrivals(box, HOME)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("leaves the main thread live here when the other machine never took it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (name, call) =>
              name === "t3_thread_import" ? Effect.fail(refusal("The disk is full.")) : call,
          },
        });
        const work = yield* addWork(laptop);
        yield* startMove(laptop, HOME, box, "move");
        const failed = yield* moveEnded(laptop, HOME, "move");
        expect([failed.state, failed.detail]).toEqual(["failed", "The disk is full."]);
        yield* untouched(laptop, box, work);
        yield* send(laptop, HOME, "after", "STILL_THERE");
        const after = yield* until(laptop, HOME, ({ runs }) =>
          runs.every((run) => !BLOCKING.includes(run.status)),
        );
        expect(after.messages.some((message) => message.text === "STILL_THERE")).toBe(true);
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("goes on by itself with its waiting messages when a stopped one has to stay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (name, call, input) =>
              name === "t3_thread_import" && (input as { title: string }).title === "busy"
                ? Effect.fail(refusal("Its branch is protected there."))
                : call,
          },
        });
        const { busy, login } = yield* addWork(laptop);
        yield* send(laptop, busy, "busy-3", "AND_THEN_THAT");
        yield* startMove(laptop, HOME, box, "move");
        const ended = yield* moveEnded(laptop, HOME, "move");
        expect(outcomes(ended)).toEqual({
          Acme: "moved",
          login: "moved",
          busy: "Its branch is protected there.",
        });
        expect(yield* arrivals(box, login)).toHaveLength(1);
        expect(yield* arrivals(box, busy)).toEqual([]);
        const goesOn = yield* until(
          laptop,
          busy,
          ({ messages }) =>
            messages.filter((message) => message.text === "AND_THEN_THAT").length === 2,
        );
        // In the order of their turns: the projection lists one that waits after those that started.
        const turnOf = new Map(goesOn.runs.map((run) => [run.id, run.ordinal]));
        const heard = goesOn.messages
          .flatMap(({ role, runId, text }) =>
            role === "user" && runId !== null ? [{ text, turn: turnOf.get(runId)! }] : [],
          )
          .sort((left, right) => left.turn - right.turn)
          .map(({ text }) => text);
        expect(heard[0]).toBe("LONG_JOB please");
        expect(heard.at(-3)).toContain("stays here: Its branch is protected there. Continue.");
        expect(heard.slice(-2)).toEqual(["AND_THEN_THIS", "AND_THEN_THAT"]);
        // The main thread, over there, hears that it stayed and why.
        const home = (yield* arrivals(box, HOME))[0]!.id;
        const told = yield* until(box, home, ({ messages }) =>
          messages.some((message) => message.notification?.summary === "Moved to Linux box"),
        );
        expect(told.messages.map((message) => message.text).join("\n")).toContain(
          "Its branch is protected there.",
        );
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("stays when the user wrote to it while it waited", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hold = yield* Deferred.make<void>();
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (name, call) =>
              name === "t3_thread_import" ? Effect.andThen(Deferred.await(hold), call) : call,
          },
        });
        const { login } = yield* addWork(laptop);
        yield* startMove(laptop, HOME, box, "move");
        yield* until(laptop, HOME, ({ thread }) => thread.handoff?.state === "departing");
        yield* send(laptop, login, "meanwhile", "ONE_MORE_THING");
        yield* Deferred.succeed(hold, undefined);
        const ended = yield* moveEnded(laptop, HOME, "move");
        expect(outcomes(ended)).toEqual({
          Acme: "moved",
          login: "You wrote to it after the move started.",
          busy: "moved",
        });
        expect(yield* stateOn(laptop, login)).toBeUndefined();
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("waits here, live, while the other machine is away, and goes when it is back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const away = yield* Ref.make(false);
        const imports = yield* Ref.make(0);
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (name, call) =>
              Effect.gen(function* () {
                if (yield* Ref.get(away)) return yield* lost;
                const result = yield* call;
                // It goes away once the main thread is there.
                if (
                  name === "t3_thread_import" &&
                  (yield* Ref.updateAndGet(imports, (count) => count + 1)) === 1
                )
                  yield* Ref.set(away, true);
                return result;
              }),
          },
        });
        const { login, busy } = yield* addWork(laptop);
        yield* startMove(laptop, HOME, box, "move");
        yield* until(laptop, HOME, ({ turnItems }) =>
          turnItems.some(
            (item) =>
              item.type === "handoff_request" &&
              item.move?.progress?.detail?.startsWith("Linux box is not answering") === true,
          ),
        );
        const working = yield* laptop.now().orchestrator.getThreadProjection(busy);
        expect(working.runs.map(({ status }) => status)).toEqual(["running", "queued"]);
        expect(yield* stateOn(laptop, login)).toBeUndefined();
        yield* Ref.set(away, false);
        expect(outcomes(yield* moveEnded(laptop, HOME, "move"))).toEqual({
          Acme: "moved",
          login: "moved",
          busy: "moved",
        });
      }),
    ).pipe(Effect.provide(layerHost)),
  );
});

describe.concurrent("what a move does with the work", () => {
  it.live("copies what the user changed in their own checkouts, and only reads those", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { laptop, box, clones } = yield* setUp();
        const here = yield* launch(laptop, { key: "here" });
        yield* idle(laptop, here);
        yield* fileSystem.writeFileString(path.join(clones.laptopWeb, "app.ts"), "mine\n");
        yield* fileSystem.writeFileString(path.join(clones.laptopWeb, "draft.md"), "draft\n");
        const before = {
          web: yield* stateOf(clones.laptopWeb),
          api: yield* stateOf(clones.laptopApi),
          boxWeb: yield* stateOf(clones.boxWeb),
        };
        yield* startMove(laptop, HOME, box, "move");
        const ended = yield* moveEnded(laptop, HOME, "move");
        expect(outcomes(ended)).toEqual({ Acme: "moved", here: "moved" });
        // `main` is the user's own checkout over there too, so the copy has a branch of its own.
        expect(ended.notes.join("\n")).toContain("main of web also changed on Linux box");
        const arrived = (yield* arrivals(box, here))[0]!;
        const web = yield* checkoutOf(box, arrived.id, "web");
        expect((yield* git(web, ["branch", "--show-current"])).trim()).toBe("main-macbook");
        expect(yield* fileSystem.readFileString(path.join(web, "app.ts"))).toBe("mine\n");
        expect(yield* git(web, ["status", "--porcelain"])).toBe(" M app.ts\n?? draft.md\n");
        expect(yield* stateOf(clones.laptopWeb)).toEqual(before.web);
        expect(yield* stateOf(clones.laptopApi)).toEqual(before.api);
        expect(yield* stateOf(clones.boxWeb)).toEqual(before.boxWeb);
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("puts a branch that changed on both sides beside the other, and brings it home", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { laptop, box, clones } = yield* setUp();
        const { login, web } = yield* addWork(laptop);
        yield* git(web, ["commit", "--quiet", "-am", "from the laptop"]);
        yield* git(clones.boxWeb, ["switch", "--quiet", "-c", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(clones.boxWeb, "app.ts"), "on the box\n");
        yield* git(clones.boxWeb, ["commit", "--quiet", "-am", "from the box"]);
        yield* git(clones.boxWeb, ["switch", "--quiet", "main"]);
        const theirs = (yield* git(clones.boxWeb, ["rev-parse", "fix/login"])).trim();

        yield* startMove(laptop, HOME, box, "there");
        const there = yield* moveEnded(laptop, HOME, "there");
        expect(there.notes).toContainEqual(
          expect.stringContaining("next to it as fix/login-macbook"),
        );
        expect((yield* git(clones.boxWeb, ["rev-parse", "fix/login"])).trim()).toBe(theirs);
        const arrived = (yield* arrivals(box, login))[0]!;
        const boxWeb = yield* checkoutOf(box, arrived.id, "web");
        const boxApi = yield* checkoutOf(box, arrived.id, "api");
        const branchOf = (checkout: string) =>
          Effect.map(git(checkout, ["branch", "--show-current"]), (name) => name.trim());
        expect(yield* branchOf(boxWeb)).toBe("fix/login-macbook");
        // Nothing stood in the way there, so it kept its name, and so did the thread.
        expect(yield* branchOf(boxApi)).toBe("fix/login");
        expect(arrived.branch).toBe("fix/login");
        yield* fileSystem.writeFileString(path.join(boxWeb, "app.ts"), "more\n");
        yield* git(boxWeb, ["commit", "--quiet", "--amend", "-am", "rewritten over there"]);

        const home = (yield* arrivals(box, HOME))[0]!.id;
        yield* idle(box, home);
        const tip = (yield* git(web, ["rev-parse", "HEAD"])).trim();
        yield* startMove(box, home, laptop, "back");
        expect((yield* moveEnded(box, home, "back")).state).toBe("finished");
        // Back under its own name, though it was rewritten: nobody touched it here meanwhile.
        const returned = (yield* arrivals(laptop, arrived.id))[0]!;
        expect(yield* branchOf(yield* checkoutOf(laptop, returned.id, "web"))).toBe("fix/login");
        const kept = yield* git(clones.laptopWeb, [
          "for-each-ref",
          "--format=%(objectname)",
          "refs/t3code/before-move/",
        ]);
        expect(kept.trim()).toBe(tip);
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("brings along the question a thread waits on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp();
        const { busy } = yield* addWork(laptop);
        yield* askQuestion(laptop, busy, "Which color?", ["Red", "Blue"]);
        yield* startMove(laptop, HOME, box, "move");
        expect((yield* moveEnded(laptop, HOME, "move")).state).toBe("finished");
        const arrived = (yield* arrivals(box, busy))[0]!;
        const { messages } = yield* box.now().orchestrator.getThreadProjection(arrived.id);
        expect(messages.map((message) => message.text).join("\n")).toContain(
          'Ask again with your question tool: "Which color?" with the choices "Red", "Blue"',
        );
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("ends what ran in the background, and its agent hears so", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp();
        const server = yield* launch(laptop, { key: "server", branch: "feat/server" });
        const count = yield* launch(laptop, { key: "count", branch: "feat/count" });
        yield* Effect.all([idle(laptop, server), idle(laptop, count)]);
        yield* leaveRunning(laptop, server, "Dev server", false);
        // The main thread asked for this one, and its turn ends before what it waits for.
        yield* Ref.set(laptop.held, new Set(["COUNT_IT"]));
        yield* laptop.now().orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:count-it"),
          threadId: count,
          messageId: MessageId.make("message:count-it"),
          senderThreadId: HOME,
          text: "COUNT_IT",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* until(laptop, count, ({ runs }) => runs.at(-1)?.status === "running");
        yield* leaveRunning(laptop, count, "Count to 200", true);
        yield* Ref.set(laptop.held, new Set());
        yield* until(laptop, count, ({ runs }) => runs.at(-1)?.status === "completed");
        const planned = yield* laptop.now().moves.plan({ threadId: HOME });
        expect(
          Object.fromEntries(planned.threads.map(({ title, working }) => [title, working])),
        ).toEqual({ Acme: false, server: false, count: true });

        yield* startMove(laptop, HOME, box, "move");
        expect((yield* moveEnded(laptop, HOME, "move")).state).toBe("finished");
        for (const thread of [server, count]) {
          const left = yield* laptop.now().threads.getThreadShell(thread);
          expect(left?.pendingBackgroundTasks ?? []).toEqual([]);
        }
        const arrived = Effect.fnUntraced(function* (source: ThreadId) {
          const { id } = (yield* arrivals(box, source))[0]!;
          return yield* box.now().orchestrator.getThreadProjection(id);
        });
        const waited = yield* arrived(count);
        expect(waited.messages.at(-1)?.text ?? "").not.toBe("");
        expect(waited.messages.map(({ text }) => text).join("\n")).toContain(
          'The move stopped what you had running in the background: "Count to 200".',
        );
        expect(waited.runs).toHaveLength(1);
        // Nobody waits for a dev server, so its thread is told and starts no turn.
        const served = yield* arrived(server);
        expect(served.messages.at(-1)?.text).toContain('in the background: "Dev server".');
        expect(served.runs).toEqual([]);
        const left = yield* projectOn(laptop, JOINED);
        const summary = 'Thread "count" finished';
        const heard = yield* until(box, left.copies![0]!.homeThreadId!, ({ messages }) =>
          messages.some((message) => message.notification?.summary === summary),
        );
        // Only from where it went on: that the old copy stopped is no news.
        expect(
          heard.messages.flatMap(({ notification }) =>
            notification?.summary === summary ? [notification.source] : [],
          ),
        ).toEqual([{ kind: "system", launchedThreadId: waited.thread.id }]);
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("lets a working thread finish first when the user prefers that", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp();
        yield* Ref.set(laptop.held, new Set(["LONG_JOB"]));
        const busy = yield* launch(laptop, { key: "busy", branch: "feat/busy", text: "LONG_JOB" });
        yield* until(laptop, busy, ({ runs }) => runs.some((run) => run.status === "running"));
        yield* startMove(laptop, HOME, box, "move", { whenBusy: "wait" });
        yield* until(laptop, HOME, ({ thread }) => thread.handoff?.state === "departed");
        expect(yield* stateOn(laptop, busy)).toBeUndefined();
        yield* Ref.set(laptop.held, new Set<string>());
        expect(outcomes(yield* moveEnded(laptop, HOME, "move"))).toMatchObject({ busy: "moved" });
        const { runs } = yield* laptop.now().orchestrator.getThreadProjection(busy);
        expect(runs.map(({ status }) => status)).toEqual(["completed"]);
      }),
    ).pipe(Effect.provide(layerHost)),
  );
});

describe.concurrent("one project on two machines", () => {
  it.live("moves only the threads that were asked for, and its main thread hears of them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp();
        const { login, busy } = yield* addWork(laptop);
        yield* startMove(laptop, HOME, box, "move", { threadIds: [login] });
        const ended = yield* moveEnded(laptop, HOME, "move");
        expect(outcomes(ended)).toEqual({ login: "moved" });
        expect((yield* projectOn(laptop, JOINED)).homeThreadId).toBe(HOME);
        expect(yield* stateOn(laptop, busy)).toBeUndefined();
        const arrived = (yield* arrivals(box, login))[0]!;
        expect(yield* projectOn(box, arrived.projectId)).toMatchObject({
          copies: [{ projectId: JOINED, homeThreadId: HOME }],
        });
        // Asked for by the main thread, so its end is told at once.
        yield* box.now().orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:from-home"),
          threadId: arrived.id,
          messageId: MessageId.make("message:from-home"),
          linkedSender: {
            environmentId: laptop.now().descriptor.environmentId,
            threadId: HOME,
            title: "Acme",
          },
          text: "WORK_THERE",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        // Its end is news for a main thread on the other machine.
        const heard = yield* until(laptop, HOME, ({ messages }) =>
          messages.some((message) => message.notification?.summary === 'Thread "login" finished'),
        );
        const news = heard.messages.filter(
          (message) => message.notification?.summary === 'Thread "login" finished',
        );
        expect(news).toHaveLength(1);
        expect(news[0]!.text).toContain(
          `t3_thread_read threadId ${arrived.id} environmentId environment-box`,
        );
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("tells a thread that moves alone what its main thread wants from it there", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptop, box } = yield* setUp();
        const { login } = yield* addWork(laptop);
        yield* startMove(laptop, HOME, box, "move", {
          threadIds: [login],
          continuationPrompt: "Try it on a small screen.",
        });
        yield* moveEnded(laptop, HOME, "move", "finished");
        const arrived = yield* idle(box, (yield* arrivals(box, login))[0]!.id);
        expect(arrived.messages.map(({ text }) => text).join("\n")).toContain(
          "From your project's main thread, for here: Try it on a small screen.",
        );
        // It works for the main thread, which hears at once how that went.
        yield* until(laptop, HOME, ({ messages }) =>
          messages.some((message) => message.notification?.summary === 'Thread "login" finished'),
        );
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("uses the clone that is there, and looking or preparing twice changes nothing more", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptop, box, clones } = yield* setUp();
        // Beside the clone: somebody's worktree of it, and a second clone under another name.
        const worktree = path.join(root, "box", "worktree");
        yield* git(clones.boxWeb, ["worktree", "add", "--quiet", "-b", "other", worktree]);
        yield* registerRepository(box, "web-worktree", worktree);
        const second = path.join(root, "box", "web-second");
        yield* git(root, ["clone", "--quiet", clones.boxWeb, second]);
        const forge = (yield* git(clones.boxWeb, ["remote", "get-url", "origin"])).trim();
        yield* git(second, ["remote", "set-url", "origin", forge]);
        yield* registerRepository(box, "web-second", second);

        const environmentId = box.now().descriptor.environmentId;
        const planned = yield* laptop.now().moves.plan({ threadId: HOME, environmentId });
        const { copies } = box.now();
        const count = Effect.map(box.now().projects.snapshot, ({ projects }) => projects.length);
        const before = yield* count;
        const looked = yield* copies.destination(planned.ask);
        expect(looked.projectId).toBeNull();
        expect(looked.repositories.map(({ path: folder }) => folder)).toEqual([
          clones.boxWeb,
          clones.boxApi,
        ]);
        expect(yield* count).toBe(before);
        const made = yield* laptop.now().moves.addCopy({ projectId: JOINED, environmentId });
        const again = yield* laptop.now().moves.addCopy({ projectId: JOINED, environmentId });
        expect(again).toEqual(made);
        expect(yield* count).toBe(before + 1);
        // The main thread stays, and a thread can be started on either machine.
        expect(yield* projectOn(laptop, JOINED)).toMatchObject({
          homeThreadId: HOME,
          copies: [{ environmentId, projectId: made.projectId, homeThreadId: null }],
        });
        expect((yield* projectOn(box, made.projectId!)).trackedFolders).toEqual([
          { path: clones.boxWeb, name: "web" },
          { path: clones.boxApi, name: "api" },
        ]);
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("goes on cloning for a new copy after whoever asked stopped looking", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { laptop, box } = yield* setUp({ boxHasApi: false });
        const environmentId = box.now().descriptor.environmentId;
        const asked = yield* laptop.now().moves.addCopy({ projectId: JOINED, environmentId });
        const api = asked.repositories.find((repository) => repository.name === "api");
        // Work can name the folder before the clone is done.
        expect(api).toMatchObject({ state: "cloning", path: expect.any(String) });
        const copy = yield* projectOn(box, asked.projectId!).pipe(
          Effect.repeat({ until: (project) => project.trackedFolders?.length === 2 }),
        );
        expect(copy.trackedFolders?.map(({ name }) => name)).toEqual(["web", "api"]);
        expect(yield* fileSystem.exists(`${api!.path!}/.git`)).toBe(true);
        expect(yield* projectOn(laptop, JOINED)).toMatchObject({ homeThreadId: HOME });
      }),
    ).pipe(Effect.provide(layerHost)),
  );

  it.live("starts a main thread here again only once the other machine says its one is gone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const away = yield* Ref.make(false);
        const { laptop, box } = yield* setUp({
          laptop: {
            onCall: (_name, call) => Effect.flatMap(Ref.get(away), (gone) => (gone ? lost : call)),
          },
        });
        yield* startMove(laptop, HOME, box, "move");
        yield* moveEnded(laptop, HOME, "move", "finished");
        const there = (yield* projectOn(laptop, JOINED)).copies![0]!;
        const homeOnBox = there.homeThreadId!;
        const release = laptop.now().moves.releaseHome(JOINED);
        const refused = (exit: Exit.Exit<void, { readonly message: string }>) =>
          Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;

        expect(refused(yield* Effect.exit(release))).toMatchObject({
          message: "The main thread of Acme is on Linux box.",
        });
        // Not answering is not an answer.
        yield* Ref.set(away, true);
        expect(refused(yield* Effect.exit(release))).toMatchObject({
          message: "The main thread of Acme is on Linux box. Linux box is not answering right now.",
        });
        yield* Ref.set(away, false);
        expect((yield* projectOn(laptop, JOINED)).copies![0]!.homeThreadId).toBe(homeOnBox);

        yield* box.now().orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("command:delete-home"),
          threadId: homeOnBox,
        });
        yield* release;
        expect((yield* projectOn(laptop, JOINED)).copies![0]!.homeThreadId).toBeNull();
      }),
    ).pipe(Effect.provide(layerHost)),
  );
});
