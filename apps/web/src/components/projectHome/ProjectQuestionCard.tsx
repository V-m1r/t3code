import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { LinkRequestItem } from "@t3tools/client-runtime/link-request";
import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useProjectHomeThreads } from "../../hooks/useProjectHomeThreads";
import { useProjectThreadRepository } from "../../hooks/useProjectThreadRepository";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { derivePendingUserInputs, type PendingUserInput } from "../../session-logic";
import { useThreadStructureValue } from "../../state/entities";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ChildApprovalBody } from "../chat/ChildThreadApprovals";
import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { LinkRequestCard } from "../chat/LinkRequestCard";
import { SecretRequestCard } from "../chat/SecretRequestCard";
import { APPROVAL_PRESENTATION } from "../chat/TimelinePendingApprovalRow";
import { Button } from "../ui/button";
import { ProjectThreadIcon, projectThreadToneClassName } from "./projectThreadStatus";

/** The statuses in which a thread stands still until the user answers it. */
const ASKING: ReadonlySet<ThreadListStatus> = new Set(["input", "approval", "action", "request"]);

/** What the user can settle above the main thread's message box. The rest opens its thread. */
const ANSWERED_HERE: ReadonlySet<ThreadListStatus> = new Set(["input", "approval"]);

/** The card for a secret or a machine to link, which the thread shows in its own conversation. */
const selectWaitingCard = (thread: ThreadStructure | null) =>
  thread?.turnItems.find(
    (item): item is SecretRequestItem | LinkRequestItem =>
      (item.type === "secret_request" || item.type === "link_request") && item.status === "waiting",
  ) ?? null;

/**
 * The threads of a project that wait for an answer, those that can have it in place first. None
 * unless `threadId` is the project's main one.
 */
export function useAskingProjectThreads(
  project: EnvironmentProject | null,
  threadId: ThreadId | null,
): ReadonlyArray<EnvironmentThreadShell> {
  const asking = useProjectHomeThreads(project, threadId).open.filter((thread) =>
    ASKING.has(resolveThreadListStatus(thread)),
  );
  const answeredHere = (thread: EnvironmentThreadShell) =>
    Number(ANSWERED_HERE.has(resolveThreadListStatus(thread)));
  return asking.toSorted((left, right) => answeredHere(right) - answeredHere(left));
}

/** Above a project's main composer: what one of its threads asks, to be answered right there. */
export function ProjectQuestionCard(props: {
  readonly project: EnvironmentProject;
  /** At least one. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly canOperate: boolean;
}) {
  const { project, threads } = props;
  // Another thread that starts to ask never takes the place of the question being read.
  const [shownId, setShownId] = useState(threads[0]?.id);
  const thread = threads.find(({ id }) => id === shownId) ?? threads[0];
  if (thread === undefined) return null;
  if (thread.id !== shownId) setShownId(thread.id);
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root data-project-question="true">
        <ThreadQuestion
          key={thread.id}
          project={project}
          thread={thread}
          waitingCount={threads.length - 1}
          canOperate={props.canOperate}
        />
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function ThreadQuestion(props: {
  readonly project: EnvironmentProject;
  readonly thread: EnvironmentThreadShell;
  readonly waitingCount: number;
  readonly canOperate: boolean;
}) {
  const { project, thread, waitingCount } = props;
  const gt = useGT();
  const m = useMessages();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  // Only the question on screen is read; the other threads stay unopened.
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const waitingCard = useThreadStructureValue(threadRef, selectWaitingCard);
  const request = derivePendingUserInputs(pending?.userInputs ?? [])[0];
  const status = resolveThreadListStatus(thread);
  const repository = useProjectThreadRepository(project, thread);
  const heading = (
    <span className="flex min-w-0 items-center gap-2 text-sm">
      <ProjectThreadIcon thread={thread} />
      <span
        className="min-w-0 truncate font-medium text-foreground"
        dir={textDirection(thread.title)}
      >
        {thread.title}
      </span>
      {repository === null ? null : (
        <span className="min-w-0 truncate text-xs text-muted-foreground max-sm:hidden">
          {repository}
        </span>
      )}
    </span>
  );
  const badge = (
    <span
      className={cn(
        "shrink-0 text-xs font-medium tabular-nums",
        projectThreadToneClassName(gt, thread),
      )}
    >
      {waitingCount === 0
        ? gt({ context: "a project thread" })`Needs you`
        : gt({
            context: "a project thread, and how many others wait as well",
          })`Needs you, ${{ count: waitingCount }} more waiting`}
    </span>
  );

  // Only a choice can be made here: words typed below go to the main conversation.
  if (
    request !== undefined &&
    status === "input" &&
    request.responseCapability !== "not_resumable" &&
    request.questions.every(({ options, required }) => options.length > 0 || required === false)
  ) {
    return (
      <AnswerableQuestion
        key={request.requestId}
        project={project}
        thread={thread}
        request={request}
        heading={heading}
        badge={badge}
        canOperate={props.canOperate}
      />
    );
  }
  const header = (
    <div className="flex min-w-0 items-center justify-between gap-2">
      {heading}
      {badge}
    </div>
  );
  const approval = status === "approval" ? pending?.approvals[0] : undefined;
  if (approval !== undefined) {
    return (
      <div className="px-3 py-1.5">
        {header}
        <div className="mt-1 text-xs">
          {approval.pushHooks ? null : (
            <p className="mb-1 text-muted-foreground">
              {m(APPROVAL_PRESENTATION[approval.requestKind].label)}
            </p>
          )}
          <ChildApprovalBody
            key={approval.requestId}
            entry={{ thread: threadRef, approval }}
            staleNote={<T>Its session ended before you answered. Open the thread to go on.</T>}
            actions={
              <span className="ms-auto self-end">
                <OpenThreadButton thread={thread} project={project} />
              </span>
            }
          />
        </div>
      </div>
    );
  }
  if (request === undefined && waitingCard !== null) {
    return (
      <div className="flex flex-col gap-1.5 px-3 py-1.5">
        {header}
        {waitingCard.type === "secret_request" ? (
          <SecretRequestCard
            key={waitingCard.id}
            environmentId={thread.environmentId}
            item={waitingCard}
            visibility="local"
          />
        ) : (
          <LinkRequestCard
            key={waitingCard.id}
            environmentId={thread.environmentId}
            item={waitingCard}
            visibility="local"
          />
        )}
      </div>
    );
  }
  const text =
    status === "input"
      ? (request?.questions[0]?.question ?? gt`Waiting for your answer`)
      : status === "approval"
        ? gt`Waiting for your approval`
        : gt({ context: "a project thread" })`Waiting on you`;
  return (
    <div className="px-3 py-1.5">
      {header}
      <div className="mt-1 flex items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p
            className="line-clamp-4 text-sm leading-relaxed wrap-anywhere text-foreground/85"
            dir="auto"
          >
            {text}
          </p>
        </div>
        <OpenThreadButton thread={thread} project={project} />
      </div>
    </div>
  );
}

function OpenThreadButton(props: {
  readonly thread: EnvironmentThreadShell;
  readonly project: EnvironmentProject;
}) {
  const { homeThreadId } = props.project;
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const threadRef = scopeThreadRef(props.thread.environmentId, props.thread.id);
  return (
    <Button
      size="xs"
      variant="outline"
      {...trigger((intent) =>
        openSideThread({
          threadRef,
          panelRef:
            homeThreadId == null
              ? threadRef
              : scopeThreadRef(props.project.environmentId, homeThreadId),
          intent,
          navigate: (target) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(target),
            }),
        }),
      )}
    >
      <T>Open thread</T>
    </Button>
  );
}

function AnswerableQuestion(props: {
  readonly project: EnvironmentProject;
  readonly thread: EnvironmentThreadShell;
  readonly request: PendingUserInput;
  readonly heading: ReactNode;
  readonly badge: ReactNode;
  readonly canOperate: boolean;
}) {
  const { request, thread } = props;
  const { environmentId } = thread;
  const gt = useGT();
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput);
  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [questionIndex, setQuestionIndex] = useState(0);
  const [responding, setResponding] = useState(false);
  const progress = derivePendingUserInputProgress(request.questions, answers, questionIndex);

  const advance = async () => {
    if (responding || !progress.canAdvance) return;
    if (!progress.isLastQuestion) {
      setQuestionIndex(progress.questionIndex + 1);
      return;
    }
    const resolved = buildPendingUserInputAnswers(request.questions, answers);
    if (resolved === null) return;
    setResponding(true);
    const result = await respond({
      environmentId,
      input: { threadId: thread.id, requestId: request.requestId, answers: resolved },
    });
    // Once it is answered the thread stops asking, which takes this card away.
    if (result._tag === "Failure") setResponding(false);
  };

  // Picking the only answer moves on by itself; with several to pick, or none, a button does.
  const sends =
    progress.activeQuestion?.multiSelect === true || progress.activeQuestion?.required === false;

  return (
    <ComposerPendingUserInputPanel
      asker={{
        heading: props.heading,
        status: <span className="px-1">{props.badge}</span>,
        footer:
          sends || progress.questionIndex > 0 ? (
            <div className="flex items-center justify-between px-3 pt-1 pb-1.5">
              {progress.questionIndex === 0 ? (
                <span />
              ) : (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={responding}
                  onClick={() => setQuestionIndex(progress.questionIndex - 1)}
                >
                  <T context="to the previous question">Back</T>
                </Button>
              )}
              {sends ? (
                <Button
                  size="xs"
                  disabled={responding || !props.canOperate || !progress.canAdvance}
                  onClick={() => void advance()}
                >
                  {progress.isLastQuestion ? gt`Send answer` : gt`Next question`}
                </Button>
              ) : null}
            </div>
          ) : null,
      }}
      pendingUserInputs={[{ ...request, dismissible: false }]}
      cwd={thread.worktreePath ?? props.project.workspaceRoot}
      threadRef={scopeThreadRef(environmentId, thread.id)}
      disabled={!props.canOperate}
      respondingRequestIds={responding ? [request.requestId] : []}
      answers={answers}
      questionIndex={progress.questionIndex}
      onToggleOption={(questionId, optionValue) => {
        const question = request.questions.find(({ id }) => id === questionId);
        if (question === undefined) return false;
        setAnswers((current) => ({
          ...current,
          [questionId]: togglePendingUserInputOptionSelection(
            question,
            current[questionId],
            optionValue,
          ),
        }));
        return true;
      }}
      onAdvance={() => void advance()}
      onDismiss={() => undefined}
    />
  );
}
