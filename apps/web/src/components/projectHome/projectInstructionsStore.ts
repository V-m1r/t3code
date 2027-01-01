import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

interface ProjectInstructionsRequest {
  readonly projectRef: ScopedProjectRef;
}

export const useProjectInstructionsRequest = create<{
  request: ProjectInstructionsRequest | null;
}>(() => ({ request: null }));

export function openProjectInstructions(projectRef: ScopedProjectRef) {
  useProjectInstructionsRequest.setState({ request: { projectRef } });
}

export function closeProjectInstructions(request: ProjectInstructionsRequest) {
  if (useProjectInstructionsRequest.getState().request === request) {
    useProjectInstructionsRequest.setState({ request: null });
  }
}
