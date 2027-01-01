import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectMoveRecord, ProjectMoveThread } from "@t3tools/contracts/projectMove";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CircleIcon,
  MonitorUpIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import {
  useEnvironmentConnected,
  useEnvironmentLabel,
  useEnvironmentMachine,
} from "~/state/environments";
import { projectMoveEnvironment } from "~/state/projectMove";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { WorkLogButton } from "./WorkLog";

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;
/** Stops a move or starts it again. Resolves to what went wrong, or null. */
type ChangeMove = (change: "cancel" | "retry") => Promise<string | null>;

/** How a project's move goes. The machine the project leaves runs it, so only that one stops it. */
export function ProjectMoveProgress(props: {
  readonly record: ProjectMoveRecord;
  readonly onOpenThread: OpenThread;
}) {
  const { record } = props;
  const gt = useGT();
  const environmentId = record.from.environmentId;
  const connected = useEnvironmentConnected(environmentId);
  const permitted = useAtomValue(projectMoveEnvironment.start.permissionAtom(environmentId));
  const cancel = useAtomCommand(projectMoveEnvironment.cancel, { reportFailure: false });
  const retry = useAtomCommand(projectMoveEnvironment.retry, { reportFailure: false });
  const change: ChangeMove = async (kind) => {
    const target = {
      environmentId,
      input: { threadId: record.threadId, moveId: record.moveId },
    };
    const result = await (kind === "cancel" ? cancel(target) : retry(target));
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
    const failure = squashAtomCommandFailure(result);
    return failure instanceof Error ? failure.message : gt`That did not work.`;
  };
  return (
    <ProjectMoveSteps
      record={record}
      onOpenThread={props.onOpenThread}
      onChange={connected && permitted ? change : undefined}
    />
  );
}

/** Every thread with where it is. Once all is done it is one line, which opens the list. */
export function ProjectMoveSteps(props: {
  readonly record: ProjectMoveRecord;
  readonly onOpenThread: OpenThread;
  /** Absent while this app cannot reach the machine that runs the move. */
  readonly onChange: ChangeMove | undefined;
}) {
  const { record } = props;
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const to = useEnvironmentLabel(record.to.environmentId) ?? record.to.label;
  const from = useEnvironmentLabel(record.from.environmentId) ?? record.from.label;
  const leaving = record.threads.filter((thread) => thread.state !== "stays");
  const moved = record.threads.filter((thread) => thread.state === "moved");

  if (record.state === "finished") {
    return (
      <div data-project-move="finished">
        <WorkLogButton
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          icon={<CheckIcon aria-hidden className="size-3.5 text-icon-muted" />}
          label={
            <span className="inline-flex max-w-full items-center gap-1">
              <span className="truncate" dir="auto">
                <FinishedLabel record={record} to={to} from={from} />
              </span>
              <ChevronRightIcon
                aria-hidden
                className={cn("size-3.5 shrink-0 text-icon-muted", expanded && "rotate-90")}
              />
            </span>
          }
        />
        {expanded ? (
          <div className="mt-1 mb-2 rounded-xl border border-border/60 bg-card p-1">
            <MoveDetails {...props} to={to} from={from} />
          </div>
        ) : null}
      </div>
    );
  }

  const over = record.state === "failed" || record.state === "cancelled";
  return (
    <section
      data-project-move={record.state}
      aria-label={gt`Moving to ${{ machine: to }}`}
      className="mb-2 flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1">
        {record.state === "failed" ? (
          <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-destructive" />
        ) : (
          <MonitorUpIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        )}
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" dir="auto">
          {record.state === "failed"
            ? gt`Could not move to ${{ machine: to }}`
            : record.state === "cancelled"
              ? gt`Did not move to ${{ machine: to }}`
              : gt`Moving to ${{ machine: to }}`}
        </h3>
        {over ? null : (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {gt`${{ moved: moved.length }} of ${{ count: leaving.length }} moved`}
          </span>
        )}
      </div>
      {over ? (
        <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm text-foreground">
          <p dir="auto">{record.detail}</p>
          <p className="text-xs text-muted-foreground">
            {gt`Nothing left ${{ machine: from }}, and everything goes on there.`}
          </p>
          <MoveAction record={record} kind="retry" onChange={props.onChange} />
        </div>
      ) : (
        <MoveDetails {...props} to={to} from={from} />
      )}
    </section>
  );
}

function FinishedLabel(props: {
  readonly record: ProjectMoveRecord;
  readonly to: string;
  readonly from: string;
}) {
  const gt = useGT();
  const { from, to } = props;
  const { threads } = props.record;
  const moved = threads.filter((thread) => thread.state === "moved");
  const stays = threads.filter((thread) => thread.state === "stays").length;
  const others = moved.filter((thread) => thread.main !== true);
  const [only] = others;
  const went =
    moved.length === 0
      ? gt`Nothing moved to ${{ machine: to }}`
      : moved.length === others.length
        ? moved.length === 1 && only !== undefined
          ? gt`Moved ${{ thread: only.title }} to ${{ machine: to }}`
          : gt`Moved ${{ count: moved.length }} threads to ${{ machine: to }}`
        : others.length === 0
          ? gt`Moved the main thread to ${{ machine: to }}`
          : gt`${plural(
              { count: others.length },
              {
                one: part`Moved the main thread and ${{ count: others.length }} thread to ${{ machine: to }}`,
                other: part`Moved the main thread and ${{ count: others.length }} threads to ${{ machine: to }}`,
              },
            )}`;
  if (stays === 0) return went;
  return (
    <>
      {went}
      {" · "}
      {gt`${plural(
        { count: stays },
        {
          one: part`${{ count: stays }} stays on ${{ machine: from }}`,
          other: part`${{ count: stays }} stay on ${{ machine: from }}`,
        },
      )}`}
    </>
  );
}

function MoveDetails(props: {
  readonly record: ProjectMoveRecord;
  readonly to: string;
  readonly from: string;
  readonly onOpenThread: OpenThread;
  readonly onChange: ChangeMove | undefined;
}) {
  const { from, record, to } = props;
  const gt = useGT();
  const active = record.state === "preparing" || record.state === "moving";
  const notes = [
    ...(active && record.detail !== undefined ? [record.detail] : []),
    ...record.notes,
  ];
  return (
    <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-3.5 py-2.5">
      <ul className="flex min-w-0 flex-col gap-1.5">
        {record.threads.map((thread) => (
          <MoveThreadRow
            key={thread.threadId}
            thread={thread}
            record={record}
            to={to}
            from={from}
            onOpenThread={props.onOpenThread}
          />
        ))}
      </ul>
      {notes.length === 0 && !active ? null : (
        <div className="flex min-w-0 flex-col gap-1.5 border-t border-border/60 pt-2.5 text-xs text-muted-foreground">
          {notes.map((note) => (
            <p key={note} className="wrap-anywhere" dir="auto">
              {note}
            </p>
          ))}
          {active ? (
            <p>
              {gt`Keep ${{ machine: from }} open until everything has moved. If it closes earlier, the rest waits there and nothing is lost.`}
            </p>
          ) : null}
        </div>
      )}
      {active ? <MoveAction record={record} kind="cancel" onChange={props.onChange} /> : null}
    </div>
  );
}

function MoveThreadRow(props: {
  readonly thread: ProjectMoveThread;
  readonly record: ProjectMoveRecord;
  readonly to: string;
  readonly from: string;
  readonly onOpenThread: OpenThread;
}) {
  const { from, record, thread, to } = props;
  const gt = useGT();
  const fromKind = useEnvironmentMachine(record.from.environmentId);
  const title = thread.main === true ? gt`Main thread` : thread.title;
  const { movedThreadId } = thread;
  const changedFiles = thread.changedFiles ?? 0;
  const standing = {
    waiting: gt({ context: "a thread before it moves" })`Waiting`,
    moving:
      changedFiles === 0
        ? gt({ context: "a thread on its way" })`Moving`
        : gt`${plural(
            { count: changedFiles },
            {
              one: part`Sending ${{ count: changedFiles }} changed file`,
              other: part`Sending ${{ count: changedFiles }} changed files`,
            },
          )}`,
    moved: gt`On ${{ machine: to }}`,
    stays: gt`Stays on ${{ machine: from }}`,
  }[thread.state];
  return (
    <li className="flex min-w-0 items-start gap-2.5 text-sm" data-move-state={thread.state}>
      <span aria-hidden className="flex h-5 shrink-0 items-center">
        {thread.state === "moved" ? (
          <CheckIcon className="size-4 text-success-foreground" />
        ) : thread.state === "moving" ? (
          <CircleDashedIcon className="size-4 text-info-foreground" />
        ) : thread.state === "stays" ? (
          <EnvironmentMachineIcon kind={fromKind} className="size-4 text-icon-muted" />
        ) : (
          <CircleIcon className="size-4 text-icon-muted" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        {movedThreadId === undefined || thread.main === true ? (
          <span className="block truncate font-medium text-foreground/85" dir="auto">
            {title}
          </span>
        ) : (
          <button
            type="button"
            className="block max-w-full cursor-pointer truncate rounded-sm text-start font-medium text-foreground/85 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            dir="auto"
            onClick={() => props.onOpenThread(movedThreadId, record.to.environmentId)}
          >
            {title}
          </button>
        )}
        {thread.state !== "stays" || thread.reason === undefined ? null : (
          <span className="block text-xs wrap-anywhere text-muted-foreground" dir="auto">
            {thread.reason}
          </span>
        )}
      </span>
      <span
        className={cn(
          "shrink-0 text-xs leading-5",
          thread.state === "moving" ? "text-info-foreground" : "text-muted-foreground",
        )}
      >
        {standing}
      </span>
    </li>
  );
}

function MoveAction(props: {
  readonly record: ProjectMoveRecord;
  readonly kind: "cancel" | "retry";
  readonly onChange: ChangeMove | undefined;
}) {
  const { kind, onChange } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (onChange === undefined) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
      {error === null ? null : (
        <p role="alert" className="min-w-0 flex-1 text-xs text-destructive" dir="auto">
          {error}
        </p>
      )}
      <Button
        type="button"
        size="sm"
        variant={kind === "retry" ? "default" : "ghost-muted"}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          void onChange(kind)
            .then(setError)
            .finally(() => setBusy(false));
        }}
      >
        {kind === "retry" ? (
          <T>Try again</T>
        ) : props.record.state === "preparing" ? (
          <T>Stop moving</T>
        ) : (
          <T>Leave the rest here</T>
        )}
      </Button>
    </div>
  );
}
