import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import {
  HandoffBranchDivergedError,
  type HandoffGitError,
  type HandoffGitStepError,
  HandoffNotARepositoryError,
} from "./HandoffGit.ts";

/** What a checkout holds that a remote does not. */
export interface HandoffWork {
  /** Files that differ from the last commit, untracked ones included. */
  readonly changedFiles: number;
  /** Commits on no remote. */
  readonly unpushed: boolean;
  /** About what one more checkout, and a whole clone, take on disk. */
  readonly checkoutBytes: number;
  readonly cloneBytes: number;
}

/**
 * How a project's move settles a branch that is taken where it arrives. Without it, a branch that
 * is checked out makes the work arrive detached, and one that differs refuses the move.
 */
export interface HandoffBranchRules {
  /** Ends the name of a branch that arrives beside another machine's work: `fix/login-macbook`. */
  readonly suffix: string;
  /** Whether every thread that uses this linked worktree has moved away, so it can let go. */
  readonly mayDetach: (worktreePath: string) => Effect.Effect<boolean>;
  /** The commits this branch was at each time it left this machine. */
  readonly sentTips: (branch: string) => Effect.Effect<ReadonlyArray<string>>;
}

/** What a project's move reads of a checkout, as part of `HandoffGit`. */
export interface ProjectHandoffGit {
  /** The Git folder `cwd` shares with every other checkout of its repository, if it is one. */
  readonly repositoryOf: (cwd: string) => Effect.Effect<string | null>;
  /** What `cwd` has that no remote does. Only reads. */
  readonly work: (cwd: string) => Effect.Effect<HandoffWork, HandoffGitError>;
}

type Git<A> = (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<A, HandoffGitStepError>;

/** How `HandoffGit` runs Git. */
interface HandoffGitDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly noHooksArgs: ReadonlyArray<string>;
  readonly git: (
    cwd: string,
    args: ReadonlyArray<string>,
    options: { readonly env?: NodeJS.ProcessEnv; readonly allowNonZeroExit?: boolean },
  ) => Effect.Effect<{ readonly exitCode: number; readonly stdout: string }, HandoffGitStepError>;
  readonly ok: Git<boolean>;
  readonly out: Git<string>;
  readonly outPath: Git<string>;
  readonly streamNullRecords: (
    cwd: string,
    args: ReadonlyArray<string>,
    onRecord: (record: string) => void,
  ) => Effect.Effect<unknown, HandoffGitStepError>;
  readonly commonDirOf: (cwd: string) => Effect.Effect<string, HandoffGitStepError>;
  readonly canPack: (cwd: string) => Effect.Effect<boolean>;
}

export const makeProjectHandoffGit = (deps: HandoffGitDeps) => {
  const {
    canPack,
    commonDirOf,
    fileSystem,
    git,
    noHooksArgs,
    ok,
    out,
    outPath,
    streamNullRecords,
  } = deps;

  const repositoryOf: ProjectHandoffGit["repositoryOf"] = (cwd) =>
    commonDirOf(cwd).pipe(Effect.orElseSucceed(() => null));

  const work: ProjectHandoffGit["work"] = Effect.fn("HandoffGit.work")(function* (cwd) {
    if (!(yield* canPack(cwd))) return yield* new HandoffNotARepositoryError({ cwd });
    const topLevel = yield* outPath(cwd, ["rev-parse", "--show-toplevel"]);
    let changedFiles = 0;
    let renamedFrom = false;
    // Optional locks stay off: this runs in the user's own checkouts too.
    yield* streamNullRecords(
      topLevel,
      [
        "--no-optional-locks",
        "-c",
        "status.showStash=false",
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
      ],
      (record) => {
        // A rename's old path is a record of its own.
        if (renamedFrom) renamedFrom = false;
        else if (record !== "" && !record.startsWith("#")) {
          changedFiles++;
          renamedFrom = record.startsWith("2 ");
        }
      },
    );
    const unpushed =
      (yield* out(topLevel, ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"])) !== "";
    let checkoutBytes = 0;
    yield* streamNullRecords(topLevel, ["ls-tree", "-r", "-l", "-z", "HEAD"], (record) => {
      const size = Number(/^\S+ blob \S+ +(\d+)\t/.exec(record)?.[1] ?? 0);
      checkoutBytes += size;
    });
    const packedKib = Number(
      /^size-pack: (\d+)$/m.exec(yield* out(topLevel, ["count-objects", "-v"]))?.[1] ?? 0,
    );
    return {
      changedFiles,
      unpushed,
      checkoutBytes,
      cloneBytes: packedKib * 1024 + checkoutBytes,
    };
  });

  /**
   * Puts arriving work on `branch`, or beside it under a name of its own when somebody here has it
   * checked out or both sides have new commits. Never merges and never overwrites. Call it under
   * the repository's lock.
   */
  const claimBranch = Effect.fn("HandoffGit.claimBranch")(function* (
    handoffId: string,
    rules: HandoffBranchRules,
    input: {
      readonly repoRoot: string;
      readonly branch: string;
      readonly commit: string;
      readonly env: NodeJS.ProcessEnv;
      readonly undo: Array<Effect.Effect<void>>;
    },
  ) {
    const { branch, commit, env, repoRoot, undo } = input;
    const ref = `refs/heads/${branch}`;
    const run = (cwd: string, args: ReadonlyArray<string>) =>
      git(cwd, [...noHooksArgs, ...args], { env });
    /** Changes a ref and registers how to change it back, in one step an interrupt cannot split. */
    const step = (
      cwd: string,
      args: ReadonlyArray<string>,
      back: { readonly cwd?: string; readonly args: ReadonlyArray<string> },
    ) =>
      Effect.uninterruptible(
        run(cwd, args).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              undo.push(run(back.cwd ?? cwd, back.args).pipe(Effect.ignore));
            }),
          ),
        ),
      );
    const existing = yield* git(repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
      allowNonZeroExit: true,
    });
    const previous = existing.exitCode === 0 ? existing.stdout.trim() : null;
    const holders: Array<string> = [];
    let worktree = "";
    let listed = 0;
    let mainHolds = false;
    yield* streamNullRecords(repoRoot, ["worktree", "list", "--porcelain", "-z"], (field) => {
      if (field.startsWith("worktree ")) {
        worktree = field.slice("worktree ".length);
        listed++;
      } else if (field === `branch ${ref}`) {
        // Git lists the main worktree first. That one is the user's, never a thread's own.
        if (listed === 1) mainHolds = true;
        else holders.push(worktree);
      }
    });
    // Also when it still is exactly what left here: then it was only rewritten over there.
    const mayFollow =
      previous === null ||
      previous === commit ||
      (yield* ok(repoRoot, ["merge-base", "--is-ancestor", previous, commit])) ||
      (yield* rules.sentTips(branch)).includes(previous);
    // Git keeps a worktree whose folder was deleted or is on an unplugged drive, and cannot run there.
    const letsGo =
      !mainHolds &&
      mayFollow &&
      (yield* Effect.forEach(holders, (holder) =>
        fileSystem.exists(holder).pipe(
          Effect.orElseSucceed(() => false),
          Effect.flatMap((exists) => (exists ? rules.mayDetach(holder) : Effect.succeed(false))),
        ),
      )).every((detaches) => detaches);
    if (letsGo && previous !== null) {
      for (const holder of holders) {
        // Writes `HEAD` alone, so the checkout's files, index and any merge in it stay as they are.
        yield* step(holder, ["update-ref", "--no-deref", "HEAD", previous], {
          args: ["symbolic-ref", "HEAD", ref],
        });
      }
    }
    if (letsGo) {
      if (previous === commit) return branch;
      if (
        previous !== null &&
        !(yield* ok(repoRoot, ["merge-base", "--is-ancestor", previous, commit]))
      ) {
        const kept = `refs/t3code/before-move/${handoffId}/${branch}`;
        yield* step(repoRoot, ["update-ref", kept, previous], {
          args: ["update-ref", "-d", kept, previous],
        });
      }
      yield* step(repoRoot, ["update-ref", ref, commit, previous ?? ""], {
        args:
          previous === null
            ? ["update-ref", "-d", ref, commit]
            : ["update-ref", ref, previous, commit],
      });
      return branch;
    }
    for (let attempt = 1; ; attempt++) {
      const own = `${branch}-${rules.suffix}${attempt === 1 ? "" : `-${attempt}`}`;
      if (!(yield* ok(repoRoot, ["check-ref-format", `refs/heads/${own}`]))) {
        return yield* new HandoffBranchDivergedError({ branch });
      }
      const taken = yield* ok(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${own}`]);
      if (taken) continue;
      yield* step(repoRoot, ["update-ref", `refs/heads/${own}`, commit, ""], {
        args: ["update-ref", "-d", `refs/heads/${own}`, commit],
      });
      return own;
    }
  });

  return { repositoryOf, work, claimBranch };
};
