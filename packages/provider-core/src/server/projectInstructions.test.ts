import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { stripT3PromptInstructions } from "./orchestrationInstructions.ts";
import type * as ProviderAdapter from "./ProviderAdapter.ts";
import { buildProjectInstructions } from "./projectInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

type ProjectText = NonNullable<
  NonNullable<ProviderAdapter.ProviderAdapterRuntimePolicy["workspace"]>["project"]
>;

describe("buildProjectInstructions", () => {
  it("tells the hub of a project on two machines where the other copy is, and no one else", () => {
    const text = (isHome: boolean) =>
      buildRuntimeInstructions({
        harness: "Codex",
        runtimePolicy: {
          cwd: "/work",
          workspace: {
            folders: [],
            extraRoots: [],
            project: {
              title: "Acme",
              instructions: "",
              isHome,
              copies: [
                {
                  environmentId: EnvironmentId.make("mac"),
                  projectId: ProjectId.make("acme-mac"),
                  label: "MacBook",
                  os: "darwin",
                  homeThreadId: null,
                },
              ],
            },
          },
        },
      });
    const hub = text(true);
    assert.include(
      hub,
      'also on "MacBook" (environmentId mac, projectId acme-mac; macOS, with the iOS simulator)',
    );
    assert.include(hub, "call `t3_thread_handoff`");
    assert.isBelow(new TextEncoder().encode(hub).length, 4000);
    assert.notInclude(text(false), "MacBook");
  });

  const text = (project: Omit<ProjectText, "title">) =>
    buildRuntimeInstructions({
      harness: "Codex",
      runtimePolicy: {
        cwd: "/work",
        workspace: { folders: [], extraRoots: [], project: { title: "Acme", ...project } },
      },
    });

  // Most agents get a changed text as one more message and keep the old one above it.
  it("says that it replaces what the conversation holds, also when nothing takes its place", () => {
    assert.include(text({ instructions: "", isHome: true }), "any earlier version of this role");
    assert.include(
      text({ instructions: "Be brief.", isHome: false, instructionsChanged: true }),
      "changed the project's instructions",
    );
    const former = text({
      instructions: "",
      isHome: false,
      wasHome: true,
      instructionsChanged: true,
    });
    assert.include(former, 'not the hub of the project "Acme" now');
    assert.include(former, "removed the project's instructions during this conversation");
    assert.equal(stripT3PromptInstructions(`Fix the login\n\n${former}`).trim(), "Fix the login");
  });

  it("gives the project's instructions to every thread and the home role to one", () => {
    const worker = text({ instructions: "Start from main.", isHome: false });
    assert.isTrue(
      worker.endsWith("<project_instructions>\nStart from main.\n</project_instructions>"),
    );
    assert.notInclude(worker, "<project_home>");
    const home = text({ instructions: "", isHome: true });
    assert.include(home, 'hub of the project "Acme"');
    assert.notInclude(home, "<project_instructions>");
    // A path would lead a thread out of its own worktree, a written question reads as done, and
    // a stricter mode would stop each thread for approvals the user already gave.
    assert.include(home, "never a path");
    assert.include(home, "ask with your question tool");
    assert.include(home, "never guess or ask the user");
    assert.include(home, "Pass no `runtimeMode` or model");
    assert.include(home, "`workspaceStrategy` type `worktree`");
    assert.include(home, "never change files");
    // Polling, or a question of its own left open, would keep news and the user waiting.
    assert.include(home, "never wait or poll");
    assert.include(home, "your question tool blocks thread news");
    assert.isBelow(new TextEncoder().encode(home).length, 4000);
    assert.notInclude(home, "t3_thread_handoff");
    // Providers echo prompts back, and T3's own text must not show as the user's.
    for (const block of [worker, home]) {
      assert.equal(stripT3PromptInstructions(`Fix the login\n\n${block}`).trim(), "Fix the login");
    }
  });

  it("has the project's other threads see their pull requests through", () => {
    const worker = text({ instructions: "", isHome: false, hasHome: true });
    assert.include(worker, 'part of the project "Acme"');
    assert.include(worker, "`watch_pull_request`");
    assert.include(worker, "two rounds of review fixes");
    assert.include(worker, "without the user's yes");
    assert.equal(stripT3PromptInstructions(`Fix the login\n\n${worker}`).trim(), "Fix the login");
    assert.notInclude(text({ instructions: "Be brief.", isHome: false }), "<project_thread>");
  });

  it("splits long project instructions to fit Codex's context entries without losing any", () => {
    const instructions = Array.from({ length: 400 }, (_, line) => `Règle ${line}: é`).join("\n");
    const parts = buildProjectInstructions({
      workspace: {
        folders: [],
        extraRoots: [],
        project: { title: "Acme", instructions, isHome: false },
      },
    });
    assert.isAbove(parts.length, 1);
    for (const part of parts) assert.isBelow(new TextEncoder().encode(part).length, 4000);
    assert.equal(
      parts.map((part) => part.split("\n").slice(3, -1).join("\n")).join("\n"),
      instructions,
    );
    // Codex sends only entries that changed, so a shorter text has to change every one of them.
    assert.isTrue(parts.every((part) => part.includes(` of ${parts.length}.`)));
  });
});
