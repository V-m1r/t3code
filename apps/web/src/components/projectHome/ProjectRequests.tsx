import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";

import { captainRequestThreadsAtom } from "../../state/threads";
import { CaptainRequests } from "../chat/CaptainRequests";
import { ProjectRequestsContext } from "./ProjectRequestSlots";

const NO_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);

/**
 * What the threads of a project ask, above the message box of its main thread. The card is the one
 * captains have; here it also names the repository and can go back a question.
 */
export function ProjectRequests(props: ComponentProps<typeof CaptainRequests>) {
  return (
    <ProjectRequestsContext value>
      <CaptainRequests {...props} />
    </ProjectRequestsContext>
  );
}

/** What the empty message box of a project's main thread says. */
export function useProjectHomePlaceholder(
  project: EnvironmentProject | null,
  threadRef: ScopedThreadRef | null,
): string | undefined {
  const gt = useGT();
  const asking = useAtomValue(
    project === null || threadRef === null ? NO_THREADS_ATOM : captainRequestThreadsAtom(threadRef),
  );
  if (project === null) return undefined;
  return asking.length > 0
    ? gt`Answer in your own words, or ask for something else`
    : gt`Ask ${{ project: project.title }} for anything. @ files, $ skills, / commands`;
}
