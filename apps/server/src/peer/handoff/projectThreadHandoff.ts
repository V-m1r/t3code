import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2MovedFrom,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2ThreadHandoffRepository,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadImportInput } from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import type { ProjectMoveRequest } from "@t3tools/contracts/projectMove";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCopies from "../../project/ProjectCopies.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as HandoffGit from "./HandoffGit.ts";
import { packProjectFiles, projectFiles } from "./projectHandoffFiles.ts";
import type { HandoffWork } from "./projectHandoffGit.ts";
import * as ProjectMoveStore from "./ProjectMoveStore.ts";

type Departing = Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>;

export type ThreadSent =
  | {
      readonly state: "moved";
      readonly threadId: ThreadId;
      readonly renamedBranches: NonNullable<OrchestrationV2MovedFrom["renamedBranches"]>;
    }
  | { readonly state: "stays"; readonly reason: string }
  /** A turn or a waiting message holds it. Nothing was sent. */
  | { readonly state: "busy" }
  | { readonly state: "unconfirmed" };

/** A repository a thread of a joined project works in, as another machine finds it. */
export interface ProjectWork {
  readonly key: string | null;
  readonly name: string;
  /** The thread's own checkout, or the user's when it works in the project's folder. */
  readonly cwd: string;
  readonly hasEnvFile: boolean;
  readonly work: HandoffWork;
}

/** What `ThreadHandoff` does for the threads of a project that moves. */
export interface ProjectThreadHandoffs {
  /**
   * Sends a thread as part of its project's move, whose user accepted it for every thread. Safe
   * to repeat with the same `handoffId`. `unconfirmed`: it may be live there; ask again.
   */
  readonly send: (input: {
    readonly threadId: ThreadId;
    readonly handoffId: string;
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly projectId: ProjectId;
    readonly continuationPrompt: string;
    readonly projectMove: NonNullable<Departing["projectMove"]>;
  }) => Effect.Effect<ThreadSent, ThreadHandoffError>;
  /** Whether a thread's work could travel to another copy of its project, and what it is. */
  readonly projectWork: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectWork>, ThreadHandoffError>;
}

/** What a thread of a joined project sends: one bundle for each repository it works in. */
export interface JoinedUpload {
  readonly repositories?: ReadonlyArray<OrchestrationV2ThreadHandoffRepository> | undefined;
  /** The project folder's own files, with the main thread. */
  readonly files?: string | undefined;
  readonly extras: ReadonlyArray<HandoffGit.HandoffExtra>;
  readonly lfs: boolean;
}

/** What a request to move carries when a project's main thread makes it. */
export interface RequestedMove {
  readonly move?: ProjectMoveRequest | undefined;
}

/** From a project's main thread: only these threads, and those that have to stay. */
export interface ThreadsToMove {
  readonly threadIds?: ReadonlyArray<ThreadId> | undefined;
  readonly stay?: ProjectMoveRequest["stay"] | undefined;
}

export interface ProposedMove {
  /** The project moves, or some of its threads, not only the thread that asked. */
  readonly movesProject?: boolean;
}

/** The thread's subagents, newest last, each with the thread it ran in. */
interface ListedSubagents {
  readonly listed: ReadonlyArray<{
    readonly child: Pick<OrchestrationV2AppThread, "branch" | "worktreePath"> | undefined;
  }>;
}

/** The steps of `ThreadHandoff` that a project's move uses. */
interface ThreadHandoffDeps {
  readonly setHandoff: (
    threadId: ThreadId,
    expected: OrchestrationV2ThreadHandoff["state"] | null,
    handoff: OrchestrationV2ThreadHandoff,
    step: string,
  ) => Effect.Effect<void, ThreadHandoffError>;
  readonly upload: (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    packed: Pick<HandoffGit.HandoffPackage, "bundlePath" | "bundleBytes"> & {
      readonly snapshot?: string;
    },
  ) => Effect.Effect<string, ThreadHandoffError>;
  readonly movedBranch: (handoffId: string, index: number, from: string | null) => string;
  readonly stillFenced: (threadId: ThreadId) => string;
  readonly subagentsStillWork: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly closeOpenRequests: (threadId: ThreadId) => Effect.Effect<void, ThreadHandoffError>;
  readonly depart: (threadId: ThreadId) => Effect.Effect<unknown, ThreadHandoffError>;
}

const notFound = () =>
  new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

/** The branch as the other machine knows it, when it arrived here under a name of its own. */
const branchThere = (
  thread: OrchestrationV2AppThread,
  destination: EnvironmentId,
  repository: string,
  branch: string | null,
) =>
  thread.movedFrom?.environmentId !== destination
    ? branch
    : (thread.movedFrom.renamedBranches?.find(
        (entry) => entry.repository === repository && entry.renamedTo === branch,
      )?.branch ?? branch);

/** The pull requests a thread takes along, without what this machine last read of them. */
export const pullRequestsToMove = (
  thread: OrchestrationV2AppThread,
): Pick<OrchestratorMcpThreadImportInput, "pullRequests"> =>
  thread.pullRequests?.length
    ? {
        pullRequests: thread.pullRequests
          .slice(-200)
          .map(({ snapshot: _snapshot, stack: _stack, ...link }) => link),
      }
    : {};

/** A machine as a destination for a thread of a joined project. */
export const joinedDestination = (
  project: Project,
  threadId: ThreadId,
  destination: Pick<OrchestrationV2ThreadHandoff, "environmentId" | "label">,
) => {
  const copy = project.copies?.find((entry) => entry.environmentId === destination.environmentId);
  // The main thread takes the project along, and the move makes the copy it lacks.
  const movesProject = project.homeThreadId === threadId;
  return {
    ...destination,
    projectId: copy?.projectId ?? null,
    reason:
      copy !== undefined || movesProject
        ? null
        : `${project.title} is not there yet. Ask its main thread to move this thread.`,
  };
};

/** What the thread's own record keeps of it, so a retry confirms that import as sent. */
export const sentWork = (sent: JoinedUpload | undefined) => ({
  ...(sent?.repositories?.length ? { sentRepositories: sent.repositories } : {}),
  ...(sent?.files === undefined ? {} : { sentFiles: sent.files }),
});

/** What `ThreadHandoff` asks at each step when a thread belongs to a project that joins repositories. */
export interface ProjectHandoffHooks {
  readonly service: ProjectThreadHandoffs;
  /** The thread's project when it joins repositories, so its own folder is none of them. */
  readonly joinedProject: (projectId: ProjectId) => Effect.Effect<Project | undefined>;
  /** The project's copy on that machine. Undefined when the project joins no repositories. */
  readonly copyThere: (
    projectId: ProjectId,
    environmentId: EnvironmentId,
  ) => Effect.Effect<ProjectId | undefined, ThreadHandoffError>;
  /** Set when the thread moves as one of a joined project, with that project if it is still there. */
  readonly joinedMove: (
    thread: OrchestrationV2AppThread,
    handoff: Departing,
    projectId: ProjectId | undefined,
  ) => Effect.Effect<{ readonly project: Project | undefined } | undefined>;
  /** Packs and uploads what the thread takes along, or returns what an earlier try sent. */
  readonly uploadWork: (
    joined: { readonly project: Project | undefined } | undefined,
    move: {
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly thread: OrchestrationV2AppThread;
      readonly handoff: Departing;
      readonly subagents: ListedSubagents;
      readonly tempDir: string;
      readonly recovery: { joined?: JoinedUpload };
      /** What was sent before is gone there, so it is packed again. */
      readonly replaces: boolean;
    },
    beforeUpload: () => void,
  ) => Effect.Effect<JoinedUpload | undefined, ThreadHandoffError>;
  /** What the import is told beside what every thread's import says. */
  readonly importFields: (
    threadId: ThreadId,
    handoff: Departing,
    sent: JoinedUpload | undefined,
  ) => Effect.Effect<
    Pick<
      OrchestratorMcpThreadImportInput,
      "repositories" | "files" | "idle" | "home" | "projectMove"
    >
  >;
  /** What the card of a project's main thread asks to move. Undefined for any other thread. */
  readonly requestedMove: (
    thread: OrchestrationV2AppThread,
    asked: ThreadsToMove,
  ) => Effect.Effect<ProjectMoveRequest | undefined, ThreadHandoffError>;
  readonly refuseMainThread: (
    thread: OrchestrationV2AppThread,
  ) => Effect.Effect<void, ThreadHandoffError>;
}

export const makeProjectHandoffHooks = Effect.fnUntraced(function* ({
  closeOpenRequests,
  depart,
  movedBranch,
  setHandoff,
  stillFenced,
  subagentsStillWork,
  upload,
}: ThreadHandoffDeps) {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const copies = yield* ProjectCopies.ProjectCopies;
  const moves = yield* ProjectMoveStore.ProjectMoveStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const joinedProject = Effect.fn("ThreadHandoff.joinedProject")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    return project !== undefined &&
      joinsRepositories(project) &&
      !(yield* git.canPack(project.workspaceRoot))
      ? project
      : undefined;
  });

  /** The checkouts a thread of a joined project works in, whichever have work or not. */
  const checkoutsOf = Effect.fn("ThreadHandoff.checkoutsOf")(function* (
    thread: Pick<OrchestrationV2AppThread, "worktreePath">,
    project: Project,
  ) {
    const tracked = yield* copies.repositories(project);
    const { worktreePath } = thread;
    if (worktreePath === null) {
      return tracked.map(({ key, name, path: cwd, hasEnvFile }) => ({
        key,
        name,
        cwd,
        hasEnvFile,
      }));
    }
    const envFileOf = (key: string | null) =>
      tracked.some((repository) => repository.key === key && repository.hasEnvFile);
    const keyOf = Effect.fnUntraced(function* (folder: string) {
      const known = tracked.find((repository) => repository.path === folder);
      if (known !== undefined) return known.key;
      const identity = yield* repositoryIdentities
        .resolve(folder)
        .pipe(Effect.orElseSucceed(() => null));
      return identity === null ? null : repositoryGroupingKeyOf(identity);
    });
    const folder = yield* taskFolders
      .find(worktreePath)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );
    if (folder !== null && !folder.projectIsWorktree) {
      return yield* Effect.forEach(folder.repositories, (repository) =>
        Effect.map(keyOf(repository.repositoryPath), (key) => ({
          key,
          name: repository.name,
          cwd: repository.worktreePath,
          hasEnvFile: envFileOf(key),
        })),
      );
    }
    // A thread that joined the project keeps the one checkout it already worked in.
    const key = yield* keyOf(worktreePath);
    const name = tracked.find((repository) => repository.key === key)?.name;
    return [
      {
        key,
        name: name ?? path.basename(worktreePath),
        cwd: worktreePath,
        hasEnvFile: envFileOf(key),
      },
    ];
  });

  const projectWork: ProjectThreadHandoffs["projectWork"] = Effect.fn("ThreadHandoff.projectWork")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      const project = yield* joinedProject(thread.projectId);
      if (project === undefined) return [];
      const checkouts = yield* checkoutsOf(thread, project);
      const found = yield* Effect.forEach(
        checkouts,
        (checkout) =>
          git.work(checkout.cwd).pipe(
            Effect.map((work) => ({ ...checkout, work })),
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- a user reads this; the step that failed is in the log
                new ThreadHandoffError({
                  reason: "refused",
                  message: `Its checkout of ${checkout.name} is missing or has no commit.`,
                }),
            ),
          ),
        { concurrency: 4 },
      );
      // In the project's own folder a thread shares the user's checkouts, and most are untouched.
      return thread.worktreePath === null
        ? found.filter(({ work }) => work.changedFiles > 0 || work.unpushed)
        : found;
    },
  );

  /** Packs what a thread of a joined project takes along. Nothing leaves this machine yet. */
  const packJoined = Effect.fn("ThreadHandoff.packJoined")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Departing,
    project: Project,
    subagents: ListedSubagents,
    tempDir: string,
  ) {
    if (handoff.projectMove?.home === true) {
      if (handoff.projectMove.leaveFiles === true) return { repositories: [] };
      const services = <A, E>(
        effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
      ): Effect.Effect<A, E> =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      const listed = yield* services(
        projectFiles(
          project.workspaceRoot,
          (yield* copies.repositories(project)).map((repository) => repository.path),
        ),
      );
      if (listed.count === 0 || listed.tooLarge) return { repositories: [] };
      return {
        repositories: [],
        files: yield* services(packProjectFiles(project.workspaceRoot, listed, tempDir)),
      };
    }
    const work = yield* projectWork(thread.id);
    const nameless = work.find(({ key }) => key === null);
    if (nameless !== undefined) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: `${nameless.name} has no remote, so its work cannot be matched on another machine.`,
      });
    }
    // Each subagent's own checkouts, by the repository they belong to.
    const asked: Array<{
      readonly cwd: string;
      readonly branch: string;
      readonly in: string | null;
    }> = [];
    const seen = new Set(work.map(({ cwd }) => cwd));
    for (const { child } of subagents.listed.toReversed()) {
      if (child?.worktreePath == null || child.worktreePath === thread.worktreePath) continue;
      const folder = yield* taskFolders
        .find(child.worktreePath)
        .pipe(Effect.orElseSucceed(() => null));
      const checkouts =
        folder === null || folder.projectIsWorktree
          ? [child.worktreePath]
          : folder.repositories.map((repository) => repository.worktreePath);
      for (const cwd of checkouts) {
        if (seen.has(cwd)) continue;
        seen.add(cwd);
        asked.push({
          cwd,
          branch: movedBranch(handoff.handoffId, asked.length, child.branch),
          in: yield* git.repositoryOf(cwd),
        });
      }
    }
    const carried = (thread.movedSubagentBranches ?? []).map((branch) => ({ branch }));
    const repositories = yield* Effect.forEach(work, ({ key, name, cwd, hasEnvFile }, index) =>
      Effect.gen(function* () {
        const outDir = path.join(tempDir, String(index));
        yield* fileSystem.makeDirectory(outDir).pipe(
          Effect.mapError(
            (cause) =>
              new ThreadHandoffError({
                reason: "failed",
                message: "No temp space for the move.",
                cause,
              }),
          ),
        );
        const repository = yield* git.repositoryOf(cwd);
        const packed = yield* git
          .pack({
            cwd,
            handoffId: handoff.handoffId,
            outDir,
            extras: [
              ...carried,
              ...asked.flatMap((extra) =>
                extra.in === repository ? [{ cwd: extra.cwd, branch: extra.branch }] : [],
              ),
            ],
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new ThreadHandoffError({
                  reason: "refused",
                  message: `${name}: ${error.message}`,
                }),
            ),
          );
        return { key: key!, name, hasEnvFile, packed };
      }),
    );
    const { projectMove } = handoff;
    if (projectMove !== undefined) {
      // Kept past the move: a branch that comes back rewritten is told from one with new work here.
      const sent = repositories.flatMap(({ key, packed }) =>
        packed.branch === null ? [] : [{ key, branch: packed.branch, tip: packed.tip }],
      );
      yield* moves
        .update(projectMove.moveId, (move) => ({
          ...move,
          threads: move.threads.map((entry) =>
            entry.threadId === thread.id ? { ...entry, sent } : entry,
          ),
        }))
        .pipe(
          Effect.mapError(
            (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
          ),
        );
    }
    return { repositories };
  });

  /** Uploads what `packJoined` packed. */
  const uploadJoined = Effect.fn("ThreadHandoff.uploadJoined")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    thread: OrchestrationV2AppThread,
    handoff: Departing,
    { repositories, files }: Effect.Success<ReturnType<typeof packJoined>>,
  ) {
    const sent = yield* Effect.forEach(
      repositories,
      ({ key, name, hasEnvFile, packed }) =>
        Effect.map(upload(scope, handoff.environmentId, packed), (attachmentId) => {
          const branches = packed.extras.flatMap(({ branch, commit }) =>
            commit === null ? [] : [{ branch, commit }],
          );
          return {
            key,
            name,
            bundle: {
              attachmentId,
              branch: branchThere(thread, handoff.environmentId, name, packed.branch),
              tip: packed.tip,
              snapshot: packed.snapshot,
            },
            ...(hasEnvFile ? { hasEnvFile: true as const } : {}),
            ...(branches.length === 0 ? {} : { subagentBranches: branches }),
          };
        }),
      { concurrency: 2 },
    );
    return {
      repositories: sent,
      ...(files === undefined ? {} : { files: yield* upload(scope, handoff.environmentId, files) }),
      extras: repositories.flatMap(({ packed }) =>
        // A branch another repository of the thread carries is not missing from this one.
        packed.extras.filter((extra) => extra.cwd !== undefined || extra.commit !== null),
      ),
      lfs: repositories.some(({ packed }) => packed.lfs),
    } satisfies JoinedUpload;
  });

  const uploadWork: ProjectHandoffHooks["uploadWork"] = Effect.fnUntraced(function* (
    joined,
    { scope, thread, handoff, subagents, tempDir, recovery, replaces },
    beforeUpload,
  ) {
    if (joined === undefined) return undefined;
    const sent = replaces
      ? undefined
      : (recovery.joined ??
        (handoff.confirmingImport === true
          ? {
              repositories: handoff.sentRepositories,
              files: handoff.sentFiles,
              extras: [],
              lfs: false,
            }
          : undefined));
    if (sent !== undefined) return sent;
    if (joined.project === undefined) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "The project this thread belongs to is unavailable.",
      });
    }
    const pack = yield* packJoined(thread, handoff, joined.project, subagents, tempDir);
    beforeUpload();
    const uploaded: JoinedUpload = yield* uploadJoined(scope, thread, handoff, pack);
    recovery.joined = uploaded;
    if (handoff.confirmingImport) {
      yield* setHandoff(
        thread.id,
        "departing",
        { ...handoff, ...sentWork(uploaded) },
        `replace-work:${uploaded.repositories?.[0]?.bundle.attachmentId ?? uploaded.files ?? "none"}`,
      ).pipe(Effect.uninterruptible);
    }
    return uploaded;
  });

  const joinedMove: ProjectHandoffHooks["joinedMove"] = Effect.fnUntraced(
    function* (thread, handoff, projectId) {
      const project = projectId === undefined ? undefined : yield* joinedProject(thread.projectId);
      // What an earlier try sent is what may have landed, also when that was no work at all.
      return project !== undefined ||
        handoff.sentRepositories !== undefined ||
        handoff.projectMove !== undefined
        ? { project }
        : undefined;
    },
  );

  /** How the project's move stands as its main thread arrives, for that thread to show. */
  const arrivingRecord = (threadId: ThreadId, { moveId }: NonNullable<Departing["projectMove"]>) =>
    moves.get(moveId).pipe(
      Effect.map(
        Option.match({
          onNone: () => ({}),
          onSome: (move) => ({
            projectMove: ProjectMoveStore.moveRecord({
              ...move,
              state: "moving",
              threads: move.threads.map((entry) =>
                entry.threadId === threadId ? { ...entry, state: "moved" as const } : entry,
              ),
            }),
          }),
        }),
      ),
      // Only what the thread shows: its next progress report brings it anyway.
      Effect.orElseSucceed(() => ({})),
    );

  const send: ProjectThreadHandoffs["send"] = Effect.fn("ThreadHandoff.send")(
    function* (input) {
      const read = threads.getThreadRecords(input.threadId, []).pipe(
        Effect.mapError(notFound),
        Effect.map(({ thread }) => thread),
      );
      const outcome = (handoff: OrchestrationV2ThreadHandoff | undefined): ThreadSent => {
        if (handoff?.handoffId !== input.handoffId) return { state: "unconfirmed" };
        if (handoff.state === "failed") return { state: "stays", reason: handoff.lastError };
        return handoff.state === "departed"
          ? {
              state: "moved",
              threadId: handoff.threadId,
              renamedBranches: handoff.renamedBranches ?? [],
            }
          : { state: "unconfirmed" };
      };
      const thread = yield* read;
      const current = thread.handoff;
      if (current?.handoffId === input.handoffId && current.state !== "departing") {
        return outcome(current);
      }
      if (current?.handoffId !== input.handoffId) {
        const stays = (reason: string) => ({ state: "stays", reason }) as const;
        if (thread.deletedAt !== null) return stays("It was deleted.");
        if (thread.archivedAt !== null) return stays("It is archived.");
        if (current?.state === "pending" || current?.state === "departing") {
          return stays(`It is already moving to ${current.label}.`);
        }
        if (current?.state === "departed") return stays(`It already moved to ${current.label}.`);
        if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
          return stays(stillFenced(thread.id));
        }
        if (yield* subagentsStillWork(input.threadId)) return { state: "busy" } as const;
        const { threadId, handoffId, environmentId, label, projectId } = input;
        const departed = yield* Effect.result(
          setHandoff(
            threadId,
            current?.state ?? null,
            {
              state: "departing",
              handoffId,
              environmentId,
              label,
              projectId,
              continuationPrompt: input.continuationPrompt,
              projectMove: input.projectMove,
            },
            // A refusal is remembered for its command, and a busy thread is tried again.
            `departing:${yield* random.uuidV4()}`,
          ),
        );
        // Refused under the thread's lock: a turn or a message got in first.
        if (departed._tag === "Failure" && (yield* read).handoff?.handoffId !== handoffId) {
          return { state: "busy" } as const;
        }
        yield* closeOpenRequests(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
      yield* depart(input.threadId).pipe(Effect.ignoreCause({ log: true }));
      return outcome((yield* read).handoff);
    },
    // Once it starts, the server owns it even if whoever asked stops waiting.
    (effect) => effect.pipe(Effect.forkIn(handoffs), Effect.flatMap(Fiber.join)),
  );

  const importFields: ProjectHandoffHooks["importFields"] = Effect.fnUntraced(function* (
    threadId,
    { projectMove },
    sent,
  ) {
    return {
      ...(sent?.repositories?.length ? { repositories: sent.repositories } : {}),
      ...(sent?.files === undefined ? {} : { files: sent.files }),
      ...(projectMove?.idle === true ? { idle: true as const } : {}),
      ...(projectMove?.home === true
        ? { home: true as const, ...(yield* arrivingRecord(threadId, projectMove)) }
        : {}),
    };
  });

  const copyThere: ProjectHandoffHooks["copyThere"] = Effect.fnUntraced(
    function* (projectId, environmentId) {
      const joined = yield* joinedProject(projectId);
      if (joined === undefined) return undefined;
      const copy = joined.copies?.find((entry) => entry.environmentId === environmentId);
      if (copy !== undefined) return copy.projectId;
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: `${joined.title} is not on that machine yet. Ask its main thread to move this thread there.`,
      });
    },
  );

  const requestedMove: ProjectHandoffHooks["requestedMove"] = Effect.fnUntraced(function* (
    thread,
    { threadIds, stay },
  ) {
    const movesProject = (yield* joinedProject(thread.projectId))?.homeThreadId === thread.id;
    if (!movesProject && (threadIds !== undefined || stay !== undefined)) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "Only a project's main thread moves other threads. Leave out threadIds and stay.",
      });
    }
    for (const id of [...(threadIds ?? []), ...(stay ?? []).map((s) => s.threadId)]) {
      const named = yield* threads.getThreadShell(id).pipe(Effect.mapError(notFound));
      if (named === null || named.projectId !== thread.projectId || id === thread.id) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `Thread ${id} is not one of this project's other threads here. t3_thread_list shows them.`,
        });
      }
    }
    return movesProject
      ? {
          ...(threadIds === undefined ? {} : { threadIds }),
          ...(stay === undefined ? {} : { stay }),
        }
      : undefined;
  });

  const refuseMainThread: ProjectHandoffHooks["refuseMainThread"] = Effect.fnUntraced(
    function* (thread) {
      // Alone it would leave its project without a main thread, or with two.
      if ((yield* joinedProject(thread.projectId))?.homeThreadId === thread.id) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This is its project's main thread. It moves together with the project.",
        });
      }
    },
  );

  return {
    service: { send, projectWork },
    joinedProject,
    copyThere,
    joinedMove,
    uploadWork,
    importFields,
    requestedMove,
    refuseMainThread,
  } satisfies ProjectHandoffHooks;
});
