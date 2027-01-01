import { useAtomValue } from "@effect/atom-react";
import type { HandoffRequestItem } from "@t3tools/client-runtime/handoff-request";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { resolveProjectThreadStage } from "@t3tools/client-runtime/state/project-home";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectMovePlan,
  ProjectMoveRequest,
  ProjectMoveStartInput,
  ProjectMoveWhenBusy,
} from "@t3tools/contracts/projectMove";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { checkProjectMove, type ProjectMoveCheck } from "@t3tools/shared/projectMoveCheck";
import { part, plural, T, useGT, useLocale, useMessages } from "gt-react";
import {
  CalendarClockIcon,
  FileLockIcon,
  FilesIcon,
  FolderGit2Icon,
  LinkIcon,
  MessageSquareIcon,
  MonitorUpIcon,
  SmartphoneIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { useQuietThreadShells } from "~/state/entities";
import { useEnvironmentMachine, useEnvironmentMachines } from "~/state/environments";
import { projectMoveEnvironment } from "~/state/projectMove";
import { threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn, randomUUID } from "../../lib/utils";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useProjectMoveTarget } from "./useProjectMoveTarget";

/** Threads that stay are named one by one up to here. */
const STAYING_SHOWN = 4;

/** A project's agent asks to move it, or some of its threads. */
export function ProjectMoveCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem & { readonly move: ProjectMoveRequest };
}) {
  const { environmentId, item } = props;
  const { threadId } = item;
  const gt = useGT();
  const target = useProjectMoveTarget({
    environmentId,
    threadId,
    turnItemId: item.id,
    suggested: item.environmentId,
  });
  const canMove = useAtomValue(projectMoveEnvironment.start.permissionAtom(environmentId));
  const start = useAtomCommand(projectMoveEnvironment.start, { reportFailure: false });
  const decline = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  // Sending the same id again starts nothing twice.
  const [moveId] = useState(randomUUID);
  // Threads start and stop while the card is open, and the plan is from when it opened.
  const activeIds = new Set(
    useQuietThreadShells()
      .filter(
        (thread) =>
          thread.environmentId === environmentId &&
          // Also one that ended its turn and waits for a command in the background.
          resolveProjectThreadStage(thread) === "working",
      )
      .map((thread) => thread.id),
  );
  const outcome = (
    result: Awaited<ReturnType<typeof start>> | Awaited<ReturnType<typeof decline>>,
  ) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
    const failure = squashAtomCommandFailure(result);
    return failure instanceof Error ? failure.message : gt`The project could not be moved.`;
  };
  return (
    <ProjectMoveForm
      hereId={environmentId}
      target={target}
      threadIds={item.move.threadIds}
      activeIds={activeIds}
      canMove={canMove}
      onMove={async (choice) =>
        outcome(
          await start({
            environmentId,
            input: { ...choice, threadId, moveId, turnItemId: item.id },
          }),
        )
      }
      onDecline={async () =>
        outcome(await decline({ environmentId, input: { threadId, turnItemId: item.id } }))
      }
    />
  );
}

/** What goes, what stays, what will be missing, and one button. */
export function ProjectMoveForm(props: {
  readonly hereId: EnvironmentId;
  readonly target: ReturnType<typeof useProjectMoveTarget>;
  /** The threads the agent named; absent for the whole project. */
  readonly threadIds: ReadonlyArray<ThreadId> | undefined;
  /** The threads that work right now. */
  readonly activeIds: ReadonlySet<ThreadId>;
  readonly canMove: boolean;
  /** Both resolve to what went wrong, or null. */
  readonly onMove: (
    choice: Pick<ProjectMoveStartInput, "environmentId" | "threadIds" | "whenBusy" | "leaveFiles">,
  ) => Promise<string | null>;
  readonly onDecline: () => Promise<string | null>;
}) {
  const { canMove, target } = props;
  const gt = useGT();
  const m = useMessages();
  const machineKinds = useEnvironmentMachines();
  const { chosen, here, plan } = target;
  const [scope, setScope] = useState<"threads" | "project">(
    props.threadIds === undefined ? "project" : "threads",
  );
  const [whenBusy, setWhenBusy] = useState<ProjectMoveWhenBusy>("stop");
  const [leaveFiles, setLeaveFiles] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);

  const answer = async (send: () => Promise<string | null>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const failure = await send().finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    setError(failure);
  };

  const threadIds = scope === "threads" ? props.threadIds : undefined;
  const check =
    plan === null
      ? null
      : checkProjectMove({
          plan: { ...plan, destinationProblem: target.unanswered },
          destination: target.destination,
          machine: chosen?.label,
          threadIds,
          resolve: m,
        });
  const problem =
    chosen === undefined
      ? null
      : chosen.away
        ? gt`${{ machine: chosen.label }} is not answering, so nothing moves and everything goes on here. Once it is awake and online, this button works again.`
        : (target.linkProblem ?? check?.problem ?? null);
  const disabled = submitting || !canMove;
  const move = async () => {
    if (chosen === undefined) return null;
    if (target.needsLink) {
      const failure = await target.link();
      if (failure !== null) return failure;
    }
    return props.onMove({
      environmentId: chosen.environmentId,
      ...(threadIds === undefined ? {} : { threadIds: [...threadIds] }),
      whenBusy,
      ...(leaveFiles ? { leaveFiles } : {}),
    });
  };

  return (
    <section
      data-v2-item-type="handoff_request"
      data-project-move="pending"
      aria-label={gt`Continue on another machine?`}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1">
        <MonitorUpIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <h3 className="min-w-0 flex-1 text-sm font-medium text-foreground">
          <T>Continue on another machine?</T>
        </h3>
      </div>
      <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
        {props.threadIds === undefined && plan !== null ? (
          <p className="min-w-0 px-1 text-xs text-muted-foreground">
            {gt`${{ project: plan.title }} moves with its conversations and its code, uncommitted changes included. The copies on ${{ machine: here }} become read-only.`}
          </p>
        ) : null}
        <Select
          value={chosen?.environmentId ?? null}
          disabled={disabled || target.machines.length === 0}
          onValueChange={(value) => {
            if (value) target.pick(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Machine to continue on`}>
            <SelectValue>
              {chosen === undefined ? (
                plan === null && target.planError === null ? (
                  gt`Looking at what would move…`
                ) : target.machines.length === 0 ? (
                  gt`No other machine to move to`
                ) : (
                  gt`Choose a machine`
                )
              ) : (
                <MachineOption
                  kind={machineKinds.get(chosen.environmentId) ?? "server"}
                  label={
                    !chosen.away
                      ? chosen.label
                      : chosen.lastSeenAt === null
                        ? gt`${{ machine: chosen.label }}: not answering`
                        : gt`${{ machine: chosen.label }}: not answering, last seen ${{ time: formatRelativeTimeLabel(chosen.lastSeenAt, m) }}`
                  }
                />
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {target.machines.map((machine) => (
              <SelectItem key={machine.environmentId} value={machine.environmentId}>
                <MachineOption
                  kind={machineKinds.get(machine.environmentId) ?? "server"}
                  label={
                    machine.away
                      ? gt`${{ machine: machine.label }}: not answering`
                      : machine.needsLink
                        ? gt`${{ machine: machine.label }} (not linked yet)`
                        : machine.label
                  }
                />
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {plan === null || check === null ? null : (
          <>
            {props.threadIds === undefined ? null : (
              <MoveScope
                plan={plan}
                threadIds={props.threadIds}
                activeIds={props.activeIds}
                here={here}
                value={scope}
                disabled={disabled}
                onChange={setScope}
              />
            )}
            <MoveRows
              hereId={props.hereId}
              activeIds={props.activeIds}
              plan={plan}
              check={check}
              machine={chosen?.label ?? gt`the other machine`}
              here={here}
              whole={scope === "project"}
              blocked={problem !== null}
              whenBusy={whenBusy}
              onWhenBusy={setWhenBusy}
              leaveFiles={leaveFiles}
              onLeaveFiles={setLeaveFiles}
              disabled={disabled}
            />
            {target.needsLink && target.linkProblem === null ? (
              <MoveRow
                icon={<LinkIcon />}
                title={
                  target.linkedBefore
                    ? gt`Links the two machines again`
                    : gt`Links the two machines, this first time`
                }
                detail={gt`From then on, agents on each machine can work on the other with full access.`}
              />
            ) : null}
          </>
        )}
        {(error ?? target.planError ?? problem) !== null ? (
          <p
            role="alert"
            className={cn(
              "px-1 text-xs",
              // A machine that sleeps is nothing gone wrong.
              error === null && target.planError === null && chosen?.away === true
                ? "text-muted-foreground"
                : "text-destructive",
            )}
          >
            {error ?? target.planError ?? problem}
          </p>
        ) : !canMove ? (
          <p className="px-1 text-xs text-muted-foreground">
            <T>Only someone who can run agents on this machine can move it or decline.</T>
          </p>
        ) : target.asking ? (
          <p className="px-1 text-xs text-muted-foreground">
            {gt`Asking ${{ machine: chosen?.label ?? "" }}…`}
          </p>
        ) : plan !== null && target.machines.length === 0 ? (
          <p className="px-1 text-xs text-muted-foreground">
            <T>
              Connect this app to the other machine in Settings → Environments. It shows up here.
            </T>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-1">
          <Button
            type="button"
            disabled={
              disabled || chosen === undefined || problem !== null || target.destination === null
            }
            onClick={() => void answer(move)}
          >
            {target.needsLink && target.linkProblem === null ? <T>Link and move</T> : <T>Move</T>}
          </Button>
          <Button
            type="button"
            variant="ghost-muted"
            disabled={disabled}
            onClick={() => void answer(props.onDecline)}
          >
            <T>Not now</T>
          </Button>
        </div>
      </div>
    </section>
  );
}

export function MachineOption(props: {
  readonly kind: Parameters<typeof EnvironmentMachineIcon>[0]["kind"];
  readonly label: string;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <EnvironmentMachineIcon aria-hidden kind={props.kind} className="size-4 shrink-0" />
      <span className="min-w-0 truncate" dir="auto">
        {props.label}
      </span>
    </span>
  );
}

/** Only the threads the agent named, or everything. */
function MoveScope(props: {
  readonly plan: ProjectMovePlan;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly activeIds: ReadonlySet<ThreadId>;
  readonly here: string;
  readonly value: "threads" | "project";
  readonly disabled: boolean;
  readonly onChange: (scope: "threads" | "project") => void;
}) {
  const gt = useGT();
  const named = props.plan.threads.filter((thread) => props.threadIds.includes(thread.threadId));
  const others = props.plan.threads.filter((thread) => thread.main !== true).length;
  const busy = props.plan.threads.filter((thread) => props.activeIds.has(thread.threadId)).length;
  const [only] = named;
  return (
    <RadioGroup
      aria-label={gt`What moves`}
      value={props.value}
      disabled={props.disabled}
      onValueChange={(value) => props.onChange(value as "threads" | "project")}
      className="mx-1.5"
    >
      <ScopeOption
        value="threads"
        title={
          named.length === 1 && only !== undefined
            ? gt`Only ${{ thread: only.title }}`
            : gt`Only these ${{ count: named.length }} threads`
        }
        detail={gt`The main thread and the others keep running on ${{ machine: props.here }}. Reports still arrive in this conversation.`}
      />
      <ScopeOption
        value="project"
        title={gt`The whole project`}
        detail={[
          gt`${plural(
            { count: others },
            {
              one: part`The main thread and ${{ count: others }} thread.`,
              other: part`The main thread and ${{ count: others }} threads.`,
            },
          )}`,
          busy === 0
            ? ""
            : gt`${plural(
                { count: busy },
                {
                  one: part`${{ count: busy }} of them is working.`,
                  other: part`${{ count: busy }} of them are working.`,
                },
              )}`,
        ].join(" ")}
      />
    </RadioGroup>
  );
}

function ScopeOption(props: {
  readonly value: string;
  readonly title: string;
  readonly detail: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-sm">
      <Radio value={props.value} className="mt-0.5" />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium text-foreground" dir="auto">
          {props.title}
        </span>
        <span className="text-xs text-muted-foreground">{props.detail}</span>
      </span>
    </label>
  );
}

export function MoveRow(props: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2.5 px-1">
      <span
        aria-hidden
        className="flex h-5 shrink-0 items-center text-icon-muted [&_svg]:size-4 [&_svg]:shrink-0"
      >
        {props.icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium wrap-anywhere text-foreground" dir="auto">
          {props.title}
        </p>
        {props.detail === undefined ? null : (
          <p className="mt-0.5 text-xs wrap-anywhere text-muted-foreground" dir="auto">
            {props.detail}
          </p>
        )}
      </div>
      {props.action}
    </div>
  );
}

function RowSelect<Value extends string>(props: {
  readonly label: string;
  readonly value: Value;
  readonly disabled: boolean;
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly onChange: (value: Value) => void;
}) {
  return (
    <Select
      value={props.value}
      disabled={props.disabled}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger size="xs" className="w-auto min-w-0 shrink-0" aria-label={props.label}>
        <SelectValue>
          {props.options.find((option) => option.value === props.value)?.label}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {props.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** One row for each thing worth knowing before the move. What goes without saying has none. */
function MoveRows(props: {
  readonly hereId: EnvironmentId;
  readonly activeIds: ReadonlySet<ThreadId>;
  readonly plan: ProjectMovePlan;
  readonly check: ProjectMoveCheck;
  readonly machine: string;
  readonly here: string;
  readonly whole: boolean;
  /** Something is in the way, so these say what would happen. */
  readonly blocked: boolean;
  readonly whenBusy: ProjectMoveWhenBusy;
  readonly onWhenBusy: (value: ProjectMoveWhenBusy) => void;
  readonly leaveFiles: boolean;
  readonly onLeaveFiles: (value: boolean) => void;
  readonly disabled: boolean;
}) {
  const { blocked, check, here, machine, plan, whenBusy, whole } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const hereKind = useEnvironmentMachine(props.hereId);
  const list = (names: ReadonlyArray<string>) => formatConjunctionList(names, locale, m);
  const others = check.moving.filter((thread) => thread.main !== true);
  const busy = check.moving.filter((thread) => props.activeIds.has(thread.threadId));
  const changedFiles = others.reduce((sum, thread) => sum + thread.changedFiles, 0);
  const shownStaying =
    check.staying.length > STAYING_SHOWN
      ? check.staying.slice(0, STAYING_SHOWN - 1)
      : check.staying;
  const moreStaying = check.staying.slice(shownStaying.length);

  const busyDetail =
    busy.length === 0
      ? undefined
      : blocked
        ? gt`${plural(
            { count: busy.length },
            {
              one: part`${{ count: busy.length }} is working. It goes on until you press Move.`,
              other: part`${{ count: busy.length }} are working. They go on until you press Move.`,
            },
          )}`
        : whenBusy === "stop"
          ? gt`${plural(
              { count: busy.length },
              {
                one: part`${{ count: busy.length }} is working. It stops now and carries on there.`,
                other: part`${{ count: busy.length }} are working. They stop now and carry on there.`,
              },
            )}`
          : gt`${plural(
              { count: busy.length },
              {
                one: part`${{ count: busy.length }} is working. It moves when its turn ends.`,
                other: part`${{ count: busy.length }} are working. Each moves when its turn ends.`,
              },
            )}`;
  const busyAction =
    busy.length === 0 || blocked ? undefined : (
      <RowSelect
        label={gt`Threads that are working`}
        value={whenBusy}
        disabled={props.disabled}
        onChange={props.onWhenBusy}
        options={[
          { value: "stop", label: gt`Stop now` },
          { value: "wait", label: gt`Let them finish` },
        ]}
      />
    );
  const files = whole ? plan.files : null;

  return (
    <>
      {!whole ? null : (
        <MoveRow
          icon={<MessageSquareIcon />}
          title={
            others.length === 0
              ? blocked
                ? gt`The main thread would move`
                : gt`The main thread moves`
              : blocked
                ? gt`${plural(
                    { count: others.length },
                    {
                      one: part`The main thread and ${{ count: others.length }} thread would move`,
                      other: part`The main thread and ${{ count: others.length }} threads would move`,
                    },
                  )}`
                : gt`${plural(
                    { count: others.length },
                    {
                      one: part`The main thread and ${{ count: others.length }} thread move`,
                      other: part`The main thread and ${{ count: others.length }} threads move`,
                    },
                  )}`
          }
          detail={busyDetail}
          action={busyAction}
        />
      )}
      {whole || busyDetail === undefined ? null : (
        <MoveRow
          icon={<MessageSquareIcon />}
          title={gt`Work is going on`}
          detail={busyDetail}
          action={busyAction}
        />
      )}
      {whole || changedFiles === 0 ? null : (
        <MoveRow
          icon={<FolderGit2Icon />}
          title={gt`${plural(
            { count: changedFiles },
            {
              one: part`Its branch and ${{ count: changedFiles }} changed file come along`,
              other: part`Its branch and ${{ count: changedFiles }} changed files come along`,
            },
          )}`}
          detail={gt`They land in a checkout of their own. What you are editing in your own folders there is not touched.`}
        />
      )}
      {shownStaying.map((thread) => (
        <MoveRow
          key={thread.threadId}
          icon={
            thread.usesDevice === true ? (
              <SmartphoneIcon />
            ) : (
              <EnvironmentMachineIcon kind={hereKind} />
            )
          }
          title={gt`${{ thread: thread.title }} stays here`}
          detail={thread.stays ?? undefined}
        />
      ))}
      {moreStaying.length === 0 ? null : (
        <MoveRow
          icon={<EnvironmentMachineIcon kind={hereKind} />}
          title={gt`${{ count: moreStaying.length }} more threads stay here`}
          detail={list(moreStaying.map((thread) => thread.title))}
        />
      )}
      <CloneRows check={check} />
      {files === null ? null : files.tooLarge ? (
        <MoveRow
          icon={<FilesIcon />}
          title={gt`The files in the project's folder stay here`}
          detail={gt`Together they are more than a move carries.`}
        />
      ) : (
        <MoveRow
          icon={<FilesIcon />}
          title={gt`${plural(
            { count: files.count },
            {
              one: part`${{ count: files.count }} file in the project's folder, ${{ size: formatBytes(files.bytes) }}`,
              other: part`${{ count: files.count }} files in the project's folder, ${{ size: formatBytes(files.bytes) }}`,
            },
          )}`}
          detail={
            props.leaveFiles
              ? gt`Your notes and other files outside the repositories. They stay here, and agents on ${{ machine }} do not see them.`
              : gt`Your notes and other files outside the repositories. They are copied, and nothing on ${{ machine }} is overwritten.`
          }
          action={
            <RowSelect
              label={gt`Files in the project's folder`}
              value={props.leaveFiles ? "leave" : "copy"}
              disabled={props.disabled}
              onChange={(value) => props.onLeaveFiles(value === "leave")}
              options={[
                { value: "copy", label: gt`Copy them` },
                { value: "leave", label: gt`Leave them here` },
              ]}
            />
          }
        />
      )}
      {check.withoutEnvFile.length === 0 ? null : (
        <MoveRow
          icon={<FileLockIcon />}
          title={gt`.env files are not copied`}
          detail={gt`${{ machine }} has none for ${{ repositories: list(check.withoutEnvFile) }}. What needs their keys fails there until you add them.`}
        />
      )}
      {!whole || plan.scheduledTasks === 0 ? null : (
        <MoveRow
          icon={<CalendarClockIcon />}
          title={gt`${plural(
            { count: plan.scheduledTasks },
            {
              one: part`${{ count: plan.scheduledTasks }} scheduled task stays here`,
              other: part`${{ count: plan.scheduledTasks }} scheduled tasks stay here`,
            },
          )}`}
          detail={gt`They run only while ${{ machine: here }} is on.`}
        />
      )}
    </>
  );
}

/** What is cloned there first, with the room it takes, and what can never be. */
export function CloneRows({ check }: { readonly check: ProjectMoveCheck }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const list = (names: ReadonlyArray<string>) => formatConjunctionList(names, locale, m);
  return (
    <>
      {check.cloned.length === 0 ? null : (
        <MoveRow
          icon={<FolderGit2Icon />}
          title={gt`${plural(
            { count: check.cloned.length },
            {
              one: part`${{ repositories: list(check.cloned) }} is cloned there first`,
              other: part`${{ repositories: list(check.cloned) }} are cloned there first`,
            },
          )}`}
          detail={[
            check.alreadyThere === 0
              ? null
              : gt`${plural(
                  { count: check.alreadyThere },
                  {
                    one: part`The other repository is there already.`,
                    other: part`The other ${{ count: check.alreadyThere }} repositories are there already.`,
                  },
                )}`,
            check.freeBytes === null
              ? gt`This needs about ${{ needed: formatBytes(check.neededBytes) }}.`
              : gt`This needs about ${{ needed: formatBytes(check.neededBytes) }}, and ${{ free: formatBytes(check.freeBytes) }} is free.`,
          ]
            .filter((sentence) => sentence !== null)
            .join(" ")}
        />
      )}
      {check.missing.length === 0 ? null : (
        <MoveRow
          icon={<FolderGit2Icon />}
          title={gt`${{ repositories: list(check.missing) }} cannot be cloned there`}
          detail={gt`Without a remote there is nothing to clone from. Threads that work in it stay here.`}
        />
      )}
    </>
  );
}
