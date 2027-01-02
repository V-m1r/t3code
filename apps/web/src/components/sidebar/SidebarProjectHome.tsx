import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  countProjectThreadStages,
  type ProjectHome,
  PROJECT_THREAD_STAGES,
} from "@t3tools/client-runtime/state/project-home";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { THREAD_LIST_SETTLED_PAGE_COUNT } from "@t3tools/client-runtime/state/thread-list";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon, CircleDashedIcon, FolderGit2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { useUiStateStore } from "../../uiStateStore";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectStageIcon } from "../projectHome/ProjectStageIcon";
import { restThreadsLabel } from "../projectHome/projectThreadStatus";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { projectHomeRowId } from "../../hooks/useProjectGroups";
import { useProjectSettledPages } from "../../state/projectSettledThreads";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { JumpHintBadge, RelativeTimeLabel } from "./SidebarThreadRow";

/** The look of the sidebar's own "Show more" under its Settled list. */
const REVEAL_ROW_CLASS_NAME =
  "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default";

/** One project's heading and threads. A thread can be dropped anywhere on it. */
export function SidebarProjectGroup(props: {
  readonly projectKey: string;
  readonly children: ReactNode;
}) {
  return (
    <li
      data-project-group={props.projectKey}
      className="mb-1.5 list-none rounded-md data-thread-move-over:bg-primary/10 data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70"
    >
      <ul role="presentation" className="flex flex-col gap-px">
        {props.children}
      </ul>
    </li>
  );
}

/**
 * The heading over a project's threads. It is the project's main conversation: a click opens it,
 * and the second line says what it last reported.
 */
export function SidebarProjectHome(props: {
  readonly entry: ProjectHome;
  readonly active: boolean;
  readonly collapsed: boolean;
  /** Nothing hangs under it yet. */
  readonly empty: boolean;
  readonly jumpLabel: string | null;
  /** Where its main thread is, when that is not this computer. */
  readonly machine: {
    readonly label: string;
    readonly kind: EnvironmentMachineKind;
    readonly offline: boolean;
  } | null;
  readonly revealRef:
    | ((row: HTMLElement, threadKey: string) => (() => void) | undefined)
    | undefined;
  readonly onToggle: () => void;
  readonly onOpen: () => void;
  readonly onContextMenu: (position: { x: number; y: number }, source: ContextMenuSource) => void;
}) {
  const gt = useGT();
  const { home, key, project, threads } = props.entry;
  const homeKey =
    home === null ? null : scopedThreadKey(scopeThreadRef(home.environmentId, home.id));
  const localLastVisitedAt = useUiStateStore((state) =>
    homeKey === null ? undefined : state.threadLastVisitedAtById[homeKey],
  );
  const row =
    home === null
      ? null
      : {
          ...home,
          lastVisitedAt: resolveThreadLastVisitedAt(home.lastVisitedAt, localLastVisitedAt),
        };
  const status = row === null ? null : resolveThreadListRowStatus(row);
  const replying = status === "working" || status === "preparing";
  const unread = row !== null && !props.active && !replying && hasUnseenCompletion(row);
  const report = home?.source.latestVisibleMessage?.text ?? null;
  const repositoryCount = project.trackedFolders?.length ?? 0;
  const { revealRef } = props;
  return (
    <li className="relative list-none">
      <span className="absolute start-0.5 top-1.5 z-10 flex">
        <Button
          data-sidebar-action-for={projectHomeRowId(key)}
          size="icon-xs"
          variant="ghost-muted"
          disabled={props.empty}
          aria-expanded={!props.collapsed}
          aria-label={
            props.collapsed
              ? gt`Show threads in ${{ project: project.title }}`
              : gt`Hide threads in ${{ project: project.title }}`
          }
          onClick={props.onToggle}
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3", (props.collapsed || props.empty) && "-rotate-90")}
          />
        </Button>
      </span>
      <button
        type="button"
        ref={
          homeKey === null || revealRef === undefined
            ? undefined
            : (element) => (element === null ? undefined : revealRef(element, homeKey))
        }
        data-sidebar-row={projectHomeRowId(key)}
        aria-current={props.active ? "page" : undefined}
        onClick={props.onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }}
        className={cn(
          "flex w-full min-w-0 cursor-pointer flex-col rounded-md py-2 ps-7 pe-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.active ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
        )}
      >
        <span className="flex h-5 w-full min-w-0 items-center gap-2 text-sm font-semibold text-sidebar-foreground">
          <ProjectFavicon project={project} className="size-4 shrink-0" />
          <span className="min-w-0 truncate" dir={textDirection(project.title)}>
            {project.title}
          </span>
          {repositoryCount === 0 ? null : (
            <span className="flex shrink-0 items-center gap-1 text-xs font-normal text-sidebar-muted-foreground tabular-nums">
              <FolderGit2Icon aria-hidden className="size-3" />
              <span aria-hidden>{repositoryCount}</span>
              <span className="sr-only">
                {gt`${plural(
                  { count: repositoryCount },
                  {
                    one: part`${{ count: repositoryCount }} repository`,
                    other: part`${{ count: repositoryCount }} repositories`,
                  },
                )}`}
              </span>
            </span>
          )}
          {props.machine === null ? null : (
            <SharedTooltipTrigger
              render={
                <span
                  role="img"
                  aria-label={gt`Runs on ${{ machine: props.machine.label }}`}
                  className="inline-flex shrink-0 items-center text-sidebar-muted-foreground"
                />
              }
              side="top"
              label={gt`Runs on ${{ machine: props.machine.label }}`}
            >
              <EnvironmentMachineIcon aria-hidden kind={props.machine.kind} className="size-3.5" />
            </SharedTooltipTrigger>
          )}
          <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs font-normal text-secondary-label tabular-nums">
            {props.jumpLabel !== null ? (
              <JumpHintBadge label={props.jumpLabel} />
            ) : (
              <>
                {props.collapsed ? <StageCounts threads={threads} /> : null}
                {replying ? (
                  <span className="flex text-info-foreground">
                    <CircleDashedIcon aria-hidden className="size-3.5" />
                    <span className="sr-only">{gt`Replying`}</span>
                  </span>
                ) : unread ? (
                  <span className="size-1.5 rounded-full bg-info">
                    <span className="sr-only">{gt`New reply`}</span>
                  </span>
                ) : null}
                {props.machine?.offline === true ? (
                  <span className="font-medium text-warning-foreground">{gt`Offline`}</span>
                ) : home === null || report === null ? null : (
                  <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(home)} />
                )}
              </>
            )}
          </span>
        </span>
        {report === null ? null : (
          <span
            className={cn(
              "mt-0.5 w-full truncate text-xs",
              unread ? "text-sidebar-foreground/85" : "text-secondary-label",
            )}
            dir={textDirection(report)}
          >
            {report}
          </span>
        )}
      </button>
    </li>
  );
}

/** What waits, works or is up for review in a folded project. */
function StageCounts(props: { readonly threads: ProjectHome["threads"] }) {
  const counts = countProjectThreadStages(props.threads);
  return PROJECT_THREAD_STAGES.map((stage) =>
    stage === "done" || counts[stage] === 0 ? null : (
      <span key={stage} className="flex items-center gap-0.5 font-medium">
        <ProjectStageIcon stage={stage} labelled />
        {counts[stage]}
      </span>
    ),
  );
}

/** One line for a project's threads that are not listed. It stays above what it opens. */
export function SidebarProjectMore(props: {
  readonly projectKey: string;
  readonly rest: Parameters<typeof restThreadsLabel>[1];
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <li className="list-none ps-6.5">
      <button
        type="button"
        data-sidebar-row={`${projectHomeRowId(props.projectKey)}:more`}
        data-sidebar-parent={projectHomeRowId(props.projectKey)}
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-md ps-2 pe-2.5 text-start text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0", props.expanded && "rotate-180")}
        />
        {props.expanded ? gt`Show less` : restThreadsLabel(gt, props.rest)}
      </button>
    </li>
  );
}

/** Loads a project's older settled threads while its line is open, and reveals more of them. */
export function SidebarProjectSettledMore(props: {
  readonly entry: ProjectHome;
  readonly limit: number;
  readonly hiddenCount: number;
  readonly onShowMore: () => void;
}) {
  const { entry } = props;
  const pages = useProjectSettledPages({
    project: entry.project,
    settled: entry.settled,
    visibleCount: props.limit,
  });
  const gt = useGT();
  if (props.hiddenCount <= 0) return null;
  const rowId = projectHomeRowId(entry.key);
  const count = Math.min(props.hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT);
  return (
    <li className="list-none" onContextMenu={(event) => event.preventDefault()}>
      <button
        type="button"
        data-sidebar-row={`${rowId}:settled:more`}
        data-sidebar-parent={`${rowId}:more`}
        aria-disabled={pages.loading}
        onClick={() => {
          if (pages.loading) return;
          pages.retry();
          // A failed page was already counted when it was first asked for.
          if (!pages.failed) props.onShowMore();
        }}
        className={REVEAL_ROW_CLASS_NAME}
      >
        {/* Plus means "add", so revealing more uses a chevron. */}
        <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
        {pages.loading
          ? gt`Loading`
          : pages.failed
            ? gt`Could not load older threads. Retry`
            : gt`${plural(
                { count },
                { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` },
              )}`}
      </button>
    </li>
  );
}
