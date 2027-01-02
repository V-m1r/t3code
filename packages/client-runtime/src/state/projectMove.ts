import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Moving a project between linked machines. The machine that has its main thread does the work. */
export function createProjectMoveEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const sameThread = {
    mode: "singleFlight" as const,
    key: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly threadId: string };
    }) => JSON.stringify([target.environmentId, target.input.threadId]),
  };
  return {
    plan: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:project-move:plan",
      tag: WS_METHODS.projectMovePlan,
      staleTimeMs: 5_000,
    }),
    /** Asks a machine itself, for one the project's machine has no link to yet. */
    destination: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:project-move:destination",
      tag: WS_METHODS.projectMoveDestination,
      staleTimeMs: 5_000,
    }),
    prepare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:project-move:prepare",
      tag: WS_METHODS.projectMovePrepare,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:project-move:start",
      tag: WS_METHODS.projectMoveStart,
      concurrency: sameThread,
    }),
    retry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:project-move:retry",
      tag: WS_METHODS.projectMoveRetry,
      concurrency: sameThread,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:project-move:cancel",
      tag: WS_METHODS.projectMoveCancel,
      concurrency: sameThread,
    }),
    addCopy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:project-move:add-copy",
      tag: WS_METHODS.projectMoveAddCopy,
    }),
    releaseHome: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:project-move:release-home",
      tag: WS_METHODS.projectMoveReleaseHome,
    }),
  };
}
