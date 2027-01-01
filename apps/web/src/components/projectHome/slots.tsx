import type { ComponentProps, ReactNode } from "react";

import { ThreadReportCard } from "../chat/ThreadReportCard";
import type { ThreadReport } from "../chat/threadReports";
import { CommandFooter } from "../ui/command";
import { Empty } from "../ui/empty";

// Each of these takes the place of one upstream tag, so upstream's JSX inside it keeps its lines
// and official changes to it merge without a conflict.

export function PaletteFooterSlot({
  instead,
  ...props
}: ComponentProps<typeof CommandFooter> & { readonly instead: ReactNode }) {
  return instead ?? <CommandFooter {...props} />;
}

export function TimelineEmptySlot({
  instead,
  ...props
}: ComponentProps<typeof Empty> & { readonly instead: ReactNode }) {
  return instead ?? <Empty {...props} />;
}

/** A reply's text; on a project's main conversation, inside the card of the thread it is about. */
export function ReplySlot({
  report,
  isEmpty,
  ...props
}: ComponentProps<"div"> & {
  readonly report: ThreadReport | undefined;
  readonly isEmpty: boolean;
}) {
  const reply = <div {...props} />;
  return report === undefined ? (
    reply
  ) : (
    <ThreadReportCard report={report}>{isEmpty ? null : reply}</ThreadReportCard>
  );
}
