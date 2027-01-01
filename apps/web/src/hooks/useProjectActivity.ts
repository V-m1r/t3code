import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { projectEnvironment } from "../state/projects";
import { serverEnvironment } from "../state/server";

const NOTHING: ReadonlyMap<string, string> = new Map();
const NO_ACTIVITY = Atom.make(NOTHING);

const activityByThread = Atom.family((key: string) => {
  const machines = JSON.parse(key) as ReadonlyArray<
    readonly [EnvironmentProject["environmentId"], EnvironmentProject["id"]]
  >;
  return Atom.make((get) => {
    const rows = machines.flatMap(([environmentId, projectId]) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .projectHubs === true
        ? AsyncResult.getOrElse(
            get(projectEnvironment.activity({ environmentId, input: { projectId } })),
            () => [],
          )
        : [],
    );
    return rows.length === 0
      ? NOTHING
      : new Map<string, string>(rows.map(({ threadId, text }) => [threadId, text]));
  }).pipe(Atom.withLabel("web-project-activity"));
});

/** What a project's working threads do, by thread id. Followed on the machines given. */
export function useProjectActivity(
  machines: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "id">>,
): ReadonlyMap<string, string> {
  return useAtomValue(
    machines.length === 0
      ? NO_ACTIVITY
      : activityByThread(
          JSON.stringify(machines.map(({ environmentId, id }) => [environmentId, id])),
        ),
  );
}
