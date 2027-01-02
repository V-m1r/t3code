import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  formatWorkingDurationLabel,
} from "@t3tools/client-runtime/state/models";
import {
  projectPullRequests,
  resolveProjectThreadStage,
} from "@t3tools/client-runtime/state/project-home";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, CircleDashedIcon, CircleDotIcon, CircleXIcon } from "lucide-react";
import { type ReactNode, use, useState } from "react";

import { useProjectThreadRepository } from "../../hooks/useProjectThreadRepository";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "../../lib/utils";
import { useProject, useThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { textDirection } from "../../textDirection";
import { CircleAlertFilledIcon, CircleCheckFilledIcon } from "../Icons";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import { resolveWorkingStartedAt } from "../Sidebar.logic";
import { WorkingDuration } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import type { ThreadReport } from "./threadReports";
import { TimelineRowCtx } from "./timelineRowContext";

const ENDINGS = {
  completed: { Icon: CircleCheckFilledIcon, toneClassName: "text-success-foreground" },
  failed: { Icon: CircleAlertFilledIcon, toneClassName: "text-error-foreground" },
  cancelled: { Icon: CircleXIcon, toneClassName: "text-muted-foreground" },
} as const;

/** How long the reported run took; null once the thread ran again, which replaced that run. */
function reportedDuration(thread: EnvironmentThreadShell | null, reportedAt: string) {
  const { startedAt, completedAt } = thread?.latestRun ?? {};
  if (startedAt == null || completedAt == null || completedAt > reportedAt) return null;
  const elapsed = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

/** On a project's main conversation: how one of its threads ended, with the reply about it. */
export function ThreadReportCard(props: {
  readonly report: ThreadReport;
  readonly children?: ReactNode;
}) {
  const { notice, threadId, outcome, at, latest } = props.report;
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const environmentId =
    notice.threads?.find((thread) => thread.threadId === threadId)?.environmentId ??
    ctx.activeThreadEnvironmentId;
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const project = useProject(thread && scopeProjectRef(environmentId, thread.projectId));
  const { Icon, toneClassName } = ENDINGS[outcome];
  const elapsed = reportedDuration(thread, at);
  const duration = elapsed === null ? null : formatWorkingDurationLabel(elapsed, m);
  const ending = {
    completed: () =>
      duration === null
        ? gt({ context: "how a project thread ended" })`Finished`
        : gt({ context: "how a project thread ended" })`Finished in ${{ duration }}`,
    failed: () =>
      duration === null
        ? gt({ context: "how a project thread ended" })`Failed`
        : gt({ context: "how a project thread ended" })`Failed after ${{ duration }}`,
    cancelled: () =>
      duration === null
        ? gt({ context: "how a project thread ended" })`Stopped`
        : gt({ context: "how a project thread ended" })`Stopped after ${{ duration }}`,
  }[outcome]();
  const title = thread?.title ?? notice.summary;
  const repository = useProjectThreadRepository(project, thread);
  const isWorking = latest && thread !== null && resolveProjectThreadStage(thread) === "working";
  const link = thread === null ? undefined : projectPullRequests([thread])[0]?.link;
  const pullRequest = link?.snapshot == null ? null : resolvePullRequestState(link.snapshot, m);
  const PullRequestIcon = pullRequest?.Icon ?? PullRequestGlyph.pullRequest;
  const reviews = !isWorking && link !== undefined;
  const isOpen = link?.snapshot?.state === "open";

  return (
    <section
      aria-label={title}
      className="rounded-xl border border-border bg-card/60 px-4 py-3"
      data-thread-report={outcome}
    >
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Icon aria-hidden className={cn("size-4 shrink-0", toneClassName)} />
        <span className="min-w-0 truncate font-medium" dir={textDirection(title)}>
          {title}
        </span>
        {repository === null ? null : (
          <span className="min-w-0 truncate text-xs text-muted-foreground max-sm:hidden">
            {repository}
          </span>
        )}
        <span className={cn("ms-auto shrink-0 text-xs font-medium tabular-nums", toneClassName)}>
          {ending}
        </span>
      </div>
      {props.children == null ? null : (
        <div className="mt-1 text-foreground/85">{props.children}</div>
      )}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {reviews ? (
          <Button
            size="xs"
            variant="outline"
            onClick={(event) => ctx.openPullRequest(event, link.url)}
          >
            <PullRequestIcon aria-hidden className={pullRequest?.toneClassName} />
            {isOpen || pullRequest === null
              ? gt`Review #${{ number: link.number }}`
              : `#${link.number} ${pullRequest.label}`}
          </Button>
        ) : null}
        {thread === null ? null : (
          <Button
            size="xs"
            variant={reviews ? "ghost-muted" : "outline"}
            {...trigger((intent) => ctx.onOpenThread(threadId, environmentId, intent))}
          >
            <T>Open thread</T>
          </Button>
        )}
        {isWorking && ctx.canOperateThread ? <StopThreadButton thread={thread} /> : null}
        {isWorking ? (
          <span className="ms-auto flex items-center gap-1 text-xs text-info-foreground tabular-nums">
            <CircleDashedIcon aria-hidden className="size-3.5" />
            <RunningAgain thread={thread} />
          </span>
        ) : latest && isOpen ? (
          <ChecksNow state={link.snapshot.checksState} />
        ) : null}
      </div>
    </section>
  );
}

function RunningAgain(props: { readonly thread: EnvironmentThreadShell }) {
  const startedAt = resolveWorkingStartedAt(props.thread);
  return startedAt === null ? (
    <T context="a project thread">Running again</T>
  ) : (
    <span className="flex items-center gap-1">
      <T context="a project thread, followed by how long it has been running">Running again,</T>
      <WorkingDuration environmentId={props.thread.environmentId} startedAt={startedAt} />
    </span>
  );
}

function ChecksNow(props: {
  readonly state: "passing" | "failing" | "pending" | null | undefined;
}) {
  const gt = useGT();
  if (props.state == null) return null;
  const { Icon, toneClassName, label } = {
    passing: { Icon: CheckIcon, toneClassName: "text-success", label: gt`Checks passed` },
    failing: { Icon: CircleXIcon, toneClassName: "text-destructive", label: gt`Checks failed` },
    pending: {
      Icon: CircleDotIcon,
      toneClassName: "text-amber-600 dark:text-amber-400/90",
      label: gt`Checks are running`,
    },
  }[props.state];
  return (
    <span className="ms-auto flex items-center gap-1 text-xs text-muted-foreground">
      <Icon aria-hidden className={cn("size-3.5", toneClassName)} />
      {label}
    </span>
  );
}

function StopThreadButton(props: { readonly thread: EnvironmentThreadShell }) {
  const { environmentId, id } = props.thread;
  const interrupt = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      disabled={stopping}
      onClick={() => {
        setStopping(true);
        void interrupt({ environmentId, input: { threadId: id } }).finally(() =>
          setStopping(false),
        );
      }}
    >
      <T context="a project thread that is running">Stop it</T>
    </Button>
  );
}
