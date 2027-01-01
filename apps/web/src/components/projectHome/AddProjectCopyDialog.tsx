import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectDestination } from "@t3tools/contracts/projectMove";
import { checkProjectMove } from "@t3tools/shared/projectMoveCheck";
import { T, useGT, useMessages } from "gt-react";
import { LinkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useEnvironmentMachines } from "../../state/environments";
import { projectMoveEnvironment } from "../../state/projectMove";
import { useAtomCommand } from "../../state/use-atom-command";
import { CloneRows, MachineOption, MoveRow } from "../chat/ProjectMoveCard";
import { useProjectMoveTarget } from "../chat/useProjectMoveTarget";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";

const ASK_EVERY_MS = 2_000;
const NO_THREADS: ReadonlyArray<ThreadId> = [];

/** Gives a project a copy on another machine, so threads can start there. Nothing moves. */
export function AddProjectCopyDialog(props: {
  readonly project: EnvironmentProject;
  readonly threadId: ThreadId;
  readonly targetEnvironmentId: EnvironmentId | null;
  readonly onClose: () => void;
}) {
  const { project } = props;
  const { environmentId } = project;
  const gt = useGT();
  const m = useMessages();
  const kinds = useEnvironmentMachines();
  const target = useProjectMoveTarget({
    environmentId,
    threadId: props.threadId,
    suggested: props.targetEnvironmentId ?? undefined,
  });
  const { chosen, plan } = target;
  const addCopy = useAtomCommand(projectMoveEnvironment.addCopy, { reportFailure: false });
  const [progress, setProgress] = useState<ProjectDestination | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closing the dialog stops asking; the machine goes on cloning by itself
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const machines = target.machines.filter(
    (machine) => !project.copies?.some((copy) => copy.environmentId === machine.environmentId),
  );
  const check =
    plan === null
      ? null
      : checkProjectMove({
          // Threads have nothing to do with it.
          plan: { ...plan, files: null, destinationProblem: target.unanswered },
          destination: target.destination,
          machine: chosen?.label,
          threadIds: NO_THREADS,
          resolve: m,
        });
  const problem = target.planError ?? target.linkProblem ?? check?.machineProblem ?? null;

  const add = async () => {
    if (chosen === undefined) return;
    setAdding(true);
    setError(null);
    const failure = await (async (): Promise<string | null> => {
      if (target.needsLink) {
        const unlinked = await target.link();
        if (unlinked !== null) return unlinked;
      }
      while (open.current) {
        const result = await addCopy({
          environmentId,
          input: { projectId: project.id, environmentId: chosen.environmentId },
        });
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) return null;
          const cause = squashAtomCommandFailure(result);
          return cause instanceof Error ? cause.message : gt`The project could not be added.`;
        }
        setProgress(result.value);
        const failed = result.value.repositories.find((entry) => entry.state === "failed");
        if (failed !== undefined) {
          return gt`${{ repository: failed.name }} could not be cloned: ${{ reason: failed.error ?? "" }}`;
        }
        if (!result.value.repositories.some((entry) => entry.state === "cloning")) {
          props.onClose();
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, ASK_EVERY_MS));
      }
      return null;
    })();
    if (!open.current) return;
    setAdding(false);
    setError(failure);
  };
  const cloning = progress?.repositories.filter((entry) => entry.state === "cloning") ?? [];

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Add ${{ project: project.title }} to another machine`}</DialogTitle>
          <DialogDescription>
            {gt`Its repositories are cloned there, and threads can start there too. The main thread stays on ${{ machine: target.here }} and hears from them.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <Select
              value={chosen?.environmentId ?? null}
              disabled={adding || machines.length === 0}
              onValueChange={(value) => {
                if (value) target.pick(value);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Machine`}>
                <SelectValue>
                  {chosen === undefined ? (
                    gt`Choose a machine`
                  ) : (
                    <MachineOption
                      kind={kinds.get(chosen.environmentId) ?? "server"}
                      label={chosen.label}
                    />
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {machines.map((machine) => (
                  <SelectItem key={machine.environmentId} value={machine.environmentId}>
                    <MachineOption
                      kind={kinds.get(machine.environmentId) ?? "server"}
                      label={machine.label}
                    />
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {check === null ? null : <CloneRows check={check} />}
            {target.needsLink && target.linkProblem === null ? (
              <MoveRow
                icon={<LinkIcon />}
                title={gt`Links the two machines`}
                detail={gt`From then on, agents on each machine can work on the other with full access.`}
              />
            ) : null}
            {(error ?? problem) !== null ? (
              <p role="alert" className="px-1 text-xs text-destructive">
                {error ?? problem}
              </p>
            ) : cloning.length > 0 ? (
              <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground tabular-nums">
                <Spinner size="sm" />
                {cloning
                  .map(({ name, percent }) =>
                    percent == null
                      ? gt`Cloning ${{ repository: name }}`
                      : gt`Cloning ${{ repository: name }}, ${{ percent }}%`,
                  )
                  .join(" · ")}
              </p>
            ) : target.asking ? (
              <p className="px-1 text-xs text-muted-foreground">
                {gt`Asking ${{ machine: chosen?.label ?? "" }}…`}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={props.onClose}>
            {adding ? <T>Close</T> : <T>Cancel</T>}
          </Button>
          <Button
            size="sm"
            disabled={
              adding || chosen === undefined || problem !== null || target.destination === null
            }
            onClick={() => void add()}
          >
            {target.needsLink && target.linkProblem === null ? <T>Link and add</T> : <T>Add</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
