import { createProjectMoveEnvironmentAtoms } from "@t3tools/client-runtime/state/project-move";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { useServerConfigs } from "./entities";

export const projectMoveEnvironment = createProjectMoveEnvironmentAtoms(connectionAtomRuntime);

/** Connected machines that can take a project of several repositories, or say that they cannot. */
export function useProjectMoveSupport(): (environmentId: EnvironmentId) => boolean | undefined {
  const configs = useServerConfigs();
  return (environmentId) => {
    const config = configs.get(environmentId);
    return config === undefined ? undefined : config.environment.capabilities.projectMoves === true;
  };
}
