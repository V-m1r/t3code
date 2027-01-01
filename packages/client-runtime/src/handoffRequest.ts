import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ProjectMoveRecord } from "@t3tools/contracts/projectMove";

import type { LinkableMachine } from "./linkRequest.ts";
import type { EnvironmentProject } from "./state/models.ts";

export type HandoffRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "handoff_request" }
>;

export type HandoffRequestDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: only the thread that asked can move. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | { readonly kind: "answered"; readonly accepted: boolean; readonly label: string };

/** What the card asks: to move its thread, a project's threads, or the whole project. */
export function handoffRequestWording(
  item: Pick<HandoffRequestItem, "move">,
  resolve: M = mSource,
): { readonly title: string; readonly question: string; readonly detail: string } {
  if (item.move === undefined) {
    return {
      title: resolve(msg("Move this thread")),
      question: resolve(msg("Move this thread to another machine?")),
      detail: resolve(
        msg(
          "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
        ),
      ),
    };
  }
  const title = resolve(msg("Continue on another machine"));
  const question = resolve(msg("Continue on another machine?"));
  const count = item.move.threadIds?.length;
  return {
    title,
    question,
    detail:
      count === undefined
        ? resolve(
            msg(
              "The project's main thread and its open threads move with their conversations and their code, uncommitted changes included. The copies here become read-only.",
            ),
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`${{ count }} thread moves with its conversation and its code. The project's main thread stays here.`,
                other: part`${{ count }} threads move with their conversations and their code. The project's main thread stays here.`,
              },
            )}`,
          ),
  };
}

/** How an accepted project move goes, in one line. */
function projectMoveLine(record: ProjectMoveRecord, resolve: M): string {
  const machine = record.to.label;
  const leaving = record.threads.filter((thread) => thread.state !== "stays");
  const moved = leaving.filter((thread) => thread.state === "moved").length;
  switch (record.state) {
    case "preparing":
      return record.detail ?? resolve(msg`Getting ${{ machine }} ready`);
    case "moving":
      return resolve(msg`${{ moved }} of ${{ count: leaving.length }} on ${{ machine }}`);
    case "finished":
      return resolve(msg`Moved to ${{ machine }}`);
    case "failed":
      return resolve(
        msg`Could not move to ${{ machine }}: ${{ reason: record.detail ?? resolve(msg("something went wrong")) }}`,
      );
    case "cancelled":
      return resolve(msg("Stopped"));
  }
}

export function handoffRequestDisplay(
  item: Pick<HandoffRequestItem, "handoffStatus" | "acceptedLabel" | "move">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mSource,
): HandoffRequestDisplay {
  const progress = item.move?.progress;
  if (item.handoffStatus === "accepted" && progress !== undefined) {
    return {
      kind: "answered",
      accepted: progress.state !== "failed" && progress.state !== "cancelled",
      label: projectMoveLine(progress, resolve),
    };
  }
  switch (item.handoffStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "accepted":
      return {
        kind: "answered",
        accepted: true,
        label:
          item.acceptedLabel === undefined
            ? resolve(msg("Accepted"))
            : resolve(msg`Accepted for ${{ machine: item.acceptedLabel }}`),
      };
    case "declined":
      return { kind: "answered", accepted: false, label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", accepted: false, label: resolve(msg("Closed")) };
  }
}

/** What a link made from the move card lets agents here do there, until the user picks. */
export const HANDOFF_LINK_DEFAULT_ACCESS: AuthMcpClientAccess = "approval-required";

/**
 * Machines the thread's environment has no link to yet, which this client is connected to and
 * knows an address for: it can link them and then move the thread there. Whether its session
 * there may create the link is the caller's check.
 */
export const handoffLinkCandidates = (
  machines: ReadonlyArray<LinkableMachine>,
): ReadonlyArray<LinkableMachine> =>
  machines.filter((machine) => !machine.linked && machine.connected && machine.urls.length > 0);

/**
 * The machine the card starts on: the user's pick, else the agent's suggestion, while it can
 * take the thread. With neither the choice starts blank, since the card may also offer machines
 * to link.
 */
export const handoffRequestTarget = <
  Option extends {
    readonly environmentId: EnvironmentId;
    readonly reason: string | null;
    readonly projectSelectionRequired?: boolean;
  },
>(
  options: ReadonlyArray<Option>,
  wanted: EnvironmentId | null | undefined,
): Option | undefined =>
  options.find(
    (option) =>
      option.environmentId === wanted &&
      (option.reason === null || option.projectSelectionRequired),
  );

/** Projects there that can receive a Git checkout. The No project folder is not a repository. */
export const handoffTargetProjects = (
  projects: ReadonlyArray<EnvironmentProject>,
  targetId: EnvironmentId | undefined,
): ReadonlyArray<EnvironmentProject> =>
  projects.filter((project) => project.environmentId === targetId && !project.isScratch);
