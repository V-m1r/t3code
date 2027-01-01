// oxlint-disable effecttsgo/node-builtin-import -- Effect's FileSystem has no statfs
import * as NodeFSP from "node:fs/promises";

import {
  CommandId,
  type EnvironmentId,
  ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { repositoryCloneUrl } from "@t3tools/shared/repositoryProjects";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { ProjectCopy, ProjectTrackedFolder } from "@t3tools/contracts/project";
import type {
  ProjectDestination,
  ProjectDestinationInput,
  ProjectDestinationRepository,
  ProjectMoveRepository,
} from "@t3tools/contracts/projectMove";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectMoveStore from "../peer/handoff/ProjectMoveStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

/** Free space where a path is, or null when the file system does not say. */
export const FreeBytes = Context.Reference<(target: string) => Effect.Effect<number | null>>(
  "t3/project/ProjectCopies/FreeBytes",
  {
    defaultValue: () => (target) =>
      Effect.promise(() =>
        NodeFSP.statfs(target).then(
          (stats) => stats.bavail * stats.bsize,
          () => null,
        ),
      ),
  },
);

export class ProjectCopiesError extends Schema.TaggedError<ProjectCopiesError>()(
  "ProjectCopiesError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

/** A Git folder of a project, with the name another machine finds it by. */
export interface CopyRepository {
  /** Null without a remote that names it. */
  readonly key: string | null;
  readonly name: string;
  readonly path: string;
  readonly cloneUrl: string | null;
  readonly hasEnvFile: boolean;
}

const ENV_FILE = /^\.env(?:\.(?!example$|sample$|template$|dist$).+)?$/i;

/** A folder name for a project or repository, as the user knows it. */
const folderNameOf = (title: string) =>
  title
    .replaceAll(/[\\/:*?"<>|\p{Cc}]+/gu, "-")
    .replaceAll(/^[.\s-]+|[.\s-]+$/g, "")
    .slice(0, 80)
    .trim() || "project";

/**
 * One project on several machines: each keeps an ordinary project with its own folder and clones,
 * and the records name each other as copies. Only one of them has the main thread.
 */
export class ProjectCopies extends Context.Service<
  ProjectCopies,
  {
    /** The Git folders a project works in. */
    readonly repositories: (project: {
      readonly workspaceRoot: string;
      readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
    }) => Effect.Effect<ReadonlyArray<CopyRepository>>;
    /**
     * What this machine has for a project of another one. With `prepare` it also makes the copy
     * and starts the clones it lacks; ask again until none is cloning. It never changes, resets
     * or deletes a clone that is already here.
     */
    readonly destination: (
      input: ProjectDestinationInput,
    ) => Effect.Effect<ProjectDestination, ProjectCopiesError>;
    /** Fails when the copy here has a main thread of its own. */
    readonly mayTakeHome: (projectId: ProjectId) => Effect.Effect<void, ProjectCopiesError>;
    /** Makes an arrived thread the main one here, and nobody else's. Safe to repeat. */
    readonly takeHome: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly from: EnvironmentId;
    }) => Effect.Effect<void, ProjectCopiesError>;
    /** Adds or updates the copy on another machine. `homeLeft`: the main thread went there. */
    readonly remember: (input: {
      readonly projectId: ProjectId;
      readonly copy: ProjectCopy;
      readonly homeLeft?: ThreadId | undefined;
      readonly commandId: string;
    }) => Effect.Effect<void, ProjectCopiesError>;
    /** The copy on that machine has no main thread any more, or is not there at all. */
    readonly homeGone: (input: {
      readonly projectId: ProjectId;
      readonly environmentId: EnvironmentId;
      readonly copyGone: boolean;
    }) => Effect.Effect<void, ProjectCopiesError>;
  }
>()("t3/project/ProjectCopies") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* ProjectStore.ProjectStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const managed = yield* ManagedProjectFolders.ManagedProjectFolders;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const links = yield* PeerLinks.PeerLinks;
  const moves = yield* ProjectMoveStore.ProjectMoveStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const freeBytes = yield* FreeBytes;
  // Two machines, or one asking twice, must not make two copies or clones of one thing.
  const preparing = yield* Semaphore.make(1);
  /** Clones started here, by the repository's key, until their project has its identity. */
  const clones = new Map<string, ProjectId>();

  const unavailable = (detail: string) => (cause: unknown) =>
    new ProjectCopiesError({ detail, cause });
  const projectsUnreadable = unavailable("T3 Code could not read the projects on this machine.");

  const identityOf = (folder: string) =>
    identities.resolve(folder).pipe(Effect.orElseSucceed(() => null));
  const isRepository = (folder: string) =>
    fileSystem.exists(path.join(folder, ".git")).pipe(Effect.orElseSucceed(() => false));
  const hasEnvFile = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(
      Effect.map((names) => names.some((name) => ENV_FILE.test(name))),
      Effect.orElseSucceed(() => false),
    );

  const repositories: ProjectCopies["Service"]["repositories"] = Effect.fn(
    "ProjectCopies.repositories",
  )(function* (project) {
    const folders = yield* projectFolders({
      workspaceRoot: project.workspaceRoot,
      trackedFolders: project.trackedFolders ?? [],
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const found = yield* Effect.forEach(
      folders,
      ({ name, path: folder }) =>
        Effect.gen(function* () {
          if (!(yield* isRepository(folder))) return null;
          const identity = yield* identityOf(folder);
          return {
            key: identity === null ? null : repositoryGroupingKeyOf(identity),
            name,
            path: folder,
            cloneUrl: identity === null ? null : repositoryCloneUrl(identity),
            hasEnvFile: yield* hasEnvFile(folder),
          } satisfies CopyRepository;
        }),
      { concurrency: 4 },
    );
    return found.filter((repository) => repository !== null);
  });

  /** This machine's checkouts of a repository, the best first. */
  const checkoutsByKey = Effect.fn("ProjectCopies.checkoutsByKey")(function* (
    wanted: ReadonlyArray<ProjectMoveRepository>,
  ) {
    const rows = yield* store.list().pipe(Effect.mapError(projectsUnreadable));
    const byKey = new Map<string, Array<{ readonly path: string; readonly rank: number }>>();
    const names = new Map(wanted.map(({ key, name }) => [key, name.toLowerCase()]));
    yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          const root = row.workspaceRoot;
          // A project can also open a folder inside a repository; only a whole one is a checkout.
          const entry = yield* fileSystem.stat(path.join(root, ".git")).pipe(Effect.option);
          if (Option.isNone(entry)) return;
          const identity = yield* identityOf(root);
          const key = identity === null ? undefined : repositoryGroupingKeyOf(identity);
          const name = key === undefined ? undefined : names.get(key);
          if (key === undefined || name === undefined) return;
          const rank =
            (row.archivedAt === null ? 0 : 4) +
            // A linked worktree is somebody's branch, not the clone itself.
            (entry.value.type === "Directory" ? 0 : 2) +
            (path.basename(root).toLowerCase() === name ? 0 : 1);
          byKey.set(key, [...(byKey.get(key) ?? []), { path: root, rank }]);
        }),
      { concurrency: 4, discard: true },
    );
    return new Map(
      [...byKey].map(([key, found]) => [
        key,
        found.toSorted((left, right) => left.rank - right.rank)[0]!.path,
      ]),
    );
  });

  const freeFolder = Effect.fnUntraced(function* (name: string) {
    const root = managed.namedProjectsRoot;
    yield* fileSystem
      .makeDirectory(root, { recursive: true })
      .pipe(Effect.mapError(unavailable("T3 Code could not make its projects folder.")));
    for (let attempt = 1; ; attempt++) {
      const folder = path.join(
        root,
        attempt === 1 ? folderNameOf(name) : `${folderNameOf(name)}-${attempt}`,
      );
      const taken = yield* fileSystem.exists(folder).pipe(Effect.orElseSucceed(() => true));
      if (!taken) return folder;
    }
  });

  const startClone = Effect.fn("ProjectCopies.startClone")(function* (
    repository: ProjectMoveRepository & { readonly cloneUrl: string },
  ) {
    const projectId = ProjectId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const started = yield* tracker
      .start(
        {
          projectId,
          title: repository.name,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          remoteUrl: repository.cloneUrl,
          destinationPath: yield* freeFolder(repository.name),
        },
        {
          quiet: true,
          createProject: (project) =>
            projects
              .create({
                commandId: CommandId.make(`project-clone-create:${project.projectId}`),
                projectId: project.projectId,
                title: project.title,
                workspaceRoot: project.workspaceRoot,
                createWorkspaceRootIfMissing: true,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((cause) =>
                  cause._tag === "ProjectConflictError"
                    ? cause
                    : new OrchestrationDispatchCommandError({
                        message: "Failed to create clone project.",
                        cause,
                      }),
                ),
              ),
          onCloned: (clone) =>
            projects.finishClone(clone).pipe(Effect.asVoid, Effect.ignoreCause({ log: true })),
        },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectCopiesError({
              detail: "detail" in cause ? cause.detail : cause.message,
              cause,
            }),
        ),
      );
    clones.set(repository.key, started.projectId);
    return started.cwd;
  });

  const repositoryState = Effect.fn("ProjectCopies.repositoryState")(function* (
    repository: ProjectMoveRepository,
    folder: string | undefined,
    prepare: boolean,
  ) {
    const { key, name } = repository;
    const cloning = clones.get(key);
    const clone = cloning === undefined ? null : yield* tracker.get(cloning);
    if (clone?.phase === "running") {
      return {
        key,
        name,
        state: "cloning",
        path: clone.destinationPath,
        percent: clone.percent,
        hasEnvFile: false,
      } as const;
    }
    if (folder !== undefined) {
      clones.delete(key);
      return {
        key,
        name,
        state: "ready",
        path: folder,
        hasEnvFile: yield* hasEnvFile(folder),
      } as const;
    }
    if (clone !== null && clone.phase !== "done") {
      // Said once: the next time it is asked for, it is tried again.
      if (prepare) clones.delete(key);
      return {
        key,
        name,
        state: "failed",
        error: clone.error ?? "Cloning was stopped.",
        hasEnvFile: false,
      } as const;
    }
    const { cloneUrl } = repository;
    if (cloneUrl === null) return { key, name, state: "missing", hasEnvFile: false } as const;
    if (!prepare) return { key, name, state: "clone", hasEnvFile: false } as const;
    // Done, but its project does not carry its identity yet.
    if (clone?.phase === "done") {
      return {
        key,
        name,
        state: "cloning",
        path: clone.destinationPath,
        percent: 100,
        hasEnvFile: false,
      } as const;
    }
    return yield* startClone({ ...repository, cloneUrl }).pipe(
      Effect.map(
        (folder) =>
          ({
            key,
            name,
            state: "cloning",
            path: folder,
            percent: null,
            hasEnvFile: false,
          }) as const,
      ),
      Effect.catch((error) =>
        Effect.succeed({
          key,
          name,
          state: "failed",
          error: error.message.slice(0, 1_000),
          hasEnvFile: false,
        } as const),
      ),
    );
  });

  const providerProblems = Effect.fnUntraced(function* (
    instanceIds: ProjectDestinationInput["providerInstanceIds"],
  ) {
    const known = yield* providers.getProviders;
    return instanceIds.flatMap((instanceId) => {
      const provider = known.find((candidate) => candidate.instanceId === instanceId);
      const problem =
        provider === undefined
          ? ("missing" as const)
          : !provider.enabled
            ? ("disabled" as const)
            : !provider.installed
              ? ("not-installed" as const)
              : provider.auth.status === "unauthenticated"
                ? ("signed-out" as const)
                : undefined;
      return problem === undefined ? [] : [{ instanceId, problem }];
    });
  });

  const copyOf = (
    source: NonNullable<ProjectDestinationInput["source"]>,
  ): Effect.Effect<ProjectStore.ProjectRow | undefined, ProjectCopiesError> =>
    store.list().pipe(
      Effect.map((rows) =>
        rows.find((row) =>
          row.copies.some(
            (copy) =>
              copy.environmentId === source.environmentId && copy.projectId === source.projectId,
          ),
        ),
      ),
      Effect.mapError(projectsUnreadable),
    );

  /** The copy's own main thread, unless that thread moved away or is gone. */
  const liveHome = Effect.fnUntraced(function* (row: ProjectStore.ProjectRow | undefined) {
    if (row === undefined || row.homeThreadId === null) return null;
    const home = yield* threads
      .getThreadShell(row.homeThreadId)
      .pipe(Effect.mapError(unavailable("T3 Code could not read the project's main thread.")));
    return home === null || home.deletedAt !== null || home.handoff?.state === "departed"
      ? null
      : home.id;
  });

  const makeCopy = Effect.fn("ProjectCopies.makeCopy")(function* (
    source: NonNullable<ProjectDestinationInput["source"]>,
  ) {
    const projectId = ProjectId.make(yield* random.uuidV4().pipe(Effect.orDie));
    yield* projects
      .create({
        commandId: CommandId.make(`project-copy:${projectId}`),
        projectId,
        title: source.title,
        workspaceRoot: yield* freeFolder(source.title),
        createWorkspaceRootIfMissing: true,
        ...(source.instructions === undefined ? {} : { instructions: source.instructions }),
        copies: [
          {
            environmentId: source.environmentId,
            projectId: source.projectId,
            label: source.label,
            ...(source.os === undefined ? {} : { os: source.os }),
            homeThreadId: source.homeThreadId,
          },
        ],
      })
      .pipe(Effect.mapError(unavailable("T3 Code could not make the project on this machine.")));
    return projectId;
  });

  /** Brings the copy in step with the machine that has the main thread. */
  const updateCopy = Effect.fn("ProjectCopies.updateCopy")(function* (
    projectId: ProjectId,
    source: NonNullable<ProjectDestinationInput["source"]>,
    repositoriesHere: ReadonlyArray<ProjectDestinationRepository>,
  ) {
    const row = Option.getOrUndefined(
      yield* store.get(projectId).pipe(Effect.mapError(projectsUnreadable)),
    );
    if (row === undefined) return;
    const real = (folder: string) =>
      fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
    const tracked = new Set(yield* Effect.forEach(row.trackedFolders, ({ path }) => real(path)));
    const trackFolders: Array<ProjectTrackedFolder> = [];
    for (const repository of repositoriesHere) {
      // One that is still being cloned may end up in another folder.
      if (repository.state !== "ready" || repository.path === undefined) continue;
      if (tracked.has(yield* real(repository.path))) continue;
      trackFolders.push({ path: repository.path, name: repository.name });
    }
    const instructions = source.instructions ?? "";
    const copy: ProjectCopy = {
      environmentId: source.environmentId,
      projectId: source.projectId,
      label: source.label,
      ...(source.os === undefined ? {} : { os: source.os }),
      homeThreadId: source.homeThreadId,
    };
    const known = row.copies.find((entry) => entry.environmentId === source.environmentId);
    const sameCopy =
      known?.projectId === copy.projectId &&
      known.label === copy.label &&
      known.os === copy.os &&
      known.homeThreadId === copy.homeThreadId;
    if (
      trackFolders.length === 0 &&
      sameCopy &&
      row.title === source.title &&
      row.instructions === instructions &&
      row.archivedAt === null &&
      Equal.equals(row.projectIcon, source.icon ?? null)
    )
      return;
    yield* projects
      .update({
        commandId: CommandId.make(`project-copy-update:${yield* random.uuidV4()}`),
        projectId,
        title: source.title,
        instructions,
        projectIcon: source.icon ?? null,
        archived: false,
        ...(trackFolders.length === 0 ? {} : { trackFolders }),
        copies: (current) => [
          ...current.filter((entry) => entry.environmentId !== copy.environmentId),
          copy,
        ],
      })
      .pipe(Effect.mapError(unavailable("T3 Code could not update the project on this machine.")));
  });

  const destination: ProjectCopies["Service"]["destination"] = Effect.fn(
    "ProjectCopies.destination",
  )(function* (input) {
    const { source } = input;
    const prepare = input.prepare === true;
    const look = Effect.gen(function* () {
      const existing = source === undefined ? undefined : yield* copyOf(source);
      const home = yield* liveHome(existing);
      const trackedHere = new Map(
        existing === undefined
          ? []
          : (yield* repositories(existing)).flatMap(({ key, path: folder }) =>
              key === null ? [] : [[key, folder] as const],
            ),
      );
      const checkouts = yield* checkoutsByKey(
        input.repositories.filter(({ key }) => !trackedHere.has(key)),
      );
      // A project that has its own main thread here is not this one to change.
      const mayPrepare = prepare && home === null;
      const states = yield* Effect.forEach(input.repositories, (repository) =>
        repositoryState(
          repository,
          trackedHere.get(repository.key) ?? checkouts.get(repository.key),
          mayPrepare,
        ),
      );
      let projectId = existing?.projectId ?? null;
      if (mayPrepare && source !== undefined) {
        projectId ??= yield* makeCopy(source);
        yield* updateCopy(projectId, source, states);
      }
      return { projectId, home, states };
    });
    const { projectId, home, states } = yield* prepare ? preparing.withPermit(look) : look;
    const link =
      source === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* links
              .get(source.environmentId)
              .pipe(Effect.orElseSucceed(() => Option.none<never>())),
          );
    const now = yield* DateTime.now;
    return {
      projectId,
      homeThreadId: home,
      os: (yield* environment.getDescriptor).platform.os,
      repositories: states,
      providerProblems: yield* providerProblems(input.providerInstanceIds),
      freeBytes: yield* freeBytes(config.baseDir),
      linkBack:
        link === undefined || DateTime.isLessThanOrEqualTo(link.expiresAt, now)
          ? null
          : link.access,
      moving:
        projectId !== null &&
        Option.isSome(
          yield* moves
            .underWay(projectId)
            .pipe(Effect.mapError((cause) => unavailable(cause.message)(cause))),
        ),
    } satisfies ProjectDestination;
  });

  const homeHere = Effect.fnUntraced(function* (projectId: ProjectId) {
    return yield* liveHome(
      Option.getOrUndefined(yield* store.get(projectId).pipe(Effect.mapError(projectsUnreadable))),
    );
  });
  const taken = new ProjectCopiesError({
    detail: "This project already has a main thread on this machine.",
  });

  const mayTakeHome: ProjectCopies["Service"]["mayTakeHome"] = (projectId) =>
    Effect.flatMap(homeHere(projectId), (home) =>
      home === null ? Effect.void : Effect.fail(taken),
    );

  const takeHome: ProjectCopies["Service"]["takeHome"] = Effect.fn("ProjectCopies.takeHome")(
    function* ({ projectId, threadId, from }) {
      const commandId = CommandId.make(`project-copy-home:${threadId}`);
      // Once per thread: a late repeat cannot bring back a main thread that has moved on.
      if (yield* threads.hasAcceptedReceipt(commandId)) return;
      const other = yield* homeHere(projectId);
      if (other !== null && other !== threadId) return yield* taken;
      yield* projects
        .update({
          commandId,
          projectId,
          homeThreadId: threadId,
          copies: (current) =>
            current.map((copy) =>
              copy.environmentId === from ? { ...copy, homeThreadId: null } : copy,
            ),
        })
        .pipe(
          Effect.mapError(unavailable("T3 Code could not make this the project's main thread.")),
        );
    },
  );

  const remember: ProjectCopies["Service"]["remember"] = Effect.fn("ProjectCopies.remember")(
    function* ({ projectId, copy, homeLeft, commandId }) {
      yield* projects
        .update({
          commandId: CommandId.make(commandId),
          projectId,
          ...(homeLeft === undefined ? {} : { homeThreadId: null }),
          copies: (current) => [
            ...current.filter((entry) => entry.environmentId !== copy.environmentId),
            copy,
          ],
        })
        .pipe(Effect.mapError(unavailable("T3 Code could not save where the project's copy is.")));
    },
  );

  const homeGone: ProjectCopies["Service"]["homeGone"] = Effect.fn("ProjectCopies.homeGone")(
    function* ({ projectId, environmentId, copyGone }) {
      yield* projects
        .update({
          commandId: CommandId.make(`project-copy-home-gone:${yield* random.uuidV4()}`),
          projectId,
          copies: (current) =>
            current.flatMap((copy) =>
              copy.environmentId !== environmentId
                ? [copy]
                : copyGone
                  ? []
                  : [{ ...copy, homeThreadId: null }],
            ),
        })
        .pipe(Effect.mapError(unavailable("T3 Code could not save where the project's copy is.")));
    },
  );

  return ProjectCopies.of({
    repositories,
    destination,
    mayTakeHome,
    takeHome,
    remember,
    homeGone,
  });
});

export const layer = Layer.effect(ProjectCopies, make);
