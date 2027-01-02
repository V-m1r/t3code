import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import {
  type TaskFolder,
  TaskFolderError,
  type TaskFolderRepository,
} from "@t3tools/contracts/workspaceFolders";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import type { TaskFolderPlan } from "./TaskFolders.ts";
import type * as TaskFolderStore from "./TaskFolderStore.ts";

/**
 * A task folder for a thread that arrives from another machine: `apply` makes each checkout at
 * the path it is given, from what that machine sent. A failure removes what this call created.
 */
export type ReceiveTaskFolder = <E>(input: {
  readonly projectId: ProjectId;
  /** Only names the folder: every repository arrives on the branch it left on. */
  readonly name: string;
  readonly repositories: ReadonlyArray<{
    readonly path: string;
    readonly name: string;
    readonly apply: (
      worktreePath: string,
    ) => Effect.Effect<{ readonly worktreePath: string; readonly undo: Effect.Effect<void> }, E>;
  }>;
}) => Effect.Effect<
  { readonly taskFolder: TaskFolder; readonly undo: Effect.Effect<void> },
  TaskFolderError | E
>;

/** The steps of TaskFolders this shares with a folder that is made here. */
interface FolderSteps {
  readonly plan: (input: {
    readonly projectId: ProjectId;
    readonly repositories: ReadonlyArray<{ readonly path: string }>;
  }) => Effect.Effect<TaskFolderPlan | null, TaskFolderError>;
  readonly allocateRoot: (
    plan: TaskFolderPlan,
    name: string,
  ) => Effect.Effect<string, TaskFolderError>;
  readonly linkFolder: (
    source: string,
    target: string,
    trackedRepositories: ReadonlyArray<string>,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly mapped: (taskFolder: Pick<TaskFolder, "root" | "anchor">, source: string) => string;
  readonly remove: (taskFolder: TaskFolder) => Effect.Effect<unknown, TaskFolderError>;
  readonly fail: (prefix: string) => (cause: unknown) => TaskFolderError;
  readonly store: TaskFolderStore.TaskFolderStore["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

export const makeReceive = (folders: FolderSteps): ReceiveTaskFolder => {
  const { fail, store, fileSystem, path } = folders;
  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const depth = (target: string) => path.resolve(target).split(path.sep).length;
  return Effect.fn("TaskFolders.receive")(function* (input) {
    const taskPlan = yield* folders.plan({
      projectId: input.projectId,
      repositories: input.repositories.map((repository) => ({ path: repository.path })),
    });
    if (taskPlan === null || taskPlan.projectIsRepository) {
      return yield* new TaskFolderError({
        operation: "create",
        detail: "The project here does not join these repositories.",
      });
    }
    if (taskPlan.laysOutFolder) {
      return yield* new TaskFolderError({
        operation: "create",
        detail: `The project here lays out its worktrees with its own command (worktreeLayout in ${T3_PROJECT_FILE_NAME}), which cannot take in work from another machine.`,
      });
    }
    const root = yield* folders.allocateRoot(taskPlan, input.name);
    const empty: TaskFolder = {
      root,
      projectId: taskPlan.projectId,
      projectRoot: taskPlan.projectRoot,
      anchor: taskPlan.anchor,
      projectPath: path.join(root, path.relative(taskPlan.anchor, taskPlan.projectRoot)),
      projectIsWorktree: false,
      repositories: [],
    };
    const created: TaskFolderRepository[] = [];
    const undos: Array<Effect.Effect<void>> = [];
    const undo = Effect.suspend(() =>
      Effect.forEach(undos.splice(0).toReversed(), (step) => step, { discard: true }),
    ).pipe(
      // What an undo could not remove stays recorded, so storage cleanup still knows it.
      Effect.andThen(
        Effect.filter(created, (repository) => exists(repository.worktreePath)).pipe(
          Effect.flatMap((left) => folders.remove({ ...empty, repositories: left })),
        ),
      ),
      Effect.ignoreCause({ log: true }),
    );
    return yield* Effect.gen(function* () {
      // Recorded before any checkout, so an interrupted arrival is still found and removed.
      yield* store.put(empty);
      yield* folders
        .linkFolder(taskPlan.projectRoot, empty.projectPath, taskPlan.trackedRepositories)
        .pipe(Effect.mapError(fail("Could not link the project's folder")));
      // Outer repositories first: one can hold another.
      for (const repository of input.repositories.toSorted(
        (left, right) => depth(left.path) - depth(right.path),
      )) {
        const worktreePath = folders.mapped(empty, repository.path);
        yield* fileSystem
          .makeDirectory(path.dirname(worktreePath), { recursive: true })
          .pipe(Effect.mapError(fail("Could not make the thread's folder")));
        const applied = yield* repository.apply(worktreePath);
        undos.push(applied.undo);
        if (applied.worktreePath !== worktreePath) {
          return yield* new TaskFolderError({
            operation: "create",
            detail: `Something is already where the ${repository.name} checkout belongs.`,
          });
        }
        created.push({ repositoryPath: repository.path, worktreePath, name: repository.name });
        yield* store.put({ ...empty, repositories: [...created] });
      }
      return { taskFolder: { ...empty, repositories: [...created] }, undo };
    }).pipe(Effect.onError(() => undo));
  });
};
