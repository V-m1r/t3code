import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_MOVE_KEEP_FREE_BYTES,
  type ProjectDestination,
  type ProjectMovePlan,
  type ProjectMovePlanThread,
} from "@t3tools/contracts/projectMove";
import { mSource, msg, type M } from "gt-i18n";

import { formatBytes } from "./formatBytes.ts";

/** A plan as it stands for one machine: what goes, what stays and what is in the way. */
export interface ProjectMoveCheck {
  /** Why the machine cannot take the project at all now, whatever its threads. */
  readonly machineProblem: string | null;
  /** Why nothing can move there now; null when the move can start. */
  readonly problem: string | null;
  /** The threads the move is about, each with why it stays, if it does. */
  readonly threads: ReadonlyArray<ProjectMovePlanThread>;
  readonly moving: ReadonlyArray<ProjectMovePlanThread>;
  readonly staying: ReadonlyArray<ProjectMovePlanThread>;
  /** Repositories by name: cloned there first, and those that cannot be. */
  readonly cloned: ReadonlyArray<string>;
  readonly missing: ReadonlyArray<string>;
  readonly alreadyThere: number;
  /** Repositories that have an `.env` file here and none there. */
  readonly withoutEnvFile: ReadonlyArray<string>;
  readonly neededBytes: number;
  readonly freeBytes: number | null;
}

/** For a machine nobody has chosen yet. */
const FALLBACK_MACHINE = "the other machine";

/**
 * Checks a plan against what the other machine answered. The machine the project leaves runs it
 * before the move starts, and a client to show the same answer on the card.
 */
export function checkProjectMove(input: {
  readonly plan: Pick<
    ProjectMovePlan,
    "title" | "threads" | "repositories" | "files" | "destinationProblem"
  >;
  readonly destination: ProjectDestination | null;
  /** The other machine's name. */
  readonly machine: string | undefined;
  /** Only these threads; the main thread and the rest go on here. */
  readonly threadIds?: ReadonlyArray<ThreadId> | undefined;
  readonly resolve?: M | undefined;
}): ProjectMoveCheck {
  const { plan, destination, threadIds } = input;
  const m = input.resolve ?? mSource;
  const machine = input.machine ?? FALLBACK_MACHINE;
  const there = new Map(destination?.repositories.map((entry) => [entry.key, entry]));
  const wanted =
    threadIds === undefined
      ? plan.threads
      : plan.threads.filter((thread) => threadIds.includes(thread.threadId));
  const unusable = new Map(
    destination?.providerProblems.map(({ instanceId, problem }) => [instanceId, problem]),
  );
  const providerReason = ({ providerInstanceId, providerName }: ProjectMovePlanThread) => {
    const names = { agent: providerName, machine };
    switch (unusable.get(providerInstanceId)) {
      case undefined:
        return null;
      case "missing":
        return m(msg`${{ agent: names.agent }} is not set up on ${{ machine: names.machine }}.`);
      case "disabled":
        return m(msg`${{ agent: names.agent }} is turned off on ${{ machine: names.machine }}.`);
      case "not-installed":
        return m(msg`${{ agent: names.agent }} is not installed on ${{ machine: names.machine }}.`);
      case "signed-out":
        return m(msg`${{ agent: names.agent }} is not signed in on ${{ machine: names.machine }}.`);
    }
  };
  const repositoryName = (key: string) =>
    plan.repositories.find((repository) => repository.key === key)?.name ?? key;
  const threads = wanted.map((thread): ProjectMovePlanThread => {
    const stuck = thread.repositories.find((key) => there.get(key)?.state === "missing");
    const stays =
      thread.stays ??
      providerReason(thread) ??
      (stuck === undefined
        ? null
        : m(
            msg`${{ repository: repositoryName(stuck) }} has no remote, so ${{ machine }} cannot clone it.`,
          ));
    return stays === thread.stays ? thread : { ...thread, stays };
  });
  const moving = threads.filter((thread) => thread.stays === null);
  const staying = threads.filter((thread) => thread.stays !== null);

  const inState = (state: string) =>
    plan.repositories.filter((repository) => there.get(repository.key)?.state === state);
  const toClone = [...inState("clone"), ...inState("cloning"), ...inState("failed")];
  const movingRepositories = moving.flatMap((thread) => thread.repositories);
  const neededBytes =
    toClone.reduce((sum, repository) => sum + repository.cloneBytes, 0) +
    movingRepositories.reduce(
      (sum, key) =>
        sum + (plan.repositories.find((entry) => entry.key === key)?.checkoutBytes ?? 0),
      0,
    ) +
    (threadIds === undefined && plan.files !== null && !plan.files.tooLarge ? plan.files.bytes : 0);
  const freeBytes = destination?.freeBytes ?? null;
  const short = freeBytes === null ? 0 : neededBytes + PROJECT_MOVE_KEEP_FREE_BYTES - freeBytes;

  const machineProblem = ((): string | null => {
    if (destination === null) return plan.destinationProblem;
    const { title } = plan;
    if (destination.moving) {
      return m(
        msg`${{ project: title }} is still moving on ${{ machine }}. Try again in a moment.`,
      );
    }
    if (destination.homeThreadId !== null) {
      return m(
        msg`${{ project: title }} already has a main thread on ${{ machine }}. Archive or delete that one first.`,
      );
    }
    if (short > 0) {
      return m(
        msg`${{ machine }} has ${{ free: formatBytes(freeBytes ?? 0) }} free. The move needs about ${{ needed: formatBytes(neededBytes) }} and leaves 5 GB free. Free up ${{ short: formatBytes(short) }} there.`,
      );
    }
    return null;
  })();
  const problem = ((): string | null => {
    if (machineProblem !== null) return machineProblem;
    if (destination === null) return null;
    const main = threads.find((thread) => thread.main === true);
    if (threadIds === undefined && main !== undefined && main.stays !== null) return main.stays;
    if (threads.length === 0) return m(msg("None of these threads is open here."));
    if (moving.length === 0) return staying[0]?.stays ?? null;
    return null;
  })();

  return {
    machineProblem,
    problem,
    threads,
    moving,
    staying,
    cloned: toClone.map(({ name }) => name),
    missing: inState("missing").map(({ name }) => name),
    alreadyThere: inState("ready").length,
    withoutEnvFile:
      destination === null
        ? []
        : plan.repositories
            .filter(
              (repository) =>
                repository.hasEnvFile && there.get(repository.key)?.hasEnvFile !== true,
            )
            .map(({ name }) => name),
    neededBytes,
    freeBytes,
  };
}
