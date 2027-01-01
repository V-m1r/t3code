import {
  openThreadPullRequest,
  resolveProjectThreadStage,
  type ProjectThreadStage,
  threadIsMoving,
} from "@t3tools/client-runtime/state/project-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { useGT } from "gt-react";
import { MonitorUpIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import { resolveThreadStatusPresentation, TopStatusIcon } from "../sidebar/SidebarThreadRow";
import { ProjectStageIcon } from "./ProjectStageIcon";

/** A thread that waits for the user or failed, with the icon and color its sidebar row has. */
function rowPresentation(
  gt: ReturnType<typeof useGT>,
  thread: EnvironmentThreadShell,
  stage: ProjectThreadStage,
) {
  if (stage !== "needs-you" && stage !== "failed") return null;
  return resolveThreadStatusPresentation(gt, {
    status: stage === "failed" ? "failed" : resolveThreadListStatus(thread),
    goal: false,
    woke: false,
    unread: false,
  });
}

/** Where a project's thread stands, by the same icon wherever the thread shows. */
export function ProjectThreadIcon(props: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  if (threadIsMoving(props.thread)) {
    return <MonitorUpIcon aria-hidden className="size-4 shrink-0 text-info-foreground" />;
  }
  const stage = resolveProjectThreadStage(props.thread);
  const snapshot = stage === "review" ? openThreadPullRequest(props.thread)?.snapshot : null;
  if (snapshot != null) {
    const { Icon, toneClassName } = resolvePullRequestState(snapshot);
    return <Icon aria-hidden className={cn("size-4 shrink-0", toneClassName)} />;
  }
  const presentation = rowPresentation(gt, props.thread, stage);
  return presentation === null ? (
    <ProjectStageIcon stage={stage} className="size-4" />
  ) : (
    <TopStatusIcon icon={presentation.icon} className={cn("size-4", presentation.className)} />
  );
}

/** The color that goes with the icon of a thread that waits for the user. */
export const projectThreadToneClassName = (
  gt: ReturnType<typeof useGT>,
  thread: EnvironmentThreadShell,
) => rowPresentation(gt, thread, resolveProjectThreadStage(thread))?.className;

/** What the line that stands for a project's other threads says about them. */
export function restThreadsLabel(
  gt: ReturnType<typeof useGT>,
  rest: {
    readonly count: number;
    /** How many of them are ready for review. */
    readonly reviews: number;
    /** Threads are listed above the line, so it counts the others. */
    readonly follows: boolean;
  },
): string {
  if (rest.reviews > 0) {
    return gt`${{ count: rest.count }} more, ${{ reviews: rest.reviews }} to review`;
  }
  return rest.follows
    ? gt`${{ count: rest.count }} more, done or snoozed`
    : gt`${{ count: rest.count }} done or snoozed`;
}
