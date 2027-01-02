import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import { isSilentReply } from "@t3tools/shared/projectHome";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

type NotificationItem = Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>;

/** What a project's main conversation was told about one of its threads that ended. */
export interface ThreadReport {
  readonly notice: NotificationItem;
  readonly threadId: ThreadId;
  readonly outcome: "completed" | "failed" | "cancelled";
  /** When the conversation was told. */
  readonly at: string;
  /** No later report is about the same thread, so this one also says where it stands now. */
  readonly latest: boolean;
}

export const sameThreadReport = (
  left: ThreadReport | undefined,
  right: ThreadReport | undefined,
): boolean => left?.notice === right?.notice && left?.latest === right?.latest;

/** The project's thread a notice is about. One on another machine is named with that machine. */
function reportedThreadOf({ source, threads }: NotificationItem): ThreadId | undefined {
  if (source.kind !== "system") return undefined;
  const [thread, ...others] = threads ?? [];
  return (
    source.launchedThreadId ??
    (thread?.environmentId !== undefined && others.length === 0 ? thread.threadId : undefined)
  );
}

/** The notices about this project's threads that a row holds. */
function noticesOf(row: MessagesTimelineRow): NotificationItem[] {
  if (row.kind !== "work") return [];
  return row.groupedEntries.flatMap(({ projectedItem }) =>
    projectedItem?.item.type === "notification" &&
    reportedThreadOf(projectedItem.item) !== undefined
      ? [projectedItem.item]
      : [],
  );
}

function reportOf(row: MessagesTimelineRow): Omit<ThreadReport, "latest"> | null {
  if (row.kind !== "work" || row.groupedEntries.length !== 1) return null;
  const [item] = noticesOf(row);
  if (item === undefined) return null;
  const threadId = reportedThreadOf(item);
  const { outcome } = item;
  // The rest is not an end: the thread waits, or could not be followed.
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled") return null;
  return threadId === undefined ? null : { notice: item, threadId, outcome, at: row.createdAt };
}

/**
 * On a project's main conversation: joins the notice that a thread ended with the reply to it, so
 * one card tells what happened. Until there is a reply the notice stands alone, and so do several
 * that one reply is about, or one that came while the user was being answered. News the conversation had nothing to say about stays the one line it
 * came as, without a card.
 */
export function attachThreadReports(
  rows: MessagesTimelineRow[],
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>,
): MessagesTimelineRow[] {
  const latestByThread = new Map<ThreadId, NotificationItem>();
  const noticesByRun = new Map<RunId, NotificationItem[]>();
  const toldRuns = new Set<RunId>();
  const askedRuns = new Set<RunId>();
  for (const row of rows) {
    if (row.kind === "message" && row.message.role === "user" && row.message.runId != null)
      askedRuns.add(row.message.runId);
    for (const { runId } of noticesOf(row)) if (runId !== null) toldRuns.add(runId);
    const report = reportOf(row);
    if (report === null) continue;
    latestByThread.set(report.threadId, report.notice);
    const { runId } = report.notice;
    if (runId !== null)
      noticesByRun.set(runId, [...(noticesByRun.get(runId) ?? []), report.notice]);
  }
  if (toldRuns.size === 0) return rows;

  const replyByNotice = new Map<NotificationItem, MessagesTimelineRow>();
  const silentReplies = new Set<MessagesTimelineRow>();
  // A turn that says nothing may leave an empty reply, a placeholder or no message at all.
  const silentRuns = new Set(
    runs.flatMap(({ id, status }) =>
      status === "completed" && toldRuns.has(id) && !askedRuns.has(id) ? [id] : [],
    ),
  );
  for (const row of rows) {
    if (row.kind !== "message" || row.message.role !== "assistant") continue;
    const { runId, text } = row.message;
    if (runId == null) continue;
    const isReply = row.showAssistantMeta || row.assistantMetaBelow === true;
    if (isSilentReply(text)) {
      if (isReply && toldRuns.has(runId)) silentReplies.add(row);
      continue;
    }
    silentRuns.delete(runId);
    const notices = noticesByRun.get(runId) ?? [];
    if (isReply && notices.length === 1 && !askedRuns.has(runId))
      replyByNotice.set(notices[0]!, row);
  }
  if (latestByThread.size === 0 && silentReplies.size === 0) return rows;

  const reportByReply = new Map<MessagesTimelineRow, ThreadReport>();
  const joined: MessagesTimelineRow[] = [];
  for (const row of rows) {
    if (silentReplies.has(row)) continue;
    const found = reportOf(row);
    if (found?.notice.runId != null && silentRuns.has(found.notice.runId)) {
      joined.push(row);
      continue;
    }
    if (found !== null && row.kind === "work") {
      const report = { ...found, latest: latestByThread.get(found.threadId) === found.notice };
      const reply = replyByNotice.get(found.notice);
      if (reply === undefined) joined.push({ ...row, report });
      else reportByReply.set(reply, report);
      continue;
    }
    const report = reportByReply.get(row);
    joined.push(report !== undefined && row.kind === "message" ? { ...row, report } : row);
  }
  return joined;
}
