import {
  hiddenPullRequestSummary,
  type ProjectPullRequest,
  projectPullRequests,
} from "@t3tools/client-runtime/state/project-home";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, useGT, useMessages } from "gt-react";
import { CircleXIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { textDirection } from "../../textDirection";
import { PULL_REQUEST_STATE_PRESENTATION, PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import {
  PullRequestConflictGlyph,
  pullRequestChecksStatePresentation,
  PullRequestReviewDecisionGlyph,
  resolvePullRequestState,
} from "../pullRequest/pullRequestPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { preloadPullRequestDetailPanel } from "./rightPanelSurfacePreload";
import { ThreadDetailsControl, ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

/** Rows shown before the line for the rest. */
const SHOWN_COUNT = 3;

const MERGED_TONE = PULL_REQUEST_STATE_PRESENTATION.merged.toneClassName;

function ProjectPullRequestRow(props: {
  readonly pullRequest: ProjectPullRequest;
  readonly panelRef: ScopedThreadRef;
}) {
  const { link, thread } = props.pullRequest;
  const { snapshot } = link;
  const gt = useGT();
  const m = useMessages();
  const openPullRequest = useOpenPrLink(props.panelRef);
  const state = snapshot === null ? null : resolvePullRequestState(snapshot, m);
  const Icon = state?.Icon ?? PullRequestGlyph.pullRequest;
  // Until it has been read from the host, the thread's title says what it is about.
  const title = snapshot?.title ?? thread.title;
  const reference = `${link.repository.split("/").at(-1)} #${link.number}`;
  const isOpen = snapshot?.state === "open";
  const checks =
    isOpen && snapshot.checksState
      ? pullRequestChecksStatePresentation(snapshot.checksState, m)
      : null;
  return (
    <ThreadDetailsControl
      size="sm"
      variant="ghost"
      multiline
      className="w-full"
      onPointerEnter={preloadPullRequestDetailPanel}
      onFocus={preloadPullRequestDetailPanel}
      onClick={(event) => void openPullRequest(event, link.url)}
    >
      <Icon
        role={state === null ? undefined : "img"}
        aria-label={state?.label}
        aria-hidden={state === null ? true : undefined}
        className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, state?.toneClassName)}
      />
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span
          className="truncate text-sm font-medium text-foreground/85"
          dir={textDirection(title)}
        >
          {title}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs font-normal text-muted-foreground">
          <span className="truncate tabular-nums">{reference}</span>
          {isOpen && snapshot.isDraft ? <span className="shrink-0">{gt`Draft`}</span> : null}
        </span>
      </span>
      {isOpen ? (
        <span className="flex shrink-0 items-center gap-1.5">
          <PullRequestConflictGlyph
            state={snapshot.state}
            isDraft={snapshot.isDraft}
            baseBranch={snapshot.baseBranch}
            {...(snapshot.mergeability === undefined
              ? {}
              : { mergeability: snapshot.mergeability })}
          />
          {snapshot.reviewDecision ? (
            <PullRequestReviewDecisionGlyph decision={snapshot.reviewDecision} />
          ) : null}
          {checks ? (
            <SharedTooltipTrigger
              render={<span className="inline-flex shrink-0" />}
              label={checks.label}
            >
              <checks.Icon
                role="img"
                aria-label={checks.label}
                className={cn("size-3.5", checks.toneClassName)}
              />
            </SharedTooltipTrigger>
          ) : null}
        </span>
      ) : null}
    </ThreadDetailsControl>
  );
}

/** Every pull request of a project's threads, so its state shows without opening one of them. */
export function ThreadDetailsProjectPullRequests(props: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly panelRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const [showsAll, setShowsAll] = useState(false);
  const pullRequests = projectPullRequests(props.threads);
  if (pullRequests.length === 0) return null;
  const openCount = pullRequests.filter(({ isOpen }) => isOpen).length;
  const allMerged = pullRequests.every(({ link }) => link.snapshot?.state === "merged");
  const hidden = pullRequests.slice(SHOWN_COUNT);
  const summary = hiddenPullRequestSummary(hidden);
  const row = (pullRequest: ProjectPullRequest) => (
    <ProjectPullRequestRow
      key={pullRequest.key}
      pullRequest={pullRequest}
      panelRef={props.panelRef}
    />
  );
  return (
    <ThreadDetailsSection
      headingId="project-home-pull-requests"
      title={gt`Pull requests`}
      actions={
        <span
          className={cn("text-2xs tabular-nums", allMerged ? MERGED_TONE : "text-muted-foreground")}
        >
          {allMerged
            ? gt({ context: "every pull request of the project is merged" })`All merged`
            : openCount === 0
              ? gt({ context: "no pull request is open" })`None open`
              : gt`${plural(
                  { count: openCount },
                  {
                    one: part`${{ count: openCount }} open`,
                    other: part`${{ count: openCount }} open`,
                  },
                )}`}
        </span>
      }
    >
      <div>
        {pullRequests.slice(0, SHOWN_COUNT).map(row)}
        {hidden.length === 0 ? null : (
          <ThreadDetailsMoreButton
            expanded={showsAll}
            remaining={hidden.length}
            label={
              summary.open === 0
                ? gt`${{ count: hidden.length }} more`
                : gt`${{ count: hidden.length }} more, ${{ open: summary.open }} open`
            }
            detail={<HiddenProblems failing={summary.failing} conflicts={summary.conflicts} />}
            onToggle={() => setShowsAll((value) => !value)}
          />
        )}
        {showsAll ? hidden.map(row) : null}
      </div>
    </ThreadDetailsSection>
  );
}

/** What waits behind the line that holds back pull requests, so nothing broken goes unseen. */
function HiddenProblems(props: { readonly failing: number; readonly conflicts: number }) {
  const gt = useGT();
  const failing = gt({
    context: "pull requests whose checks fail",
  })`${{ count: props.failing }} failing`;
  const conflicts = gt`${plural(
    { count: props.conflicts },
    {
      one: part`${{ count: props.conflicts }} conflict`,
      other: part`${{ count: props.conflicts }} conflicts`,
    },
  )}`;
  // Side by side the words would push out how many pull requests there are.
  const both = props.failing > 0 && props.conflicts > 0;
  const problem = (count: number, label: string, icon: ReactNode) =>
    count === 0 ? null : (
      <span className="flex items-center gap-1">
        {both ? (
          <>
            <span aria-hidden>{count}</span>
            <span className="sr-only">{label}</span>
          </>
        ) : (
          label
        )}
        {icon}
      </span>
    );
  return (
    <span className="flex shrink-0 items-center gap-2 text-xs font-medium text-destructive tabular-nums">
      {problem(props.failing, failing, <CircleXIcon aria-hidden className="size-3.5" />)}
      {problem(
        props.conflicts,
        conflicts,
        <PullRequestGlyph.conflicting aria-hidden className="size-3.5" />,
      )}
    </span>
  );
}
