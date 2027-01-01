import type { ProjectThreadStage } from "@t3tools/client-runtime/state/project-home";
import { msg, useMessages } from "gt-react";
import { CircleDashedIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { CircleAlertFilledIcon, CircleCheckFilledIcon, CircleHelpFilledIcon } from "../Icons";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";

const STAGES = {
  "needs-you": {
    label: msg({ context: "project threads" })`need you`,
    Icon: CircleHelpFilledIcon,
    className: "text-indigo-600 dark:text-indigo-300",
  },
  failed: {
    label: msg({ context: "project threads" })`failed`,
    Icon: CircleAlertFilledIcon,
    className: "text-error-foreground",
  },
  working: {
    label: msg({ context: "project threads" })`working`,
    Icon: CircleDashedIcon,
    className: "text-info-foreground",
  },
  review: {
    label: msg({ context: "project threads" })`ready for review`,
    Icon: PullRequestGlyph.pullRequest,
    className: "text-success-foreground",
  },
  done: {
    label: msg({ context: "project threads" })`done`,
    Icon: CircleCheckFilledIcon,
    className: "text-success-foreground",
  },
} as const satisfies Record<ProjectThreadStage, unknown>;

export function ProjectStageIcon(props: {
  readonly stage: ProjectThreadStage;
  /** Read out where the icon stands for the stage alone. */
  readonly labelled?: boolean;
  readonly className?: string;
}) {
  const m = useMessages();
  const { Icon, className, label } = STAGES[props.stage];
  return (
    <Icon
      {...(props.labelled ? { role: "img", "aria-label": m(label) } : { "aria-hidden": true })}
      className={cn("size-3.5 shrink-0", className, props.className)}
    />
  );
}
