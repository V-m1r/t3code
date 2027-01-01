import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { T, useGT } from "gt-react";

import { ProjectFavicon } from "../ProjectFavicon";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";

export function ProjectHomeEmpty(props: { readonly project: EnvironmentProject }) {
  const gt = useGT();
  return (
    <Empty size="compact">
      <EmptyMedia variant="icon">
        <ProjectFavicon project={props.project} className="size-5" />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{gt`What needs doing in ${{ project: props.project.title }}?`}</EmptyTitle>
        <EmptyDescription>
          <T>Ask for several things at once. Each gets its own thread in the right repository.</T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
