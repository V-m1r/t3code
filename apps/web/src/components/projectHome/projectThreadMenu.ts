import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { readIsProjectHome } from "../../state/entities";
import { readThreadMoveTargets } from "../../state/threadWorkspace";
import type { ThreadActionMenuState } from "../threadActionMenu.logic";

/**
 * What projects of several repositories change in a thread's menu. Spread it last: the list of
 * projects takes the place of the plain "Move to project…".
 */
export function readProjectMenuState(
  thread: EnvironmentThreadShell,
  configLoaded: boolean,
): Partial<ThreadActionMenuState> {
  const move = { canMoveWorkspace: false, moveTargets: readThreadMoveTargets(thread) };
  if (!readIsProjectHome(thread)) return move;
  // A project's own conversation stays open and in place; its threads settle and snooze. It moves
  // to another machine together with its project, which its agent is asked for.
  return {
    ...move,
    canContinueElsewhere: false,
    isSettled: false,
    isSnoozed: false,
    supports: {
      settlement: false,
      autoSettleOptOut: false,
      snooze: false,
      pinning: false,
      titleRegeneration: configLoaded,
    },
  };
}
