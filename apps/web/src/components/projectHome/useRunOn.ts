import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { moveRepositoryOf } from "../../hooks/useJoinProjects";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { projectMoveEnvironment, useProjectMoveSupport } from "../../state/projectMove";
import { useEnvironmentQuery } from "../../state/query";

export interface RunOn {
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly environmentId: EnvironmentId;
  readonly onChange: (environmentId: EnvironmentId) => void;
  /** What the chosen machine lacks. */
  readonly note: string | null;
  /** A repository can never get there. */
  readonly blocked: boolean;
}

/** Where a new project of these repositories runs. Null with one machine: nothing to choose. */
export function useRunOn(
  projects: ReadonlyArray<EnvironmentProject>,
  enabled: boolean,
): RunOn | null {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const supports = useProjectMoveSupport();
  const connected = useConnectedEnvironmentIds();
  const identities = useEnvironmentIdentities();
  const from = enabled && projects.length > 1 ? projects[0]?.environmentId : undefined;
  const machines =
    from === undefined
      ? []
      : identities
          .filter(
            ({ environmentId }) =>
              connected.includes(environmentId) && supports(environmentId) === true,
          )
          .map(({ environmentId, label }) => ({ environmentId, label }));
  const chosen = machines.find((machine) => machine.environmentId === (picked ?? from));
  const asked = useEnvironmentQuery(
    chosen === undefined || chosen.environmentId === from
      ? null
      : projectMoveEnvironment.destination({
          environmentId: chosen.environmentId,
          input: { repositories: projects.map(moveRepositoryOf), providerInstanceIds: [] },
        }),
  );
  if (from === undefined || chosen === undefined || machines.length < 2) return null;
  const named = (states: ReadonlyArray<string>) =>
    asked.data?.repositories
      .filter((repository) => states.includes(repository.state))
      .map((repository) => repository.name) ?? [];
  const missing = named(["missing"]);
  const cloned = named(["clone", "cloning", "failed"]);
  const list = (names: ReadonlyArray<string>) => formatConjunctionList(names, locale, m);
  return {
    machines,
    environmentId: chosen.environmentId,
    onChange: setPicked,
    blocked: missing.length > 0,
    note:
      asked.error ??
      (missing.length > 0
        ? gt`${plural(
            { count: missing.length },
            {
              one: part`${{ repositories: list(missing) }} has no remote, so ${{ machine: chosen.label }} cannot clone it.`,
              other: part`${{ repositories: list(missing) }} have no remote, so ${{ machine: chosen.label }} cannot clone them.`,
            },
          )}`
        : cloned.length > 0
          ? gt`${plural(
              { count: cloned.length },
              {
                one: part`${{ repositories: list(cloned) }} is not there yet. It is cloned first.`,
                other: part`${{ repositories: list(cloned) }} are not there yet. They are cloned first.`,
              },
            )}`
          : null),
  };
}
