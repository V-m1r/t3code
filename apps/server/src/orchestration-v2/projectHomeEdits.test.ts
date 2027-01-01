import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { answerClaudeHomeEdit, isRefusedHomeEdit } from "./projectHomeEdits.ts";

it.effect("refuses a main thread's edits in the project's repositories and their worktrees", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-home-edits-" });
    const at = (...parts: ReadonlyArray<string>) => path.join(root, ...parts);
    const folder = (...parts: ReadonlyArray<string>) =>
      fs.makeDirectory(at(...parts), { recursive: true });
    // What Git leaves on disk: a folder in a checkout, a file in a linked worktree.
    yield* folder("api", ".git", "worktrees", "fix");
    yield* folder("api", "src");
    yield* folder("trees", "fix", "api");
    yield* fs.writeFileString(
      at("trees", "fix", "api", ".git"),
      `gitdir: ${at("api", ".git", "worktrees", "fix")}\n`,
    );
    yield* folder("elsewhere", ".git");
    yield* folder("acme");
    yield* fs.symlink(at("api"), at("acme", "linked"));
    yield* folder("api", "claude", "projects", "acme", "memory");

    const policy = (isHome: boolean) => ({
      cwd: at("acme"),
      workspace: {
        folders: [{ name: "api", path: at("api"), isGitRepository: true }],
        extraRoots: [at("api")],
        project: { title: "Acme", instructions: "", isHome },
      },
    });
    const refused = (file: string, isHome = true) => isRefusedHomeEdit(policy(isHome), [file]);
    expect(yield* refused(at("api", "src", "new", "deep.ts"))).toBe(true);
    expect(yield* refused(at("trees", "fix", "api", "index.ts"))).toBe(true);
    expect(yield* refused("linked/readme.md")).toBe(true);
    expect(yield* refused("notes.md")).toBe(false);
    expect(yield* refused(at("elsewhere", "index.ts"))).toBe(false);
    expect(yield* refused(at("api", "src", "index.ts"), false)).toBe(false);

    const claude = (tool_input: object) =>
      answerClaudeHomeEdit(policy(true), {
        hook_event_name: "PreToolUse",
        session_id: "session",
        transcript_path: at("api", "claude", "projects", "acme", "session.jsonl"),
        cwd: at("acme"),
        tool_name: "Write",
        tool_input,
        tool_use_id: "tool",
      });
    expect(yield* claude({ file_path: at("api", "src", "index.ts") })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(yield* claude({ notebook_path: at("api", "a.ipynb") })).toHaveProperty(
      "hookSpecificOutput",
    );
    // Its memory folder, here inside a repository of the project.
    const memory = at("api", "claude", "projects", "acme", "memory", "MEMORY.md");
    expect(yield* claude({ file_path: memory })).toEqual({});
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
