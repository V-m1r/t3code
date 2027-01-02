import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { CaptainRequest } from "@t3tools/client-runtime/state/captain";
import { T } from "gt-react";
import { createContext, type ReactNode, use } from "react";

import { useProjectThreadRepository } from "../../hooks/useProjectThreadRepository";
import { usePendingUserInputQuestionIndex } from "../../questionAttachments";
import { useProject } from "../../state/entities";
import { Button, InlineButton } from "../ui/button";

/** Set around the official card for requests where it shows those of a project's threads. */
export const ProjectRequestsContext = createContext(false);

/** The repository a thread that asks works in. Nothing on an ordinary captain. */
export function RequestRepository({ request }: { readonly request: CaptainRequest }) {
  return use(ProjectRequestsContext) ? <RepositoryName thread={request.thread} /> : null;
}

function RepositoryName({ thread }: Pick<CaptainRequest, "thread">) {
  const project = useProject(scopeProjectRef(thread.environmentId, thread.projectId));
  const repository = useProjectThreadRepository(project, thread);
  return repository === null ? null : (
    <span className="ms-1.5 min-w-0 truncate text-muted-foreground max-sm:hidden">
      {repository}
    </span>
  );
}

/** To the question before this one, with its answer kept. */
export function PreviousQuestion(props: { readonly draftKey: string; readonly index: number }) {
  if (!use(ProjectRequestsContext) || props.index === 0) return null;
  return (
    <Button
      size="sm"
      variant="ghost-muted"
      onClick={() =>
        usePendingUserInputQuestionIndex.setState({ [props.draftKey]: props.index - 1 })
      }
    >
      <T context="to the previous question">Back</T>
    </Button>
  );
}

/** What to do about a request whose session is gone. A project's user knows no captain. */
export function StaleRequestNote(props: {
  readonly captain: ReactNode;
  readonly onAsk: () => void;
}) {
  return use(ProjectRequestsContext) ? (
    <T>
      Its session ended before you answered.{" "}
      <InlineButton onClick={props.onAsk}>Ask the main thread to pick it up again</InlineButton>
    </T>
  ) : (
    props.captain
  );
}
