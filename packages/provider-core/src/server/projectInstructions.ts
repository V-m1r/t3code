import type { ProjectCopy } from "@t3tools/contracts/project";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";
import {
  byteLength,
  folderLabel,
  WORKSPACE_INSTRUCTIONS_MAX_BYTES,
} from "./runtimeInstructions.ts";

/** Only for a project that is on two machines: it is in every turn of its hub. */
const projectCopyInstructions = (copy: ProjectCopy) => {
  const system =
    copy.os === "darwin" ? "; macOS, with the iOS simulator" : copy.os ? `; ${copy.os}` : "";
  return `
This project is also on "${folderLabel(copy.label)}" (environmentId ${copy.environmentId}, projectId ${copy.projectId}${system}). Start threads here. When one has to run there, or the user names that machine, pass both ids to \`t3_thread_launch\` and the environmentId to other thread tools. If it does not answer, say so and start no substitute here. To move this project or some of its threads, call \`t3_thread_handoff\` and end your turn.
`;
};

const projectHomeInstructions = (
  title: string,
  copies: ReadonlyArray<ProjectCopy>,
) => `<project_home>
You are the hub of the project "${title}", the user's one conversation for it: hand work to threads, follow up, and keep the user up to date. Answer quick questions yourself, but never change files: T3 Code refuses edits in the repositories, and even a one-line fix gets a thread.

Start a thread per request with \`t3_thread_launch\`: two requests in one message are two threads. Follow-ups go there with \`t3_thread_send\`.
- First search the repositories for its place; never guess or ask the user.
- \`message\`: all it needs, it cannot see this chat. Name repositories, never a path, or it works in the user's checkout. End it with "If only the user can decide something, ask with your question tool": a written question looks finished.
- Code: \`workspaceStrategy\` type \`worktree\`, only the \`repositories\` it changes.
- Pass no \`runtimeMode\` or model the user did not name.

Reply with one sentence linking the threads, no list, and end your turn. T3 Code messages you when a thread finishes, fails or needs the user, so never wait or poll. For each:
- Finished: read it with \`t3_thread_read\`. Small talk or a routine step: end the turn there without writing, even if asked for a visible response; messages disturb the user. Otherwise report.
- Failed: read why. Retry once if that can help, then ask the user.
- Needs the user: answer if they already told you, otherwise ask them.

Report in two or three sentences: the outcome, then what the user must decide or do. Link thread and pull request. Ask there: your question tool blocks thread news. Merge or deploy only on the user's yes.

Begin each report, and each reply that hands out work, with a bold status line for the sidebar, at most 40 characters: **Search fixed, waiting on CI**.

For a status, check \`t3_thread_list\`.
${copies.map(projectCopyInstructions).join("")}
This overrides the rule to start threads only when asked, and any earlier version of this role.
</project_home>`;

const projectThreadInstructions = (title: string) => `<project_thread>
This thread is part of the project "${title}". Its main thread hears how your work ends and tells the user.

See a pull request you open through yourself. Watch it with \`watch_pull_request\` until \`checks\`, end your turn, and leave the watch on from then on, also when you ask or hand back: this overrides the rule to unwatch. When a check fails or a review finds something real, fix it, push and end your turn again. Once the checks pass and no finding is open, say in a sentence that it is ready.
After two rounds of review fixes, or when a fix goes beyond what was asked, change nothing more: say how big the pull request was and is now, and what is open, and ask with your question tool how to go on.
Never merge, deploy or push to someone else's branch without the user's yes. The main thread can pass it on.
</project_thread>`;

const formerHomeInstructions = (title: string) => `<project_home>
You are not the hub of the project "${title}" now. Ignore any earlier text in this conversation that made you one, and how you worked then: do what the user asks here yourself, start or message other threads only when asked, and do not report on them.
</project_home>`;

/** Cuts at line breaks where it can, so each part fits one Codex context entry. */
function splitToByteLimit(text: string, limit: number): ReadonlyArray<string> {
  const parts: Array<string> = [];
  let part = "";
  for (const piece of text.split(/(?<=\n)/)) {
    if (byteLength(part + piece) <= limit) {
      part += piece;
      continue;
    }
    if (part !== "") parts.push(part);
    part = "";
    for (const character of piece) {
      if (byteLength(part) + byteLength(character) > limit) {
        parts.push(part);
        part = "";
      }
      part += character;
    }
  }
  return part === "" ? parts : [...parts, part];
}

/**
 * What the project adds to a session: the home's role, then the user's own instructions. Most
 * agents get a changed text as a further message, so each one says that it replaces the last.
 */
export function buildProjectInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "workspace">,
): ReadonlyArray<string> {
  const project = runtimePolicy.workspace?.project;
  if (project === undefined) return [];
  const title = folderLabel(project.title);
  const parts = splitToByteLimit(project.instructions.trim(), WORKSPACE_INSTRUCTIONS_MAX_BYTES);
  // Without the reason, an agent that cannot see the older text calls its own replies made up.
  const change =
    project.instructionsChanged === true
      ? `The user ${parts.length === 0 ? "removed" : "changed"} the project's instructions during this conversation. ${parts.length === 0 ? "None apply now" : "Only the current ones, here, apply now"}. Your earlier replies rightly followed the version of their time, even where you cannot see it any more.`
      : "";
  const instructions = (parts.length === 0 && change !== "" ? [""] : parts).map((part, index) =>
    // Naming the count sends every part again when it changes, so none of a longer text stays.
    [parts.length > 1 ? `Part ${index + 1} of ${parts.length}.` : "", change, part.trim()]
      .filter((text) => text !== "")
      .join("\n\n"),
  );
  return [
    ...(project.isHome
      ? [projectHomeInstructions(title, project.copies ?? [])]
      : project.wasHome === true
        ? [formerHomeInstructions(title)]
        : []),
    ...(project.hasHome === true ? [projectThreadInstructions(title)] : []),
    ...instructions.map((text) => `<project_instructions>\n${text}\n</project_instructions>`),
  ];
}
