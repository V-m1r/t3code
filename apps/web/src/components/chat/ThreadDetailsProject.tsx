import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  countProjectReviews,
  countProjectThreadStages,
  openThreadPullRequest,
  projectOnMachines,
  type ProjectThreadStage,
  resolveProjectThreadStage,
  splitProjectThreads,
  threadIsMoving,
} from "@t3tools/client-runtime/state/project-home";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
} from "@t3tools/client-runtime/state/thread-list";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { plural, part, T, useGT, useMessages } from "gt-react";
import { CircleCheckIcon, ClockIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useProjectActivity } from "../../hooks/useProjectActivity";
import { useProjectHomeThreads } from "../../hooks/useProjectHomeThreads";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useConnectedEnvironmentIds } from "../../state/environments";
import {
  useProjectSettledPages,
  useUnloadedSettledCounts,
} from "../../state/projectSettledThreads";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectMachineIcon } from "../projectHome/ProjectMachine";
import { ProjectThreadIcon, restThreadsLabel } from "../projectHome/projectThreadStatus";
import { resolveWorkingStartedAt } from "../Sidebar.logic";
import { WorkingDuration } from "../sidebar/SidebarThreadRow";
import { ThreadDetailsControl, ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import { ThreadDetailsProjectPullRequests } from "./ThreadDetailsProjectPullRequests";
import { ThreadDetailsProjectRepositories } from "./ThreadDetailsProjectRepositories";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const DETAIL_CLASS_NAME = "shrink-0 text-xs font-normal text-muted-foreground tabular-nums";

/** Loads a project's older settled threads while the list is open, and reveals more of them. */
function SettledMore(props: {
  readonly project: EnvironmentProject;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
  readonly limit: number;
  readonly hiddenCount: number;
  readonly onShowMore: () => void;
}) {
  const pages = useProjectSettledPages({
    project: props.project,
    settled: props.settled,
    visibleCount: props.limit,
  });
  if (props.hiddenCount <= 0) return null;
  return (
    <ThreadDetailsMoreButton
      expanded={false}
      remaining={Math.min(props.hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT)}
      onToggle={() => {
        if (pages.loading) return;
        pages.retry();
        if (!pages.failed) props.onShowMore();
      }}
    />
  );
}

/** One line on where a thread stands, for the row under its title. */
function useThreadStanding() {
  const gt = useGT();
  return (
    thread: EnvironmentThreadShell,
    stage: ProjectThreadStage,
    activity: string | undefined,
    /** Its machine answers, so this is how it stands now. */
    live: boolean,
  ): string => {
    if (thread.handoff?.state === "departing") {
      return gt`Moving to ${{ machine: thread.handoff.label }}`;
    }
    if (stage === "working") {
      if (!live) return gt`Was working when its machine stopped answering`;
      return (
        activity ??
        (resolveThreadListStatus(thread) === "preparing"
          ? gt`Setting up`
          : gt({ context: "thread status" })`Working`)
      );
    }
    if (stage === "review") {
      const snapshot = openThreadPullRequest(thread)?.snapshot;
      if (snapshot?.isDraft) return gt`Draft pull request`;
      if (snapshot?.mergeability === "conflicting") return gt`Has conflicts`;
      if (snapshot?.checksState === "failing") return gt`Checks failed`;
      if (snapshot?.checksState === "pending") return gt`Checks are running`;
      if (snapshot?.reviewDecision === "changes-requested") return gt`Changes requested`;
      return snapshot?.checksState === "passing" || snapshot?.reviewDecision === "approved"
        ? gt`Ready to merge`
        : gt`Ready for review`;
    }
    if (stage === "done") return gt({ context: "a project thread" })`Done`;
    if (stage === "failed") return gt({ context: "a project thread" })`Stopped with an error`;
    switch (resolveThreadListStatus(thread)) {
      case "input":
        return gt`Waiting for your answer`;
      case "approval":
        return gt`Waiting for your approval`;
      case "limited":
        return gt`Usage limit reached`;
      case "action":
      case "request":
        return gt({ context: "a project thread" })`Waiting on you`;
    }
    return thread.hasActionableProposedPlan
      ? gt`Its plan is ready`
      : gt({ context: "a project thread" })`Waiting on you`;
  };
}

/** On a project's main conversation: its threads, their pull requests and its repositories. */
export function ThreadDetailsProject(props: {
  readonly project: EnvironmentProject;
  readonly threadId: ThreadId;
}) {
  const { project } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const standing = useThreadStanding();
  const { open: threads, snoozed, settled } = useProjectHomeThreads(project, props.threadId);
  const { listed, rest } = splitProjectThreads(threads);
  const unloadedSettled = useUnloadedSettledCounts([project], settled);
  const settledCount =
    settled.length + (unloadedSettled.get(`${project.environmentId}:${project.id}`) ?? 0);
  const [showsRest, setShowsRest] = useState(false);
  const [settledLimit, setSettledLimit] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  const counts = countProjectThreadStages(threads);
  const connected = useConnectedEnvironmentIds();
  const moving = threads.filter(threadIsMoving).length;
  const working = threads.filter(
    (thread) => resolveProjectThreadStage(thread) === "working" && !threadIsMoving(thread),
  );
  const activity = useProjectActivity(
    projectOnMachines(project).filter(({ environmentId }) =>
      working.some((thread) => thread.environmentId === environmentId),
    ),
  );
  const restCount = rest.length + snoozed.length + settledCount;
  const panelRef = scopeThreadRef(project.environmentId, props.threadId);

  const threadRow = (
    thread: EnvironmentThreadShell,
    icon: ReactNode,
    now: string | null,
    detail: ReactNode,
  ) => (
    <ThreadDetailsControl
      key={thread.id}
      size="sm"
      variant="ghost"
      multiline={now !== null}
      className="w-full"
      {...trigger((intent) =>
        openSideThread({
          threadRef: scopeThreadRef(thread.environmentId, thread.id),
          panelRef,
          intent,
          navigate: (threadRef) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(threadRef),
            }),
        }),
      )}
    >
      {now === null ? icon : <span className="flex h-5 items-center self-start">{icon}</span>}
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span
          className="truncate text-sm font-medium text-foreground/85"
          dir={textDirection(thread.title)}
        >
          {thread.title}
        </span>
        {now === null ? null : (
          <span className="truncate text-xs font-normal text-muted-foreground" dir="auto">
            {now}
          </span>
        )}
      </span>
      {detail === null && thread.environmentId === project.environmentId ? null : (
        <span
          className={cn("flex shrink-0 items-center gap-1.5", now !== null && "self-start pt-0.5")}
        >
          {thread.environmentId === project.environmentId ? null : (
            <ProjectMachineIcon environmentId={thread.environmentId} />
          )}
          {detail}
        </span>
      )}
    </ThreadDetailsControl>
  );

  const summary = [
    counts["needs-you"] === 0
      ? null
      : gt`${plural(
          { count: counts["needs-you"] },
          {
            one: part`${{ count: counts["needs-you"] }} needs you`,
            other: part`${{ count: counts["needs-you"] }} need you`,
          },
        )}`,
    counts.failed === 0
      ? null
      : gt({ context: "project threads" })`${{ count: counts.failed }} failed`,
    moving === 0 ? null : gt({ context: "project threads" })`${{ count: moving }} moving`,
    working.length === 0
      ? null
      : gt({ context: "project threads" })`${{ count: working.length }} working`,
  ].filter((entry) => entry !== null);

  return (
    <>
      <ThreadDetailsSection
        headingId="project-home-threads"
        title={gt`Threads`}
        actions={
          <span className="text-2xs text-muted-foreground tabular-nums">
            {summary.length > 0
              ? summary.join(", ")
              : threads.length + restCount > 0 && counts.review === 0
                ? gt({ context: "every thread in the project is finished" })`All done`
                : null}
          </span>
        }
      >
        <div>
          {threads.length + restCount === 0 ? (
            <p className="px-2.5 pb-1 text-sm text-muted-foreground">
              <T>Ask for something and its thread shows up here.</T>
            </p>
          ) : null}
          {listed.map((thread) => {
            const stage = resolveProjectThreadStage(thread);
            const live = connected.includes(thread.environmentId);
            return threadRow(
              thread,
              <ProjectThreadIcon thread={thread} />,
              standing(thread, stage, activity.get(thread.id), live),
              stage === "working" && live && !threadIsMoving(thread) ? (
                <span className={DETAIL_CLASS_NAME}>
                  <WorkingDuration
                    environmentId={thread.environmentId}
                    startedAt={resolveWorkingStartedAt(thread)}
                  />
                </span>
              ) : null,
            );
          })}
          {restCount === 0 ? null : (
            <ThreadDetailsMoreButton
              expanded={showsRest}
              remaining={restCount}
              label={restThreadsLabel(gt, {
                count: restCount,
                reviews: countProjectReviews(rest),
                follows: listed.length > 0,
              })}
              onToggle={() => setShowsRest((value) => !value)}
            />
          )}
          {showsRest ? (
            <>
              {rest.map((thread) =>
                threadRow(thread, <ProjectThreadIcon thread={thread} />, null, null),
              )}
              {snoozed.map((thread) =>
                threadRow(
                  thread,
                  <ClockIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />,
                  null,
                  <span className={DETAIL_CLASS_NAME}>
                    {snoozeWakeLabel(
                      thread.snoozedUntil ?? "",
                      { now: new Date().toISOString() },
                      m,
                    )}
                  </span>,
                ),
              )}
              {settled
                .slice(0, settledLimit)
                .map((thread) =>
                  threadRow(
                    thread,
                    <CircleCheckIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />,
                    null,
                    null,
                  ),
                )}
              <SettledMore
                project={project}
                settled={settled}
                limit={settledLimit}
                hiddenCount={settledCount - Math.min(settled.length, settledLimit)}
                onShowMore={() =>
                  setSettledLimit((limit) => limit + THREAD_LIST_SETTLED_PAGE_COUNT)
                }
              />
            </>
          ) : null}
        </div>
      </ThreadDetailsSection>
      <ThreadDetailsProjectPullRequests
        threads={[...threads, ...snoozed, ...settled]}
        panelRef={panelRef}
      />
      <ThreadDetailsProjectRepositories project={project} />
    </>
  );
}
