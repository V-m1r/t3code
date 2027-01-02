import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type ProjectHome,
  resolveProjectThreadStage,
} from "@t3tools/client-runtime/state/project-home";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { useGT } from "gt-react";
import type { ComponentProps, ReactNode } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useOpenProjectHome } from "../../hooks/useOpenProjectHome";
import { type ProjectGroups, projectHomeRowId } from "../../hooks/useProjectGroups";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { readThreadShell } from "../../state/entities";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { environmentShell } from "../../state/shell";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { openProjectInstructions } from "../projectHome/projectInstructionsStore";
import type { SidebarSection } from "../Sidebar.logic";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSidebarMobile } from "../ui/sidebar";
import {
  SidebarProjectGroup,
  SidebarProjectHome,
  SidebarProjectMore,
  SidebarProjectSettledMore,
} from "./SidebarProjectHome";
import { SidebarProjectRowStatus } from "./SidebarProjectRowStatus";
import type { SortableThreadRow } from "./SidebarThreadRow";

/** The "Threads" heading under the projects, with the gap below it. */
const THREADS_HEADING_REM = 33 / 16;

/** What the "Threads" heading gives back to the list while the drag labels stand in for it. */
export const threadsHeadingHeight = (isShown: boolean): number =>
  isShown
    ? THREADS_HEADING_REM * Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    : 0;

const threadKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const sectionOf = (entry: ProjectHome, thread: EnvironmentThreadShell): SidebarSection =>
  entry.snoozed.includes(thread)
    ? "snoozed"
    : entry.settled.includes(thread)
      ? "settled"
      : "active";

/** What sets a row under a project apart from the other rows. */
export type ProjectRowProps = Pick<
  ComponentProps<typeof SortableThreadRow>,
  "variant" | "lastInGroup" | "ProjectStatus"
> & { readonly environmentLabel?: null };

/** The projects of several repositories, each with its threads, above the rest of the list. */
export function SidebarProjectGroups(props: {
  readonly projects: ProjectGroups;
  /** Whether the heading over the rest shows. */
  readonly showsThreadsHeading: boolean;
  /** The open thread's row. */
  readonly activeThreadKey: string | null;
  readonly revealRef: ComponentProps<typeof SidebarProjectHome>["revealRef"];
  /** Null while the jump hints are hidden. */
  readonly jumpLabelByKey: ReadonlyMap<string, string> | null;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly settingsGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly onOpenSettings: (group: SidebarProjectSnapshot) => void;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
  readonly onSettle: (
    threadRef: ScopedThreadRef,
    options: { readonly coSettlingKeys: ReadonlySet<string> },
  ) => void;
  readonly renderThread: (
    thread: EnvironmentThreadShell,
    section: SidebarSection,
    parentRow: string,
    row: ProjectRowProps,
  ) => ReactNode;
}) {
  const gt = useGT();
  const { connectedEnvironmentIds, jumpLabelByKey, projects } = props;
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const clearSelection = useThreadSelectionStore((store) => store.clearSelection);
  const openProjectHome = useOpenProjectHome();
  const handleNewThread = useNewThreadHandler();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environments = useEnvironmentIdentities();
  const machineKinds = useEnvironmentMachines();

  /** Where a project's main thread is, when that is not this computer. */
  const machineOf = ({ elsewhere, project }: ProjectHome) => {
    const environmentId = elsewhere?.environmentId ?? project.environmentId;
    if (
      primaryEnvironmentId === null
        ? environments.length < 2
        : environmentId === primaryEnvironmentId
    )
      return null;
    return {
      label:
        elsewhere?.label ??
        environments.find((environment) => environment.environmentId === environmentId)?.label ??
        "",
      kind: machineKinds.get(environmentId) ?? "server",
      offline: !connectedEnvironmentIds.includes(environmentId),
    };
  };

  const openProject = ({ elsewhere, home, project }: ProjectHome) => {
    if (elsewhere !== null && elsewhere.homeThreadId !== null) {
      const { environmentId, homeThreadId } = elsewhere;
      // Its one main thread is over there. Another starts here only once that machine lists it no
      // more, and the server asks it again.
      const isGone =
        connectedEnvironmentIds.includes(environmentId) &&
        appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
        readThreadShell(scopeThreadRef(environmentId, homeThreadId)) === null;
      if (!isGone) {
        props.onOpenThread(scopeThreadRef(environmentId, homeThreadId));
        return;
      }
    }
    if (home !== null) {
      props.onOpenThread(scopeThreadRef(home.environmentId, home.id));
      return;
    }
    clearSelection();
    if (isMobile) setOpenMobile(false);
    void openProjectHome(scopeProjectRef(project.environmentId, project.id), project.title);
  };

  const openMenu = async (
    { home, project, threads }: ProjectHome,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api) return;
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    const done = threads.filter((thread) => resolveProjectThreadStage(thread) === "done");
    const settingsGroup = props.settingsGroups.find((candidate) =>
      candidate.memberProjects.some(
        (member) => member.id === project.id && member.environmentId === project.environmentId,
      ),
    );
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          // The main thread starts most of them. This one is the user's own, on any machine.
          { id: "new-thread", label: gt`New thread`, icon: "message-square-plus" },
          // Without a conversation of its own, a project keeps no instructions either.
          ...(home === null
            ? []
            : [{ id: "instructions", label: gt`Instructions`, icon: "file-text" }]),
          ...(done.length > 0
            ? [{ id: "settle-done", label: gt`Settle finished threads`, icon: "check" }]
            : []),
          ...(settingsGroup
            ? [{ id: "project-settings", label: gt`Project settings`, icon: "settings" }]
            : []),
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Failure") return;
    switch (clicked.value) {
      case "new-thread":
        void handleNewThread(projectRef, { besideHome: true });
        return;
      case "instructions":
        openProjectInstructions(projectRef);
        return;
      case "settle-done": {
        // Also the ones that wait behind "Show more".
        const coSettlingKeys = new Set(done.map(threadKeyOf));
        for (const thread of done) {
          props.onSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
        }
        return;
      }
      case "project-settings":
        if (settingsGroup) props.onOpenSettings(settingsGroup);
    }
  };

  return (
    <>
      {projects.groups.map((group) => {
        const { collapsed, entry, expanded } = group;
        const rowId = projectHomeRowId(entry.key);
        const homeKey = entry.home === null ? null : threadKeyOf(entry.home);
        const active = homeKey !== null && props.activeThreadKey === homeKey;
        const renderRows = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
          threads.map((thread, index) =>
            props.renderThread(thread, sectionOf(entry, thread), rowId, {
              variant: "project",
              lastInGroup: index === threads.length - 1,
              ProjectStatus: SidebarProjectRowStatus,
              // Named only when it runs somewhere else than the project's main thread.
              ...(thread.environmentId === entry.project.environmentId
                ? { environmentLabel: null }
                : {}),
            }),
          );
        return (
          <SidebarProjectGroup key={rowId} projectKey={entry.key}>
            <SidebarProjectHome
              entry={entry}
              active={active}
              collapsed={collapsed}
              empty={group.isEmpty}
              machine={machineOf(entry)}
              jumpLabel={homeKey === null ? null : (jumpLabelByKey?.get(homeKey) ?? null)}
              revealRef={active ? props.revealRef : undefined}
              onToggle={() => projects.toggle(entry.key, collapsed)}
              onOpen={() => openProject(entry)}
              onContextMenu={(position, source) => void openMenu(entry, position, source)}
            />
            {renderRows(group.rows)}
            {collapsed || (group.rest.count === 0 && !expanded) ? null : (
              <SidebarProjectMore
                projectKey={entry.key}
                rest={group.rest}
                expanded={expanded}
                onToggle={() => projects.toggleRest(entry.key)}
              />
            )}
            {renderRows(group.restRows)}
            {expanded ? (
              <SidebarProjectSettledMore
                entry={entry}
                limit={group.settledLimit}
                hiddenCount={group.hiddenSettledCount}
                onShowMore={() => projects.showMoreSettled(entry.key, group.settledLimit)}
              />
            ) : null}
          </SidebarProjectGroup>
        );
      })}
      {props.showsThreadsHeading ? (
        <li className="list-none">
          <CollapsibleSectionHeader>
            {gt({ context: "sidebar section: outside a project" })`Threads`}
          </CollapsibleSectionHeader>
        </li>
      ) : null}
    </>
  );
}
