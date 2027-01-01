import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { Project, ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { ThreadWorkspaceDestination } from "@t3tools/contracts/rpc";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  OrchestratorDispatchError,
  threadHasUnfinishedWork,
  UNFINISHED_WORK_RECORD_FILTER,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { isUnreachableFolder } from "../workspace/WorkspacePaths.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";
import { parseGitfileTarget } from "./worktreeContainer.ts";

export class ThreadWorkspaceError extends Schema.TaggedError<ThreadWorkspaceError>()(
  "ThreadWorkspaceError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

// Project refusals and the orchestrator's own string rejections are written for users;
// wrapped lower-level failures are not.
const isProjectInvalid = Schema.is(ProjectService.ProjectInvalidError);
const isDispatchError = Schema.is(OrchestratorDispatchError);
const workspaceFailure = (fallback: string) => (cause: unknown) =>
  new ThreadWorkspaceError({
    reason: isProjectInvalid(cause)
      ? cause.detail
      : isDispatchError(cause) && typeof cause.cause === "string"
        ? (userFacingDispatchErrorMessage(cause.cause) ?? fallback)
        : fallback,
    cause,
  });

export class ThreadWorkspaceService extends Context.Service<
  ThreadWorkspaceService,
  {
    /**
     * A thread moved to a project that joins repositories keeps working in its own folder and on
     * its branch, and brings its repositories along. So does one moved back to the project of its
     * repository. In any other project it works in that project's folder.
     */
    readonly moveWorkspace: (input: {
      readonly threadId: ThreadId;
      readonly target: ThreadWorkspaceDestination;
    }) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly cwd: string;
        /** Repositories the destination did not have before this thread came. */
        readonly addedFolders?: ReadonlyArray<string>;
      },
      ThreadWorkspaceError
    >;
    /**
     * Turns a No project thread's folder into a project, in place, and moves the other
     * threads in that folder with it, except side chats. Running it again finishes a partial move.
     */
    readonly promote: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<{ readonly projectId: ProjectId }, ThreadWorkspaceError>;
  }
>()("t3/project/ThreadWorkspaceService") {}

const make = Effect.gen(function* () {
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));

  const fail = (reason: string) => (cause: unknown) => new ThreadWorkspaceError({ reason, cause });

  const promote: ThreadWorkspaceService["Service"]["promote"] = Effect.fn(
    "ThreadWorkspaceService.promote",
  )(function* (input) {
    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell) => shell !== null,
        () => new ThreadWorkspaceError({ reason: "Thread not found." }),
      ),
    );
    if (thread.lineage.sideChat) {
      return yield* new ThreadWorkspaceError({ reason: "Side chats cannot change projects." });
    }
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.mapError(fail("Could not read the thread's project.")));
    const folder = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);
    const isScratch = yield* managedFolders.isScratchProject(thread.projectId);
    // A thread already rooted at its folder is a partial earlier promotion; finish it.
    const alreadyPromoted =
      Option.isSome(project) && project.value.workspaceRoot === folder && !isScratch;
    if (
      folder === undefined ||
      scratchRoot === undefined ||
      (yield* realPath(path.dirname(folder))) !== (yield* realPath(scratchRoot)) ||
      !(isScratch || alreadyPromoted)
    ) {
      return yield* new ThreadWorkspaceError({
        reason: "Only a No project thread with its own folder can become a project.",
      });
    }

    const snapshot = yield* Effect.flatten(
      threads.readShellSnapshot({ worktreePath: folder }),
    ).pipe(Effect.mapError(fail("Could not read the threads in this folder.")));
    const moveSet = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (isScratch) moveSet.set(thread.id, thread);
    for (const candidate of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (candidate.lineage.sideChat) continue;
      if (yield* managedFolders.isScratchProject(candidate.projectId)) {
        moveSet.set(candidate.id, candidate);
      }
    }

    for (const candidate of moveSet.values()) {
      const records = yield* threads
        .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], UNFINISHED_WORK_RECORD_FILTER)
        .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
      if (threadHasUnfinishedWork(records)) {
        return yield* new ThreadWorkspaceError({
          reason: `"${candidate.title}" is still working. Finish or stop it first.`,
        });
      }
    }

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const projectId = yield* createProject(thread.title, folder);
        yield* scheduledTasks
          .moveThreadTasks({ threadIds: [...moveSet.keys()], projectId })
          .pipe(Effect.mapError(fail("Could not move the thread's scheduled tasks.")));
        for (const candidate of moveSet.values()) {
          const commandId = CommandId.make(`scratch-promotion:${yield* randomId}`);
          yield* threads
            .dispatch({
              type: "thread.project.adopt-folder",
              commandId,
              threadId: candidate.id,
              projectId,
            })
            .pipe(Effect.mapError(fail(`Could not move "${candidate.title}". Try again.`)));
        }
        return { projectId };
      }),
    );
  });

  const randomId = random.uuidV4();

  // bootstrap returns the project that already owns the folder, so retries reuse it.
  const createProject = Effect.fn("ThreadWorkspaceService.createProject")(function* (
    title: string,
    workspaceRoot: string,
  ) {
    const id = yield* randomId;
    return yield* projects
      .bootstrap({
        commandId: CommandId.make(`scratch-promotion-project:${id}`),
        projectId: ProjectId.make(id),
        title,
        workspaceRoot,
      })
      .pipe(
        Effect.map(({ project }) => project.id),
        // bootstrap reads before locking; racing creates return the winner in a conflict.
        Effect.catchTags({
          ProjectConflictError: (conflict) => Effect.succeed(conflict.conflictingProjectId),
        }),
        Effect.mapError(fail("Could not create the project.")),
      );
  });

  /** The metadata folder all worktrees of a repository share; undefined outside a repository. */
  const sharedGitDirectory = Effect.fnUntraced(function* (folder: string) {
    for (let current = yield* realPath(folder); ; current = path.dirname(current)) {
      const entry = path.join(current, ".git");
      const kind = yield* fileSystem.stat(entry).pipe(
        Effect.map((stat) => stat.type),
        Effect.orElseSucceed(() => undefined),
      );
      if (kind === "Directory") return yield* realPath(entry);
      if (kind === "File") {
        const target = yield* fileSystem.readFileString(entry).pipe(
          Effect.map(parseGitfileTarget),
          Effect.orElseSucceed(() => undefined),
        );
        if (target === undefined) return undefined;
        const gitDirectory = path.resolve(current, target);
        // Only a linked worktree names a shared folder; a submodule owns its metadata.
        const shared = yield* fileSystem
          .readFileString(path.join(gitDirectory, "commondir"))
          .pipe(Effect.orElseSucceed(() => ""));
        return yield* realPath(path.resolve(gitDirectory, shared.trim()));
      }
      if (path.dirname(current) === current) return undefined;
    }
  });

  const sameFolder = (left: string, right: string) => path.relative(left, right) === "";
  const isInside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  /** The repositories a thread works in, by the checkout its project has of each. */
  const repositoriesOfThread = Effect.fnUntraced(function* (source: Project, folder: string) {
    // A project of one repository is that repository, also when it opens a folder inside it.
    if (!joinsRepositories(source)) {
      return (yield* sharedGitDirectory(source.workspaceRoot)) === undefined
        ? []
        : [{ path: source.workspaceRoot, name: source.title }];
    }
    const taskFolder = yield* taskFolders
      .findContaining(folder)
      .pipe(Effect.mapError(fail("Could not read the thread's repositories.")));
    if (taskFolder !== null) {
      return taskFolder.repositories.map(({ name, repositoryPath }) => ({
        path: repositoryPath,
        name,
      }));
    }
    const shared = yield* sharedGitDirectory(folder);
    if (shared === undefined) return [];
    const checkout = path.basename(shared) === ".git" ? path.dirname(shared) : folder;
    const known = source.trackedFolders?.find((tracked) => sameFolder(tracked.path, checkout));
    return [{ path: checkout, name: known?.name ?? path.basename(checkout) }];
  });

  /**
   * Where a thread works after moving to `destination`, and what the project has to gain for it and
   * for its subagents, which follow in the folders they have.
   */
  const planProjectMove = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    destination: Project,
  ) {
    const placeOf = Effect.fnUntraced(function* (
      member: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">,
    ) {
      const source = Option.getOrUndefined(
        yield* projects
          .getById(member.projectId)
          .pipe(Effect.mapError(fail("Could not read the thread's project."))),
      );
      return { source, folder: member.worktreePath ?? source?.workspaceRoot };
    });
    const { source, folder } = yield* placeOf(thread);
    const staysBehind = { worktreePath: null, missing: [] as ReadonlyArray<ProjectTrackedFolder> };
    if (source === undefined || folder === undefined || source.id === destination.id) {
      return { ...staysBehind, worktreePath: thread.worktreePath };
    }
    const joins = joinsRepositories(destination);
    if (!joins) {
      const own = yield* sharedGitDirectory(folder);
      if (own === undefined || own !== (yield* sharedGitDirectory(destination.workspaceRoot))) {
        return staysBehind;
      }
    }
    const worktreePath = sameFolder(folder, destination.workspaceRoot) ? null : folder;
    if (!joins) return { ...staysBehind, worktreePath };
    const tracked = destination.trackedFolders ?? [];
    const missing: Array<ProjectTrackedFolder> = [];
    const repositories = yield* repositoriesOfThread(source, folder);
    const followers = yield* threads
      .getNestedThreadIds(thread.id)
      .pipe(
        Effect.flatMap(Effect.forEach((id) => threads.getThreadShell(id))),
        Effect.mapError(fail("Could not read the thread's subagents.")),
      );
    for (const follower of followers) {
      if (
        follower === null ||
        follower.projectId === destination.id ||
        follower.lineage.relationshipToParent !== "subagent"
      ) {
        continue;
      }
      const place = yield* placeOf(follower);
      if (place.source === undefined || place.folder === undefined) continue;
      if (sameFolder(place.folder, folder)) continue;
      repositories.push(...(yield* repositoriesOfThread(place.source, place.folder)));
    }
    for (const repository of repositories) {
      if (
        isInside(destination.workspaceRoot, repository.path) ||
        [...tracked, ...missing].some((known) => sameFolder(known.path, repository.path))
      ) {
        continue;
      }
      // Agents tell a project's repositories apart by name, so a second "web" says where it sits.
      const taken = [...tracked, ...missing].some((known) => known.name === repository.name);
      const parent = path.basename(path.dirname(repository.path));
      missing.push({
        path: repository.path,
        name: taken && parent !== "" ? `${repository.name} (${parent})` : repository.name,
      });
    }
    return { worktreePath, missing };
  });

  const folderExists = (folder: string) =>
    fileSystem.stat(folder).pipe(
      Effect.map((stat) => stat.type === "Directory"),
      Effect.catch((error) =>
        isUnreachableFolder(error)
          ? Effect.succeed(false)
          : Effect.fail(
              new ThreadWorkspaceError({
                reason: `Could not check the thread's folder: ${folder}`,
                cause: error,
              }),
            ),
      ),
    );

  const moves = yield* KeyedLock.make<ThreadId>();
  const moveWorkspace: ThreadWorkspaceService["Service"]["moveWorkspace"] = Effect.fn(
    "ThreadWorkspaceService.moveWorkspace",
  )(
    function* ({ threadId, target }) {
      const thread = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(fail("Could not read the thread.")));
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
      }
      if (
        thread.lineage.relationshipToParent === "subagent" ||
        thread.handoff?.state === "pending" ||
        thread.handoff?.state === "departing" ||
        thread.handoff?.state === "departed"
      ) {
        return yield* new ThreadWorkspaceError({
          reason: "This thread cannot change workspace.",
        });
      }
      if (thread.lineage.sideChat && target.type === "project") {
        return yield* new ThreadWorkspaceError({ reason: "Side chats cannot change projects." });
      }
      if (target.type === "project" || target.type === "scratch") {
        const current = yield* projects
          .getById(thread.projectId)
          .pipe(Effect.mapError(fail("Could not read the thread's project.")));
        if (Option.getOrUndefined(current)?.homeThreadId === threadId) {
          return yield* new ThreadWorkspaceError({
            reason: "A project's main conversation cannot leave the project.",
          });
        }
      }
      // A retry after a failed task update is already in No project. Reuse its folder below.
      const recoverToScratch =
        thread.lineage.sideChat &&
        target.type === "scratch" &&
        !(yield* managedFolders.isScratchProject(thread.projectId));
      if (recoverToScratch) {
        const folder =
          thread.worktreePath ??
          Option.getOrUndefined(
            yield* projects
              .getById(thread.projectId)
              .pipe(Effect.mapError(fail("Could not read the thread's project."))),
          )?.workspaceRoot;
        if (folder === undefined || (yield* folderExists(folder))) {
          return yield* new ThreadWorkspaceError({ reason: "Side chats cannot change projects." });
        }
      }
      const blocker = yield* threads
        .getThreadRecords(threadId, ["runs", "runtimeRequests"], UNFINISHED_WORK_RECORD_FILTER)
        .pipe(
          Effect.flatMap(threads.getWorkspaceMoveBlocker),
          Effect.mapError(fail("Could not read the thread's activity.")),
        );
      if (blocker !== null) {
        return yield* new ThreadWorkspaceError({
          reason:
            blocker === "unfinished-work"
              ? "Finish or stop the thread's current work before moving it."
              : "This thread is still saving a checkpoint. Try again after it finishes.",
        });
      }
      const projectId =
        target.type === "scratch"
          ? (yield* managedFolders.ensureScratchProject.pipe(
              Effect.mapError(fail("Could not open No project.")),
            )).projectId
          : target.type === "project"
            ? target.projectId
            : thread.projectId;
      const project = Option.getOrUndefined(
        yield* projects
          .getById(projectId)
          .pipe(Effect.mapError(fail("Could not read the project."))),
      );
      if (project === undefined || project.archivedAt != null) {
        return yield* new ThreadWorkspaceError({
          reason: "The destination project is unavailable.",
        });
      }
      const isScratch = yield* managedFolders.isScratchProject(projectId);
      const directoryTarget =
        target.type === "directory" || target.type === "project-directory"
          ? {
              type: target.type,
              path: expandHomePath(target.path, yield* HostProcess.HomeDirectory),
            }
          : null;
      if (directoryTarget !== null && !path.isAbsolute(directoryTarget.path)) {
        return yield* new ThreadWorkspaceError({
          reason: "Enter an absolute path on the thread's machine.",
        });
      }
      if (directoryTarget?.type === "project-directory") {
        if (isScratch || thread.worktreePath !== null) {
          return yield* new ThreadWorkspaceError({
            reason: "This thread does not use the project directory.",
          });
        }
        // A capture can still read the project's tracked folders after its thread is archived.
        const rooted = yield* threads.getShellSnapshot({ projectId }).pipe(
          Effect.map(({ threads, archivedThreads }) =>
            [...threads, ...archivedThreads].filter(
              (candidate) =>
                candidate.worktreePath === null &&
                candidate.lineage.relationshipToParent !== "subagent",
            ),
          ),
          Effect.mapError(fail("Could not read the project's threads.")),
        );
        for (const candidate of rooted) {
          if (candidate.id === threadId) continue;
          const candidateBlocker = yield* (
            candidate.archivedAt === null
              ? threads
                  .getThreadRecords(
                    candidate.id,
                    ["runs", "runtimeRequests"],
                    UNFINISHED_WORK_RECORD_FILTER,
                  )
                  .pipe(Effect.flatMap(threads.getWorkspaceMoveBlocker))
              : threads
                  .hasUnsettledCheckpointCapture(candidate.id)
                  .pipe(Effect.map((pending) => (pending ? "checkpoint-capture" : null)))
          ).pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
          if (candidateBlocker !== null) {
            return yield* new ThreadWorkspaceError({
              reason:
                candidateBlocker === "unfinished-work"
                  ? `"${candidate.title}" is still working in this project. Finish or stop it first.`
                  : `"${candidate.title}" is still saving a checkpoint. Try again after it finishes.`,
            });
          }
        }
        const repaired = yield* projects
          .update({
            commandId: CommandId.make(`repair-project-directory:${yield* randomId}`),
            projectId,
            workspaceRoot: directoryTarget.path,
            expectedMissingWorkspaceRoot: project.workspaceRoot,
          })
          .pipe(Effect.mapError(workspaceFailure("Could not change the project folder.")));
        for (const candidate of rooted) {
          if (candidate.archivedAt !== null) continue;
          yield* threads
            .dispatch({
              type: "thread.workspace.move",
              commandId: CommandId.make(`repair-project-directory-session:${yield* randomId}`),
              threadId: candidate.id,
              projectId,
              worktreePath: null,
              expectedProjectId: projectId,
              expectedWorktreePath: null,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("thread-workspace.repair-session-detach-failed", {
                  threadId: candidate.id,
                  cause,
                }),
              ),
            );
        }
        return { projectId, cwd: repaired.workspaceRoot };
      }
      let worktreePath: string | null = null;
      let missing: ReadonlyArray<ProjectTrackedFolder> = [];
      if (target.type === "project" && !isScratch) {
        ({ worktreePath, missing } = yield* planProjectMove(thread, project));
      } else if (directoryTarget?.type === "directory") {
        worktreePath = yield* fileSystem
          .realPath(directoryTarget.path)
          .pipe(
            Effect.mapError(
              fail(`The destination directory is unavailable: ${directoryTarget.path}`),
            ),
          );
      } else if (isScratch) {
        const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);
        // Also a thread that comes back from a project, where it kept its No project folder.
        if (
          thread.worktreePath !== null &&
          (thread.projectId === projectId ||
            (scratchRoot !== undefined &&
              sameFolder(path.dirname(thread.worktreePath), scratchRoot)))
        ) {
          const existingPath = thread.worktreePath;
          const exists = yield* folderExists(existingPath);
          if (exists) worktreePath = existingPath;
        }
        worktreePath ??= yield* managedFolders
          .folderForThread({ threadId, projectId, text: thread.title })
          .pipe(
            Effect.map(Option.getOrNull),
            Effect.filterOrFail(
              (folder) => folder !== null,
              () => new ThreadWorkspaceError({ reason: "Could not create a No project folder." }),
            ),
            Effect.mapError(fail("Could not create a No project folder.")),
          );
      }
      const commandId = CommandId.make(`thread-workspace-move:${yield* randomId}`);
      const changeFolders = (
        change: Pick<ProjectService.ProjectUpdateInput, "trackFolders" | "untrackFolders">,
      ) =>
        randomId.pipe(
          Effect.flatMap((id) =>
            projects.update({
              commandId: CommandId.make(`thread-workspace-move-folders:${id}`),
              projectId,
              ...change,
            }),
          ),
        );
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (missing.length > 0) {
            yield* changeFolders({ trackFolders: missing }).pipe(
              Effect.mapError(
                workspaceFailure("Could not add the thread's repository to the project."),
              ),
            );
          }
          yield* threads
            .dispatch({
              type: "thread.workspace.move",
              commandId,
              threadId,
              projectId,
              worktreePath,
              expectedProjectId: thread.projectId,
              expectedWorktreePath: thread.worktreePath,
              ...(recoverToScratch ? { recoverToScratch: true } : {}),
            })
            .pipe(
              Effect.tapError(() =>
                missing.length === 0
                  ? Effect.void
                  : changeFolders({ untrackFolders: missing.map((folder) => folder.path) }).pipe(
                      Effect.ignore,
                    ),
              ),
              Effect.mapError(workspaceFailure("Could not change the thread's workspace.")),
            );
          // Read after the commit, which a retry no longer repeats for the threads that followed.
          // A folder change moved the thread alone, and a child can be in another project.
          const followed =
            directoryTarget === null
              ? threads.getNestedThreadIds(threadId).pipe(
                  Effect.flatMap(Effect.forEach((id) => threads.getThreadShell(id))),
                  Effect.map((shells) =>
                    shells.flatMap((shell) => (shell?.projectId === projectId ? [shell.id] : [])),
                  ),
                )
              : Effect.succeed([]);
          yield* followed.pipe(
            Effect.flatMap((nested) =>
              scheduledTasks.moveThreadTasks({ threadIds: [threadId, ...nested], projectId }),
            ),
            Effect.mapError(
              fail(
                "The thread moved, but its scheduled tasks could not be updated. Retry the move.",
              ),
            ),
          );
        }),
      );
      return {
        projectId,
        cwd: worktreePath ?? project.workspaceRoot,
        ...(missing.length === 0 ? {} : { addedFolders: missing.map((folder) => folder.path) }),
      };
    },
    (effect, input) => moves.withLock(input.threadId, effect),
  );

  return ThreadWorkspaceService.of({ promote, moveWorkspace });
});

export const layer = Layer.effect(ThreadWorkspaceService, make);
