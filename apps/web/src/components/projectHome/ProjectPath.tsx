import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import { part, plural, useGT } from "gt-react";

import type { CommandPaletteProject } from "../CommandPalette.logic";
import type { CommandPaletteProjectLocation } from "../CommandPaletteProjectItems";
import { StartTruncatedPath } from "../StartTruncatedPath";
import { CommandPaletteMetaDot } from "../ThreadCommandSubtitle";
import type { ProjectTick } from "./ProjectTicks";

/** Where a project is, on its name's line. The end of a long path tells projects apart. */
function ProjectPath(props: {
  readonly location: CommandPaletteProjectLocation | undefined;
  readonly showsMachine: boolean;
  readonly workspaceRoot: string;
}) {
  const { location, workspaceRoot } = props;
  const home = location?.homeDirectory;
  const path =
    home !== undefined && workspaceRoot.startsWith(`${home}/`)
      ? `~${workspaceRoot.slice(home.length)}`
      : workspaceRoot;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1">
      {props.showsMachine && location !== undefined ? (
        <>
          <span className="shrink-0">{location.label}</span>
          <CommandPaletteMetaDot />
        </>
      ) : null}
      <StartTruncatedPath path={path} />
    </span>
  );
}

/** What changes in a list of projects whose rows have a tick box. */
export const tickedRows = ({
  locationByEnvironmentId,
  tick,
}: {
  readonly locationByEnvironmentId: ReadonlyMap<EnvironmentId, CommandPaletteProjectLocation>;
  readonly tick?: (project: CommandPaletteProject) => ProjectTick | null;
}) =>
  tick === undefined
    ? {}
    : {
        tick,
        renderDescription: (project: CommandPaletteProject) => (
          <ProjectPath
            location={locationByEnvironmentId.get(project.environmentId)}
            showsMachine={locationByEnvironmentId.size > 1}
            workspaceRoot={project.workspaceRoot}
          />
        ),
      };

function RepositoryCount({ count }: { readonly count: number }) {
  const gt = useGT();
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} repository`,
      other: part`${{ count }} repositories`,
    },
  )}`;
}

/** A project's folder. That of a project that joins repositories says nothing about it. */
export const projectPlace = (project: CommandPaletteProject) =>
  joinsRepositories(project) ? (
    <RepositoryCount count={project.trackedFolders?.length ?? 0} />
  ) : (
    project.workspaceRoot
  );
