import type { AgentFeedbackMode } from "@t3tools/contracts/settings";

import type { ProjectCopy } from "@t3tools/contracts/project";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** Omit feedback instructions when the tool is disabled. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
If asked for no PR links, never link, unlink_pull_request each PR you open (even via CLI), watch only if asked. Otherwise link each PR you create, take over or push to: link_pull_request, full URL, every stack layer. Report failures. Skip PRs only read, reviewed or mentioned. To keep this thread open, pass settleThread:false on pull_request_merge or t3_thread_organize unsettle before a CLI merge. Call watch_pull_request when asked to monitor or babysit, or when your work, such as a merge, waits on checks or reviews, even after an earlier unwatch. Update and push the branch first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if told to. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, unwatch_pull_request any you watch. Use listed pull_request_* tools, ci_logs and ci_rerun, not forge CLIs, unless asked. pull_request_create links for you.
If available, link_issue each issue you take on or file, even via CLI; skip ones you only read.
</pull_request_linking>`;

/** Omit model and effort when the harness can change them without resending this text. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  const project =
    runtime.runtimePolicy === undefined ? [] : buildProjectInstructions(runtime.runtimePolicy);
  return [linked + feedback, ...(workspace === "" ? [] : [workspace]), ...project].join("\n\n");
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}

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
