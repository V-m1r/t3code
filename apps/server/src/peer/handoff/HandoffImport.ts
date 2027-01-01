import { GitRefName, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadHandoffRepository } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectCopies from "../../project/ProjectCopies.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffScratch from "./HandoffScratch.ts";
import * as ProjectMoveStore from "./ProjectMoveStore.ts";

export const UPLOAD_OWNER_REFUSAL = "Only the caller that prepared a pending upload can import it.";

/** A move spends its pending upload once, only when creating the destination thread. */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly destination: (
      input: OrchestratorMcpThreadImportInput,
      uploadOwner: string,
    ) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly workspace?: (
          threadId: ThreadId,
        ) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
      },
      OrchestratorMcpFailure,
      ManagedProjectFolders.ManagedProjectFolders
    >;
    readonly applyBundle: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
    /** The same for a thread that works in several repositories: one task folder with each. */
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
>()("t3/peer/handoff/HandoffImport") {}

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

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const copies = yield* ProjectCopies.ProjectCopies;
  const moves = yield* ProjectMoveStore.ProjectMoveStore;

  const pendingUpload = Effect.fn("HandoffImport.pendingUpload")(function* (
    attachmentId: string,
    uploadOwner: string,
  ) {
    if (parseThreadSegmentFromAttachmentId(attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The file must be a pending upload from t3_attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(attachmentId, uploadOwner)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: UPLOAD_OWNER_REFUSAL,
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (bundlePath === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The upload was not found. Upload it again.",
      });
    }
    const cleanupPendingUpload = deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(attachmentId)),
    );
    return { bundlePath, cleanupPendingUpload };
  });

  const destination: HandoffImport["Service"]["destination"] = Effect.fn(
    "HandoffImport.destination",
  )(function* (input, uploadOwner) {
    const { scratch } = input;
    if (scratch === undefined) {
      if (input.projectId === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A move needs a project or a No project folder.",
        });
      return { projectId: input.projectId };
    }
    if (
      input.projectId !== undefined ||
      input.bundle !== undefined ||
      input.worktreePath !== undefined ||
      input.branch !== undefined ||
      input.subagentBranches !== undefined ||
      input.repositories !== undefined ||
      input.home !== undefined
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A No project move picks its own folder and cannot include a Git checkout.",
      });
    }
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const unavailable = (error: ManagedProjectFolders.ScratchError) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    const { projectId } = yield* folders.ensureScratchProject.pipe(Effect.mapError(unavailable));
    const workspace = Effect.fn("HandoffImport.applyScratch")(function* (threadId: ThreadId) {
      const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(scratch, uploadOwner);
      return yield* Effect.gen(function* () {
        const folder = yield* folders
          .folderForThread({ projectId, threadId, text: input.title })
          .pipe(Effect.mapError(unavailable));
        if (Option.isNone(folder))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Could not create a No project folder.",
          });
        const undo = fileSystem.remove(folder.value, { recursive: true }).pipe(Effect.ignore);
        yield* HandoffScratch.unpack(bundlePath, folder.value).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.onError(() => undo),
        );
        return {
          worktreePath: folder.value,
          branch: null,
          undo,
          commit: cleanupPendingUpload,
        } satisfies ThreadImportService.ImportedWorkspace;
      }).pipe(Effect.tapError(() => cleanupPendingUpload));
    });
    return { projectId, workspace };
  });

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(
      input.bundle.attachmentId,
      input.uploadOwner,
    );
    return yield* Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the settings read error is not shown to the agent
            new OrchestratorMcpFailure({
              // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
              code: "invalid_request",
              message: "Could not read server settings for this project. Try moving again.",
            }),
        ),
      );
      const worktreesSetting = currentSettings.worktreesDirectory;
      const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
        .worktreeSubmodules;
      const parent = resolveWorktreesDirectory(
        worktreesSetting,
        config.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parent === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "This environment's worktree location is not usable. Fix it in Settings → Storage.",
        });
      }
      // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
      // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
      const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
      const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
      const applied = yield* git
        .apply({
          repoRoot: input.repoRoot,
          worktreePath: path.join(parent, path.basename(input.repoRoot), name),
          handoffId: input.handoffId,
          bundlePath,
          branch: input.bundle.branch,
          tip: input.bundle.tip,
          snapshot: input.bundle.snapshot,
          submodules,
          fenced: input.fenced,
          extras: input.subagentBranches,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                // Git setup failures occur before the imported thread is written.
                code: "invalid_request",
                message: error.message,
              }),
          ),
        );
      return {
        worktreePath: applied.worktreePath,
        branch: applied.branch,
        undo: applied.undo,
        commit: cleanupPendingUpload,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.tapError(() => cleanupPendingUpload));
  });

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

  const applyRepositories: HandoffImport["Service"]["applyRepositories"] = Effect.fn(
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

  const applyProjectFiles: HandoffImport["Service"]["applyProjectFiles"] = Effect.fn(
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
      yield* HandoffScratch.mergeProjectFiles(
        folder,
        project.workspaceRoot,
        machineSuffix(input.machine),
      );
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

  return HandoffImport.of({ applyBundle, applyRepositories, applyProjectFiles, destination });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
