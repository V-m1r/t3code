import { openThreadPullRequest } from "@t3tools/client-runtime/state/project-home";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import { useGT, useMessages } from "gt-react";
import { MonitorUpIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import type { SidebarThreadSummary } from "../../types";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import { resolveWorkingStartedAt } from "../Sidebar.logic";
import {
  RelativeTimeLabel,
  type resolveSidebarThreadStatus,
  TopStatusIcon,
  WorkingDuration,
} from "./SidebarThreadRow";

/** What a row under a project shows in the time's place: why the thread matters right now. */
export function SidebarProjectRowStatus(props: {
  readonly thread: SidebarThreadSummary;
  readonly topStatus: ReturnType<typeof resolveSidebarThreadStatus>["topStatus"];
  readonly settled: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { thread, topStatus } = props;
  if (thread.handoff?.state === "departing") {
    return (
      <MonitorUpIcon
        role="img"
        aria-label={gt`Moving to ${{ machine: thread.handoff.label }}`}
        className="size-3.5 text-info-foreground"
      />
    );
  }
  if (topStatus?.icon === "working") {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium text-info-foreground">
        <TopStatusIcon icon="working" />
        <span className="sr-only">{topStatus.label}</span>
        <WorkingDuration
          environmentId={thread.environmentId}
          startedAt={resolveWorkingStartedAt(thread)}
        />
      </span>
    );
  }
  const pullRequest = openThreadPullRequest(thread);
  const pullRequestState =
    pullRequest?.snapshot == null ? null : resolvePullRequestState(pullRequest.snapshot, messages);
  // Done says less about a thread than the pull request it left.
  if (topStatus && !(topStatus.icon === "done" && pullRequestState !== null)) {
    return (
      <span
        className={cn("inline-flex items-center gap-1 text-xs font-medium", topStatus.className)}
      >
        <TopStatusIcon icon={topStatus.icon} />
        {topStatus.label}
      </span>
    );
  }
  if (pullRequest !== undefined && pullRequestState !== null) {
    return (
      <span
        className={cn(
          "inline-flex items-center gap-1 text-xs tabular-nums",
          pullRequestState.toneClassName,
        )}
      >
        <pullRequestState.Icon
          role="img"
          aria-label={pullRequestState.label}
          className="size-3.5 shrink-0"
        />
        #{pullRequest.number}
      </span>
    );
  }
  return (
    <span className="text-xs">
      <RelativeTimeLabel
        timestamp={
          props.settled
            ? resolveSettledThreadTimestamp(thread)
            : resolveThreadActivityTimestamp(thread)
        }
      />
    </span>
  );
}
