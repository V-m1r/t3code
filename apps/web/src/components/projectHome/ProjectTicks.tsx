import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import { useGT } from "gt-react";
import { useState } from "react";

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

/** The repositories ticked in the New thread list. Two or more make a new project. */
export function useProjectTicks(initial: () => ReadonlyArray<EnvironmentProject>) {
  const [ticked, setTicked] = useState(initial);
  const [added, setAdded] = useState<ReadonlyArray<EnvironmentProject>>([]);
  const machine = ticked[0]?.environmentId ?? null;
  const tickFor = (
    target: EnvironmentProject,
    name: string,
    members: ReadonlyArray<EnvironmentProject> = [target],
  ): ProjectTick | null => {
    // A project that already joins repositories is not one of them.
    if (joinsRepositories(target)) return null;
    const project =
      machine === null || target.environmentId === machine
        ? target
        : members.find(
            (member) => member.environmentId === machine && isPickableProjectMember(member),
          );
    const isTicked = project !== undefined && ticked.some((entry) => entry.id === project.id);
    return {
      name,
      ticked: isTicked,
      elsewhere: project === undefined,
      toggle: () => {
        if (project === undefined) return;
        setTicked((current) =>
          current.some((entry) => entry.id === project.id)
            ? current.filter((entry) => entry.id !== project.id)
            : [...current, project],
        );
      },
    };
  };
  return {
    ticked,
    tickFor,
    /** Added from this list, latest first. The list starts with them, so they are in sight. */
    added,
    /** After its own machine's ones: a project from another machine cannot join them. */
    add: (project: EnvironmentProject) => {
      setAdded((current) => [project, ...current.filter((entry) => entry.id !== project.id)]);
      setTicked((current) =>
        current.some(
          (entry) => entry.id === project.id || entry.environmentId !== project.environmentId,
        )
          ? current
          : [...current, project],
      );
    },
  };
}

/** Its own click target in front of a row: the rest of the row still opens a thread at once. */
export function ProjectTickBox(props: { readonly tick: ProjectTick }) {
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
