import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { CheckboxMark } from "../ui/checkbox";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** A row's tick box in the New thread list. */
export interface ProjectTick {
  readonly name: string;
  readonly ticked: boolean;
  /** The repository is not on the machine the ticked ones are on, so it cannot join them. */
  readonly elsewhere: boolean;
  readonly toggle: () => void;
}

/** Its own click target in front of a row: the rest of the row still opens a thread at once. */
function ProjectTickBox(props: { readonly tick: ProjectTick }) {
  const { tick } = props;
  const gt = useGT();
  const label = tick.elsewhere
    ? gt`${{ name: tick.name }} is on another machine`
    : tick.ticked
      ? gt`Untick ${{ name: tick.name }} (Shift+Enter)`
      : gt`Tick ${{ name: tick.name }} (Shift+Enter)`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <button
          type="button"
          role="checkbox"
          tabIndex={-1}
          aria-checked={tick.ticked}
          aria-label={tick.name}
          aria-disabled={tick.elsewhere}
          data-project-tick={tick.name}
          className={cn(
            // Wider than the mark, up to the row's edge: a near miss would start a thread.
            "-my-1.5 -ms-2 -me-1.5 flex shrink-0 items-center self-stretch ps-2 pe-1.5",
            tick.elsewhere ? "cursor-default opacity-40" : "cursor-pointer",
          )}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.preventDefault()}
          onMouseUp={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            tick.toggle();
          }}
        />
      }
    >
      <CheckboxMark checked={tick.ticked} />
    </SharedTooltipTrigger>
  );
}

/** In front of a palette row: nothing in most lists, and the space of a box where others have one. */
export function ProjectTickSlot({ tick }: { readonly tick: ProjectTick | null | undefined }) {
  if (tick === undefined) return null;
  return tick === null ? (
    <span aria-hidden className="size-4 shrink-0" />
  ) : (
    <ProjectTickBox tick={tick} />
  );
}

/** A palette heading with something said at the end of its line, such as how many are ticked. */
export function HeadingWithDetail(props: {
  readonly label: string;
  readonly detail: string | undefined;
}) {
  return (
    <span className="flex justify-between gap-2">
      {props.label}
      {props.detail === undefined ? null : <span className="font-normal">{props.detail}</span>}
    </span>
  );
}
