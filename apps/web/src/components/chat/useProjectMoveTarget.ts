import { linkBatchFailureLabel, linkWithMintedCode } from "@t3tools/client-runtime/link-batch";
import type { LinkableMachine } from "@t3tools/client-runtime/link-request";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkCreateInput } from "@t3tools/contracts/peerLink";
import type { ProjectDestination, ProjectMovePlan } from "@t3tools/contracts/projectMove";
import * as Result from "effect/Result";
import { useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { useEnvironmentLabel } from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines, useLinkBackOffers } from "~/state/peerLinks";
import { projectMoveEnvironment, useProjectMoveSupport } from "~/state/projectMove";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

/** How often a machine that did not answer is asked again while its card is in view. */
const ASK_AGAIN_MS = 10_000;

export interface ProjectMoveMachineChoice {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Linked, but not answering now. */
  readonly away: boolean;
  readonly lastSeenAt: string | null;
  /** The link to it is missing, expired or below full access. */
  readonly needsLink: boolean;
}

/**
 * The machines a project can move to, what a move to the chosen one would do, and the links it
 * needs. A machine without a link is asked by this app itself, which can also link the two.
 */
export function useProjectMoveTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The agent's request, which may name threads that stay. */
  readonly turnItemId?: TurnItemId;
  readonly suggested: EnvironmentId | undefined;
}) {
  const { environmentId } = input;
  const planInput = {
    threadId: input.threadId,
    ...(input.turnItemId === undefined ? {} : { turnItemId: input.turnItemId }),
  };
  const gt = useGT();
  const m = useMessages();
  const here = useEnvironmentLabel(environmentId) ?? gt`this machine`;
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const supports = useProjectMoveSupport();
  const saved = useLinkableMachines(environmentId, true);
  const { source } = useLinkBackOffers(environmentId, NO_TARGETS, false);
  const writable = useEnvironmentsWithScope(
    [{ environmentId }, ...saved.filter((machine) => machine.connected)],
    AuthAccessWriteScope,
  );
  const base = useEnvironmentQuery(
    projectMoveEnvironment.plan({ environmentId, input: planInput }),
  );

  const nameOf = (id: EnvironmentId, fallback: string) =>
    saved.find((machine) => machine.environmentId === id)?.label ?? fallback;
  const machines: ProjectMoveMachineChoice[] = (base.data?.machines ?? [])
    .filter((machine) => supports(machine.environmentId) !== false)
    .map((machine) => ({
      environmentId: machine.environmentId,
      label: nameOf(machine.environmentId, machine.label),
      away: machine.problem !== null && machine.needsLink !== true,
      lastSeenAt: machine.lastSeenAt ?? null,
      needsLink: machine.needsLink === true,
    }));
  if (base.data !== null) {
    for (const machine of saved) {
      if (
        machine.connected &&
        supports(machine.environmentId) === true &&
        !machines.some((known) => known.environmentId === machine.environmentId)
      ) {
        machines.push({
          environmentId: machine.environmentId,
          label: machine.label,
          away: false,
          lastSeenAt: null,
          needsLink: true,
        });
      }
    }
  }
  const wanted = picked ?? input.suggested;
  const chosen =
    machines.find((machine) => machine.environmentId === wanted) ??
    // With one machine to go to there is nothing to choose.
    (machines.length === 1 ? machines[0] : undefined);
  const connection = saved.find((machine) => machine.environmentId === chosen?.environmentId);

  const planned = useEnvironmentQuery(
    chosen === undefined || chosen.needsLink
      ? null
      : projectMoveEnvironment.plan({
          environmentId,
          input: { ...planInput, environmentId: chosen.environmentId },
        }),
  );
  const asked = useEnvironmentQuery(
    chosen?.needsLink === true && connection?.connected === true && base.data !== null
      ? projectMoveEnvironment.destination({
          environmentId: chosen.environmentId,
          input: base.data.ask,
        })
      : null,
  );
  const plan: ProjectMovePlan | null = planned.data ?? base.data;
  const destination: ProjectDestination | null =
    chosen?.needsLink === true ? asked.data : (planned.data?.destination ?? null);
  const unanswered =
    chosen?.needsLink === true
      ? asked.error
      : (planned.error ?? planned.data?.destinationProblem ?? null);

  const needsLinkThere = chosen?.needsLink === true;
  const needsLinkBack = destination !== null && destination.linkBack !== "full-access";
  const linkProblem = (): string | null => {
    if (chosen === undefined || (!needsLinkThere && !needsLinkBack)) return null;
    const machine = chosen.label;
    if (connection?.connected !== true) {
      return gt`This app is not connected to ${{ machine }}, so it cannot link the two. Add it in Settings → Environments.`;
    }
    if (!writable.has(chosen.environmentId) || !writable.has(environmentId)) {
      return gt`You are not allowed to link ${{ machine }} and ${{ here }} from this device.`;
    }
    const unknown = needsLinkThere && connection.urls.length === 0 ? machine : null;
    const target = unknown ?? (needsLinkBack && !source?.urls.length ? here : null);
    return target === null
      ? null
      : gt`This app knows no address at which the other machine reaches ${{ machine: target }}. Link them in Settings → Environments.`;
  };

  const linkCommand = useAtomCommand(peerLinkEnvironment.link, {
    // The failure holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const linkOne = async (
    from: EnvironmentId,
    machine: Pick<LinkableMachine, "environmentId" | "label" | "urls">,
  ): Promise<string | null> => {
    const outcome = await linkWithMintedCode({
      machine,
      access: "full-access",
      mint: mintPairingCodeOn,
      link: async (create: PeerLinkCreateInput) => {
        const result = await linkCommand({ environmentId: from, input: create });
        return result._tag === "Success"
          ? Result.succeed(result.value)
          : Result.fail(squashAtomCommandFailure(result));
      },
    });
    if (outcome.kind === "linked") return null;
    const reason = outcome.detail ?? linkBatchFailureLabel(outcome.failure, m);
    return gt`${{ machine: machine.label }} could not be linked: ${{ reason }}`;
  };

  const refresh = () => {
    base.refresh();
    planned.refresh();
    asked.refresh();
  };
  const stuck = chosen !== undefined && (chosen.away || unanswered !== null);
  const askAgain = useEffectEvent(refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- nothing pushes that a linked machine woke up, and the card has to work again when it does
  useEffect(() => {
    if (!stuck) return;
    const timer = setInterval(() => askAgain(), ASK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [stuck]);

  return {
    here,
    machines,
    chosen,
    pick: setPicked,
    plan,
    /** Why there is no plan at all. */
    planError: base.error,
    destination,
    unanswered,
    /** Its answer is still on the way. */
    asking:
      chosen !== undefined && destination === null && unanswered === null && linkProblem() === null,
    needsLink: needsLinkThere || needsLinkBack,
    /** They were linked before, with less than a move needs. */
    linkedBefore: base.data?.machines.some(
      (machine) => machine.environmentId === chosen?.environmentId,
    ),
    linkProblem: linkProblem(),
    /** Makes the missing links, both with full access. Resolves to what went wrong, or null. */
    link: async (): Promise<string | null> => {
      if (chosen === undefined || connection === undefined) return null;
      const there = needsLinkThere ? await linkOne(environmentId, connection) : null;
      if (there !== null) return there;
      const back =
        needsLinkBack && source !== null ? await linkOne(chosen.environmentId, source) : null;
      refresh();
      return back;
    },
  };
}

const NO_TARGETS: ReadonlyArray<EnvironmentId> = [];
