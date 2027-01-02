import { GitRefName, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadHandoffRepository } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCopies from "../../project/ProjectCopies.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffScratch from "./HandoffScratch.ts";
import { mergeProjectFiles } from "./projectHandoffFiles.ts";
import * as ProjectMoveStore from "./ProjectMoveStore.ts";

/** What `HandoffImport` does for a project of several repositories. */
export interface ProjectHandoffImport {
  /** `applyBundle` for a thread that works in several repositories: one task folder with each. */
  readonly applyRepositories: (input: {
    readonly projectId: ProjectId;
    readonly handoffId: string;
    readonly uploadOwner: string;
    readonly fenced: boolean;
    /** The machine it comes from, for a branch that needs a name of its own. */
    readonly machine: string;
    readonly repositories: ReadonlyArray<OrchestrationV2ThreadHandoffRepository>;
  }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
  /** Puts the project folder's own files beside what is here. Replaces nothing. */
  readonly applyProjectFiles: (input: {
    readonly projectId: ProjectId;
    readonly uploadOwner: string;
    readonly machine: string;
    readonly attachmentId: string;
  }) => Effect.Effect<void, OrchestratorMcpFailure>;
}

interface HandoffImportDeps {
  /** An upload only its owner can use, and how to drop it. */
  readonly pendingUpload: (
    attachmentId: string,
    uploadOwner: string,
  ) => Effect.Effect<
    { readonly bundlePath: string; readonly cleanupPendingUpload: Effect.Effect<void> },
    OrchestratorMcpFailure
  >;
}

/** A machine's name as the end of a branch or folder name. */
const machineSuffix = (label: string) =>
  label
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "") || "moved";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const makeProjectHandoffImport = Effect.fnUntraced(function* ({
  pendingUpload,
}: HandoffImportDeps) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const copies = yield* ProjectCopies.ProjectCopies;
  const moves = yield* ProjectMoveStore.ProjectMoveStore;

  const readProject = Effect.fnUntraced(function* (projectId: ProjectId) {
    const project = Option.getOrUndefined(
      yield* projects
        .get(projectId)
        .pipe(Effect.mapError(() => refused("Could not read the project. Try moving again."))),
    );
    if (project === undefined) return yield* refused("The project was not found.");
    return project;
  });

  /** Whether everything that worked in this checkout has moved to another machine. */
  const isLeftBehind = Effect.fn("HandoffImport.isLeftBehind")(function* (worktreePath: string) {
    const folder = yield* taskFolders.find(worktreePath);
    const threadIds = yield* taskFolders.worktreeThreadIds(folder?.root ?? worktreePath);
    const shells = yield* Effect.forEach(threadIds, (id) => threads.getThreadShell(id));
    // A subagent's thread stays here, but it only worked for the thread that moved.
    const own = shells.filter(
      (shell) => shell !== null && shell.lineage.relationshipToParent !== "subagent",
    );
    return own.length > 0 && own.every((shell) => shell?.handoff?.state === "departed");
  });

  const applyRepositories: ProjectHandoffImport["applyRepositories"] = Effect.fn(
    "HandoffImport.applyRepositories",
  )(function* (input) {
    const uploads = yield* Effect.forEach(input.repositories, (repository) =>
      pendingUpload(repository.bundle.attachmentId, input.uploadOwner),
    );
    const cleanUploads = Effect.forEach(
      uploads,
      ({ cleanupPendingUpload }) => cleanupPendingUpload,
      { discard: true },
    );
    return yield* Effect.gen(function* () {
      const project = yield* readProject(input.projectId);
      const here = new Map(
        (yield* copies.repositories(project)).flatMap((repository) =>
          repository.key === null ? [] : [[repository.key, repository] as const],
        ),
      );
      const { worktreeSubmodules: submodules } = resolveProjectSettings(
        yield* settings.getSettings.pipe(
          Effect.mapError(() =>
            refused("Could not read server settings for this project. Try moving again."),
          ),
        ),
        input.projectId,
      ).settings;
      const branches = new Map<string, string | null>();
      const planned = yield* Effect.forEach(input.repositories, (sent, index) => {
        const repository = here.get(sent.key);
        if (repository === undefined) {
          return Effect.fail(refused(`${sent.name} is not in this project on this machine yet.`));
        }
        return Effect.succeed({
          path: repository.path,
          name: repository.name,
          apply: (worktreePath: string) =>
            git
              .apply({
                repoRoot: repository.path,
                worktreePath,
                handoffId: input.handoffId,
                bundlePath: uploads[index]!.bundlePath,
                branch: sent.bundle.branch,
                tip: sent.bundle.tip,
                snapshot: sent.bundle.snapshot,
                submodules,
                fenced: input.fenced,
                extras: sent.subagentBranches,
                onBranchTaken: {
                  suffix: machineSuffix(input.machine),
                  mayDetach: (target) =>
                    isLeftBehind(target).pipe(Effect.orElseSucceed(() => false)),
                  sentTips: (branch) =>
                    moves
                      .sentTips({ projectId: input.projectId, key: sent.key, branch })
                      .pipe(Effect.orElseSucceed(() => [])),
                },
              })
              .pipe(
                Effect.tap((applied) => Effect.sync(() => branches.set(sent.key, applied.branch))),
                Effect.mapError((error) => refused(`${sent.name}: ${error.message}`)),
              ),
        });
      });
      const { taskFolder, undo } = yield* taskFolders
        .receive({
          projectId: input.projectId,
          name:
            input.repositories.find(({ bundle }) => bundle.branch !== null)?.bundle.branch ??
            `handoff-${input.handoffId.slice(0, 8)}`,
          repositories: planned,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "TaskFolderError" ? refused(error.message) : error,
          ),
        );
      return {
        worktreePath: taskFolder.projectPath,
        // One name stands for the thread: the one it had, wherever a repository kept that.
        branch:
          input.repositories
            .map(({ key, bundle }) => ({ here: branches.get(key) ?? null, sent: bundle.branch }))
            .filter(({ here }) => here !== null)
            .toSorted(
              (left, right) => Number(right.here === right.sent) - Number(left.here === left.sent),
            )[0]?.here ?? null,
        renamedBranches: input.repositories.flatMap(({ key, name, bundle }) => {
          const branch = branches.get(key) ?? null;
          return branch === null || bundle.branch === null || branch === bundle.branch
            ? []
            : [
                {
                  repository: name,
                  branch: GitRefName.make(bundle.branch),
                  renamedTo: GitRefName.make(branch),
                },
              ];
        }),
        undo,
        commit: cleanUploads,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.tapError(() => cleanUploads));
  });

  const applyProjectFiles: ProjectHandoffImport["applyProjectFiles"] = Effect.fn(
    "HandoffImport.applyProjectFiles",
  )(function* (input) {
    const project = yield* readProject(input.projectId);
    const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(
      input.attachmentId,
      input.uploadOwner,
    );
    yield* Effect.gen(function* () {
      const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-project-files-" });
      yield* HandoffScratch.unpack(bundlePath, folder);
      yield* mergeProjectFiles(folder, project.workspaceRoot, machineSuffix(input.machine));
    }).pipe(
      Effect.scoped,
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure"
          ? refused(`The files in the project's folder did not arrive: ${error.message}`)
          : refused(
              "The files in the project's folder could not be written here. Leave them there, or free up space and try again.",
            ),
      ),
      Effect.ensuring(cleanupPendingUpload),
    );
  });

  return { applyRepositories, applyProjectFiles } satisfies ProjectHandoffImport;
});
