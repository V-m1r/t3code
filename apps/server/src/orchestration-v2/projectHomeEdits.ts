import type { HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** Claude Code's tools that write a file. The shell can too, and nothing here stops it. */
export const CLAUDE_EDIT_TOOLS = "Edit|MultiEdit|Write|NotebookEdit";

const REFUSAL =
  "T3 Code refused this edit, and nothing changed: a project's main thread does not edit its repositories, not through the shell either. Hand the change to a thread: t3_thread_send if one has this work, otherwise t3_thread_launch.";

/** This thread runs a project, so it hands changes to the project's repositories to other threads. */
export const isProjectHome = (policy: Pick<ProviderAdapterRuntimePolicy, "workspace">): boolean =>
  policy.workspace?.project?.isHome === true;

/** Whether one of `files` is in a repository of the project this thread runs, or in a worktree of one. */
export const isRefusedHomeEdit = Effect.fn("isRefusedHomeEdit")(function* (
  policy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
  files: ReadonlyArray<string>,
) {
  if (!isProjectHome(policy)) return false;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => undefined));

  /** Where a checkout keeps its history, which all its worktrees share. Undefined for a plain folder. */
  const historyOf = Effect.fnUntraced(function* (checkout: string) {
    const entry = path.join(checkout, ".git");
    // A linked worktree has a file here, which names `<history>/worktrees/<name>`.
    const target = yield* fileSystem.readFileString(entry).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    if (target === undefined) return yield* realPath(entry);
    const gitDir = path.resolve(checkout, target);
    const parent = path.dirname(gitDir);
    return yield* realPath(path.basename(parent) === "worktrees" ? path.dirname(parent) : gitDir);
  });

  const folders = (policy.workspace?.folders ?? []).filter((folder) => folder.isGitRepository);
  const repositories = yield* Effect.forEach(
    [...(policy.cwd === null ? [] : [policy.cwd]), ...folders.map((folder) => folder.path)],
    (folder) => Effect.all({ root: realPath(folder), history: historyOf(folder) }),
  );
  for (const file of files) {
    // A new file has no real path yet, and neither have the folders it brings.
    let place = path.resolve(policy.cwd ?? ".", file);
    let real = yield* realPath(place);
    while (real === undefined && path.dirname(place) !== place) {
      place = path.dirname(place);
      real = yield* realPath(place);
    }
    if (real === undefined) continue;
    const inside = real;
    if (
      repositories.some(
        ({ root, history }) =>
          root !== undefined && history !== undefined && isWithinRoot(path, inside, root),
      )
    )
      return true;
    for (let folder = real; ; folder = path.dirname(folder)) {
      const history = yield* historyOf(folder);
      if (history !== undefined) {
        if (repositories.some((repository) => repository.history === history)) return true;
        break;
      }
      if (path.dirname(folder) === folder) break;
    }
  }
  return false;
});

/** Claude Code's answer to a file tool of a project's main thread, in every permission mode. */
export const answerClaudeHomeEdit = Effect.fn("answerClaudeHomeEdit")(function* (
  policy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
  input: HookInput,
): Effect.fn.Return<HookJSONOutput, never, FileSystem.FileSystem | Path.Path> {
  if (input.hook_event_name !== "PreToolUse") return {};
  const path = yield* Path.Path;
  const { file_path, notebook_path } = (input.tool_input ?? {}) as Record<string, unknown>;
  const file = file_path ?? notebook_path;
  if (typeof file !== "string") return {};
  // Its memory is beside its transcript, which can itself be in a repository of the project.
  const notes = path.dirname(input.transcript_path);
  if (isWithinRoot(path, path.resolve(policy.cwd ?? ".", file), notes)) return {};
  if (!(yield* isRefusedHomeEdit(policy, [file]))) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: REFUSAL,
    },
  };
});

/** How a main thread's edit in Codex is answered without the user; undefined asks them as usual. */
export const codexHomeEditDecision = Effect.fnUntraced(function* (
  policy: ProviderAdapterRuntimePolicy,
  kinds:
    | Readonly<Record<string, { readonly type: string; readonly move_path?: string | null }>>
    | undefined,
) {
  if (!isProjectHome(policy)) return undefined;
  const files = Object.entries(kinds ?? {}).flatMap(([file, change]) =>
    change.type === "update" && change.move_path ? [file, change.move_path] : [file],
  );
  if (files.length === 0 || (yield* isRefusedHomeEdit(policy, files))) return "decline" as const;
  return policy.runtimeMode === "full-access" && policy.approvalPolicy === undefined
    ? ("accept" as const)
    : undefined;
});
