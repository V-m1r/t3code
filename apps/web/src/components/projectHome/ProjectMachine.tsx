import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { cn } from "../../lib/utils";
import { useEnvironmentLabel, useEnvironmentMachine } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Marks something of a project that is on another machine than expected; its tooltip names it. */
export function ProjectMachineIcon(props: {
  readonly environmentId: EnvironmentId;
  /** For a machine this app has no connection of its own to. */
  readonly label?: string | undefined;
  readonly className?: string;
}) {
  const saved = useEnvironmentLabel(props.environmentId);
  const kind = useEnvironmentMachine(props.environmentId);
  const label = saved ?? props.label ?? "";
  return (
    <SharedTooltipTrigger
      side="top"
      label={label}
      render={
        <span
          role="img"
          aria-label={label}
          className={cn("inline-flex shrink-0 items-center text-muted-foreground", props.className)}
        />
      }
    >
      <EnvironmentMachineIcon aria-hidden kind={kind} className="size-3.5" />
    </SharedTooltipTrigger>
  );
}
