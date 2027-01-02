/** Where a thread works after it moved to another project, and what that project gains for it. */
import { CommandId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { Project, ProjectTrackedFolder } from "@t3tools/contracts/project";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as ProjectService from "./ProjectService.ts";
import { parseGitfileTarget } from "./worktreeContainer.ts";

/**
 * A thread moved to a project that joins repositories keeps working in its own folder and on its
 * branch, and brings its repositories along. So does one moved back to the project of its
 * repository. In any other project it works in that project's folder.
 */
export const makeProjectThreadMove = Effect.fnUntraced(function* <E>(
  /** Words a failure; what a user may read of its cause stays readable. */
  fail: (reason: string) => (cause: unknown) => E,
) {
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));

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
      .getThreadIdsMovingWith(thread.id)
      .pipe(
        Effect.flatMap(Effect.forEach((id) => threads.getThreadShell(id))),
        Effect.mapError(fail("Could not read the thread's subagents.")),
      );
    for (const follower of followers) {
      if (
        follower === null ||
        follower.projectId === destination.id ||
        follower.lineage.ownProject === true ||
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

  /** Gives the project these folders for the move, and takes them back when the move fails. */
  const bringing =
    (projectId: ProjectId, folders: ReadonlyArray<ProjectTrackedFolder>) =>
    <A, E2, R>(move: Effect.Effect<A, E2, R>): Effect.Effect<A, E | E2, R> => {
      if (folders.length === 0) return move;
      const change = (
        input: Pick<ProjectService.ProjectUpdateInput, "trackFolders" | "untrackFolders">,
      ) =>
        random.uuidV4().pipe(
          Effect.flatMap((id) =>
            projects.update({
              commandId: CommandId.make(`thread-workspace-move-folders:${id}`),
              projectId,
              ...input,
            }),
          ),
          Effect.mapError(fail("Could not add the thread's repository to the project.")),
        );
      return change({ trackFolders: folders }).pipe(
        Effect.andThen(
          move.pipe(
            Effect.tapError(() =>
              change({ untrackFolders: folders.map((folder) => folder.path) }).pipe(Effect.ignore),
            ),
          ),
        ),
      );
    };

  /** A No project folder, also of a thread that comes back from a project where it kept it. */
  const isScratchFolder = (folder: string, scratchRoot: string | undefined) =>
    scratchRoot !== undefined && sameFolder(path.dirname(folder), scratchRoot);

  return { planProjectMove, bringing, isScratchFolder };
});
