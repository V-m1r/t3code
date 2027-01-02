import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";

/** Under its project a failed thread stays listed until it is dealt with, and says why. */
export const resolveProjectRowStatus: typeof resolveThreadListRowStatus = (thread) => {
  const status = resolveThreadListRowStatus(thread);
  return status === "ready" && thread.latestRun?.status === "failed" ? "failed" : status;
};
